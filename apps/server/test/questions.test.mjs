import assert from "node:assert/strict";
import test from "node:test";
import { withTransaction } from "../src/db/pool.mjs";
import { seedCatalogTerms } from "../src/db/terms.mjs";
import { submitResearchQuestion } from "../src/intake/bridge.mjs";
import {
  createInitialQuestions, listInitialQuestions, prepareResearchQuestion, saveQuestion,
} from "../src/intake/questions.mjs";
import { startTestPostgres } from "./helpers/postgres.mjs";

// HubSpot, automatic company creation: the question the pair asks in the PRD example.
const hubspotCompany = {
  key: "workspace-a-local-key",
  productId: "product",
  section: 4,
  predicate: "integration.action",
  subject: { system: "hubspot", object: "company", action: "create-in", mode: "automatic" },
  ask: "plans",
};
// Written by hand from the catalog question and the dictionary labels, in the design's field order.
const hubspotCompanyText = "What object can be read, sent, created or updated, in which direction and on which plan?"
  + " Which plans apply? For system HubSpot, object Company, action Create in, mode Automatic.";

const priceQuestion = {
  key: "price-key",
  productId: "product",
  section: 2,
  predicate: "plan.price",
  subject: { plan: "starter", meter: "seat" },
  conditions: { volume: "100", region: "eu", billing: "annual", currency: "EUR" },
  ask: "value",
};

async function registerProducts(writer) {
  // Product registration belongs to task 10; here it is substituted by plain inserts.
  await writer.query(`
    INSERT INTO kb.vendor (id, name, main_domain) VALUES ('vendor', 'Example', 'example.org'),
      ('vendor2', 'Other', 'other.example');
    INSERT INTO kb.product (id, vendor_id, name) VALUES ('product', 'vendor', 'Example CRM'),
      ('product2', 'vendor2', 'Other CRM');
    INSERT INTO kb.plan (id, product_id, name) VALUES ('starter', 'product', 'Starter'),
      ('pro', 'product', 'Pro'), ('other-plan', 'product2', 'Business');
    INSERT INTO kb.claim (id, product_id, section, predicate, subject, conditions, identity_key)
    VALUES ('scale', 'product', 2, 'plan.price', '{"plan":"starter","meter":"seat"}',
            '{"volume":"100","currency":"USD"}', 'scale-key');
  `);
}

async function questionRows(writer) {
  const { rows } = await writer.query("SELECT * FROM kb.question ORDER BY id");
  return rows;
}

test("questions are created from the catalog and from public words only", async (t) => {
  const { pools } = await startTestPostgres(t);
  const writer = pools.kb_writer;
  await seedCatalogTerms(writer);
  await registerProducts(writer);

  await t.test("a new product gets the catalog questions once", async () => {
    const first = await withTransaction(writer, (tx) => createInitialQuestions(tx, "product"));
    const again = await withTransaction(writer, (tx) => createInitialQuestions(tx, "product"));
    assert.equal(first.length, 77);
    assert.equal(new Set(first).size, 77);
    assert.deepEqual(again, first);
    const { rows } = await writer.query(`
      SELECT section, count(*)::int AS n FROM kb.question WHERE product_id = 'product'
      GROUP BY section ORDER BY section
    `);
    assert.deepEqual(rows.map(({ section, n }) => [section, n]),
      [[1, 13], [2, 17], [3, 6], [4, 5], [5, 7], [6, 6], [7, 6], [8, 13], [9, 4]]);
    const general = await writer.query(`
      SELECT text, ask, subject, conditions, status FROM kb.question
      WHERE product_id = 'product' AND predicate = 'integration.action'
    `);
    assert.deepEqual(general.rows, [{
      text: "What object can be read, sent, created or updated, in which direction and on which plan?",
      ask: "availability", subject: {}, conditions: {}, status: "open",
    }]);
    assert.equal(listInitialQuestions("product").some(({ predicate }) => predicate.endsWith(".detail")), false);
  });

  await t.test("the same question from two workspaces gets one ID under a race", async () => {
    const before = (await questionRows(writer)).length;
    const [left, right] = await Promise.all([
      submitResearchQuestion(writer, hubspotCompany),
      submitResearchQuestion(writer, { ...hubspotCompany, key: "workspace-b-other-key" }),
    ]);
    assert.deepEqual(Object.keys(left), ["questionId"]);
    assert.equal(left.questionId, right.questionId);
    const rows = await questionRows(writer);
    assert.equal(rows.length, before + 1);
    const saved = rows.find(({ id }) => id === left.questionId);
    assert.equal(saved.text, hubspotCompanyText);
    assert.equal(saved.ask, "plans");
    assert.deepEqual(saved.subject, hubspotCompany.subject);
    assert.equal(JSON.stringify(rows).includes("workspace-a-local-key"), false);
    assert.equal(JSON.stringify(rows).includes("workspace-b-other-key"), false);
  });

  await t.test("a request blocked by an uncommitted insert of the same question gets that ID", async () => {
    // Forces the overlap that Promise.all above only makes likely.
    const request = { ...hubspotCompany, subject: { system: "salesforce", object: "deal", action: "update-in" } };
    const question = await prepareResearchQuestion(request, {
      getTerm: async (kind, key) => ({ key, label: key }),
    });
    const holder = await writer.connect();
    try {
      await holder.query("BEGIN");
      await saveQuestion(holder, question, { createId: () => "held-by-workspace-a" });
      const pending = submitResearchQuestion(writer, { ...request, key: "workspace-b" });
      let blocked = false;
      for (let i = 0; i < 400 && !blocked; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 5));
        const { rows } = await holder.query("SELECT EXISTS (SELECT 1 FROM pg_locks WHERE NOT granted) AS blocked");
        blocked = rows[0].blocked;
      }
      assert.equal(blocked, true, "the second request should wait for the first insert");
      await holder.query("COMMIT");
      assert.deepEqual(await pending, { questionId: "held-by-workspace-a" });
    } catch (error) {
      await holder.query("ROLLBACK");
      throw error;
    } finally {
      holder.release();
    }
  });

  await t.test("another plan, ask or condition is another question", async () => {
    const base = await submitResearchQuestion(writer, priceQuestion);
    const pro = await submitResearchQuestion(writer, { ...priceQuestion, subject: { plan: "pro", meter: "seat" } });
    const ask = await submitResearchQuestion(writer, { ...priceQuestion, ask: "conditions" });
    const region = await submitResearchQuestion(writer, {
      ...priceQuestion, conditions: { ...priceQuestion.conditions, region: "us" },
    });
    assert.equal(new Set([base, pro, ask, region].map(({ questionId }) => questionId)).size, 4);
    const { rows } = await writer.query("SELECT text, conditions FROM kb.question WHERE id = $1", [base.questionId]);
    assert.deepEqual(rows[0], {
      text: "What rate and currency apply per unit and period, or is a quote required?"
        + " For plan Starter, unit Seat, region European Union, billing period annual, currency EUR, volume 100.",
      conditions: { volume: "100", region: "eu", billing: "annual", currency: "EUR" },
    });
    // A differently written number on the same public scale is the same question.
    const same = await submitResearchQuestion(writer, {
      ...priceQuestion, key: "x", conditions: { ...priceQuestion.conditions, volume: "0100.0" },
    });
    assert.equal(same.questionId, base.questionId);
  });

  await t.test("private or unknown input is rejected without a new row", async () => {
    const before = await questionRows(writer);
    const cases = [
      [{ ...priceQuestion, subject: { plan: "other-plan", meter: "seat" } }, "unknown_plan"],
      [{ ...priceQuestion, subject: { plan: "Starter", meter: "seat" } }, "unknown_plan"],
      [{ ...hubspotCompany, text: "Does it sync deals for Acme?" }, "invalid_shape"],
      [{ ...hubspotCompany, workspaceId: "workspace-a" }, "invalid_shape"],
      [{ ...hubspotCompany, subject: { ...hubspotCompany.subject, extra: "x" } }, "invalid_shape"],
      [{ ...hubspotCompany, subject: { ...hubspotCompany.subject, system: "HubSpot CRM" } }, "unknown_term"],
      [{ ...hubspotCompany, subject: { ...hubspotCompany.subject, system: "acme-internal-crm" } }, "unknown_term"],
      [{ ...priceQuestion, conditions: { volume: "250" } }, "unknown_condition"],
      [{ ...priceQuestion, conditions: { volume: "a hundred seats" } }, "invalid_condition"],
      // A deal's own range is not on the public scale, and the scale is tied to its unit.
      [{ ...priceQuestion, conditions: { volume: "[1,250]" } }, "unknown_condition"],
      [{ ...priceQuestion, subject: { plan: "starter", meter: "user" } }, "unknown_condition"],
      [{ ...priceQuestion, conditions: { seats: "250" } }, "invalid_shape"],
      [{ ...priceQuestion, conditions: { region: "mars" } }, "unknown_term"],
      [{ ...priceQuestion, conditions: { billing: "biweekly" } }, "invalid_shape"],
      [{ ...priceQuestion, section: 3 }, "unknown_predicate"],
      [{ ...priceQuestion, predicate: "plan.secret" }, "unknown_predicate"],
      [{ ...priceQuestion, ask: "everything" }, "invalid_shape"],
      [{ ...priceQuestion, productId: "missing" }, "unknown_product"],
      [{ ...hubspotCompany, section: 9, predicate: "source.fragment", subject: {} }, "computed_question"],
    ];
    for (const [request, code] of cases) {
      await assert.rejects(submitResearchQuestion(writer, request), { name: "PublicQuestionError", code }, code);
    }
    assert.deepEqual(await questionRows(writer), before);
    // Terms cannot be created through a question.
    const { rows } = await writer.query("SELECT count(*)::int AS n FROM kb.term");
    assert.equal(rows[0].n, 69);
  });

  await t.test("a rejection does not echo the private request", async () => {
    const error = await submitResearchQuestion(writer, { ...hubspotCompany, text: "Acme renewal in March" })
      .catch((caught) => caught);
    assert.equal(error.message.includes("Acme"), false);
    assert.equal(JSON.stringify(error).includes("Acme"), false);
  });
});
