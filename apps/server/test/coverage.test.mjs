import assert from "node:assert/strict";
import test from "node:test";
import { withTransaction } from "../src/db/pool.mjs";
import { seedCatalogTerms } from "../src/db/terms.mjs";
import { prepareEvidence, recordEvidence } from "../src/intake/evidence.mjs";
import { recordGaps } from "../src/intake/gaps.mjs";
import { checkObservations } from "../src/intake/observations.mjs";
import { createInitialQuestions, markAnswered } from "../src/intake/questions.mjs";
import { applyObservations } from "../src/intake/versions.mjs";
import { sectionCoverage } from "../src/profile/coverage.mjs";
import { startTestPostgres } from "./helpers/postgres.mjs";
import { buildBatch, expected } from "./helpers/intake.mjs";

const lookup = async () => [{ address: "93.184.216.34", family: 4 }];
const later = "2027-01-01T00:00:00Z";

// One batch through evidence, claims, versions, gaps and answered questions, as intake will chain them.
async function deliver(writer, { pages, quotes = [], claims = [], gaps = [] }) {
  const { batch, run } = buildBatch({ productId: "relay", pages, quotes, claims });
  batch.gaps = gaps;
  const prepared = await prepareEvidence(batch, run, { lookup, vendorHosts: ["northstar.example.com"] });
  const recordedAt = new Date(Date.parse(pages.at(-1).readAt) + 120_000);
  return withTransaction(writer, async (tx) => {
    const recorded = await recordEvidence(tx, prepared);
    const checked = await checkObservations(tx, "relay", claims, recorded);
    const applied = await applyObservations(tx, checked.accepted, { recordedAt });
    const gapResult = await recordGaps(tx, batch, recorded, { recordedAt });
    const answered = await markAnswered(tx, applied.claimIds, applied.changes, { recordedAt });
    return { recorded, checked, applied, gaps: gapResult, answered, rejected: [...recorded.rejected, ...checked.rejected, ...gapResult.rejected] };
  });
}

// Facts in force now, as the snapshot (task 18) will select them for a date.
async function factsNow(writer) {
  const { rows } = await writer.query(`
    SELECT c.id AS "claimId", v.value, v.kind, max(o.limitations) AS limitations,
      json_agg(json_build_object('evidenceId', o.evidence_id) ORDER BY o.evidence_id) AS evidence
    FROM kb.claim c JOIN kb.claim_version v ON v.claim_id = c.id AND v.status = 'active'
    JOIN kb.observation o ON o.version_id = v.id
    WHERE c.product_id = 'relay' GROUP BY c.id, v.id
  `);
  return rows;
}

const total = (sections) => sections.reduce((sum, { status }) => sum + Object.values(status).reduce((a, b) => a + b, 0), 0);
const column = (sections, name) => sections.reduce((sum, { status }) => sum + status[name], 0);

const pricing = { url: "https://northstar.example.com/relay/pricing", readAt: "2026-03-01T09:00:00Z", text: [
  "US Starter — USD 49 per seat per month, billed annually.",
  "EU Starter — EUR 55 per seat per month, billed annually.",
  "Enterprise pricing is available on request only.",
].join("\n") };
const usPrice = {
  key: "us", section: 2, predicate: "plan.price", subject: { plan: "Starter" }, conditions: { region: "US", currency: "USD", billing: "annual" },
  value: { type: "money", amount: 49, currency: "USD", unit: "seat", period: "month" }, vendorWording: "US Starter — USD 49", kind: "rule", evidenceKeys: ["us"],
};

test("coverage counts every question once and explains every gap", async (t) => {
  const { pools } = await startTestPostgres(t);
  const writer = pools.kb_writer;
  await seedCatalogTerms(writer);
  await writer.query(`
    INSERT INTO kb.vendor (id, name, main_domain) VALUES ('northstar', 'Northstar Software', 'northstar.example.com');
    INSERT INTO kb.product (id, vendor_id, name) VALUES ('relay', 'northstar', 'Relay');
  `);
  await withTransaction(writer, (tx) => createInitialQuestions(tx, "relay"));
  const coverage = async () => sectionCoverage(writer, "relay", { knowledgeAt: later, facts: await factsNow(writer) });

  await t.test("an empty profile has every catalog question unchecked", async () => {
    const sections = await coverage();
    assert.deepEqual(sections.map(({ n }) => n), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
    assert.equal(total(sections), 77);
    assert.equal(column(sections, "unchecked"), 77);
    assert.equal(sections[8].status.unchecked, 4);
    // The snapshot fixture of task 1 names this one as unchecked with no checks.
    const security = expected.standalone.gaps.find(({ kind }) => kind === "unchecked");
    assert.ok(sections[4].gaps.some(({ text, kind, checked }) => text === security.text && kind === "unchecked" && checked.length === 0));
  });

  await t.test("plan variants replace their general question without double counting", async () => {
    const result = await deliver(writer, {
      pages: [pricing],
      quotes: [{ key: "us", page: 0, quote: "US Starter — USD 49 per seat per month, billed annually." },
        { key: "eu", page: 0, quote: "EU Starter — EUR 55 per seat per month, billed annually." }],
      claims: [usPrice, {
        ...usPrice, key: "eu", conditions: { region: "EU", currency: "EUR", billing: "annual" },
        value: { type: "money", amount: 55, currency: "EUR", unit: "seat", period: "month" }, vendorWording: "EU Starter — EUR 55", evidenceKeys: ["eu"],
      }],
    });
    assert.deepEqual(result.rejected, []);
    // Both are new facts, so no extra question_answered signal.
    assert.deepEqual(result.answered, []);
    const sections = await coverage();
    assert.equal(sections[1].status.answered, 2);
    // 77 questions, the plan.price parent replaced by two variants, section 9 now 4 checks per link instead of 4 unchecked.
    assert.equal(total(sections), 77 - 1 + 2 - 4 + 8);
    // Section 9 now checks four things for each link of an answer to its evidence.
    assert.equal(sections[8].status.answered, 4 * 2);
    assert.equal(sections[8].status.unchecked, 0);
  });

  await t.test("not_applicable needs a basis; not_found needs a real attempt", async () => {
    const page = { url: "https://northstar.example.com/relay/about", readAt: "2026-03-02T09:00:00Z", text: "Relay is actively sold to new customers." };
    const failed = { url: "https://northstar.example.com/relay/support", readAt: "2026-03-02T09:05:00Z", text: "", outcome: "unreachable" };
    const result = await deliver(writer, {
      pages: [page, failed], quotes: [{ key: "active", page: 0, quote: page.text, materialType: "about" }],
      gaps: [
        { key: "successor", section: 1, predicate: "product.successor", kind: "not_applicable", text: "The product is active; no successor applies.", checked: [page.url], evidenceKeys: ["active"] },
        { key: "status-no-basis", section: 1, predicate: "product.status", kind: "not_applicable", text: "Not applicable.", checked: [page.url] },
        { key: "response", section: 7, predicate: "support.response_time", subject: { plan: "Starter", channel: "chat" }, kind: "not_found",
          text: "Chat is listed for Starter, but the response time was not found.", checked: [failed.url, "https://elsewhere.example.org/"] },
        { key: "never-read", section: 7, predicate: "support.hours", kind: "not_found", text: "Hours not found.", checked: ["https://elsewhere.example.org/"] },
        { key: "sso", section: 3, kind: "not_found", text: "SSO login on Starter is not documented.", checked: [page.url] },
      ],
    });
    assert.deepEqual(Object.fromEntries(result.rejected.map(({ key, reason }) => [key, reason])), {
      "status-no-basis": "not_applicable_without_basis",
      "never-read": "not_found_without_attempt",
    });
    const sections = await coverage();
    assert.deepEqual(sections[0].gaps.find(({ kind }) => kind === "not_applicable"), {
      questionId: result.gaps.accepted.find(({ key }) => key === "successor").questionId,
      text: "The product is active; no successor applies.", kind: "not_applicable", checked: [page.url],
    });
    assert.equal(sections[0].status.limited, 1);
    // A failed read is an attempt: the question stays open with its reason and what was checked.
    const response = sections[6].gaps.find(({ kind }) => kind === "not_found");
    assert.deepEqual(response.checked, [failed.url]);
    assert.equal(sections[6].status.gaps, 1);
    // A new criterion is its own question; it does not close a catalog question.
    assert.equal(sections[2].status.gaps, 1);
    assert.equal(sections[2].gaps.find(({ kind }) => kind === "not_found").text, "SSO login on Starter is not documented.");
    // The response-time variant replaces its general question; only the new SSO criterion adds one.
    assert.equal(total(sections), 82 + 1);
  });

  await t.test("a promise, an exclusion and a stated limitation are limited answers", async () => {
    const page = { url: "https://northstar.example.com/relay/features", readAt: "2026-03-03T09:00:00Z", text: [
      "Starter does not include PDF export.",
      "Relay gives you the fastest lead routing in the market.",
      "Starter includes chat support during business hours only.",
    ].join("\n") };
    const result = await deliver(writer, {
      pages: [page],
      quotes: [
        { key: "pdf", page: 0, quote: "Starter does not include PDF export.", materialType: "docs" },
        { key: "promise", page: 0, quote: "Relay gives you the fastest lead routing in the market.", materialType: "about" },
        { key: "chat", page: 0, quote: "Starter includes chat support during business hours only.", materialType: "docs" },
      ],
      claims: [
        { key: "pdf", section: 3, predicate: "feature.action", subject: { plan: "Starter", capability: "PDF export", action: "export" }, conditions: {},
          value: { type: "availability", state: "excluded" }, vendorWording: "Starter does not include PDF export.", kind: "rule", evidenceKeys: ["pdf"] },
        { key: "promise", section: 1, predicate: "product.positioning", subject: {}, conditions: {},
          value: { type: "text", text: "Fastest lead routing in the market" }, vendorWording: "the fastest lead routing in the market", kind: "vendor_claim", evidenceKeys: ["promise"] },
        { key: "chat", section: 7, predicate: "support.channel", subject: { plan: "Starter", channel: "chat" }, conditions: {},
          value: { type: "availability", state: "yes" }, vendorWording: "chat support during business hours only", kind: "rule",
          limitations: "business hours only", evidenceKeys: ["chat"] },
      ],
    });
    assert.deepEqual(result.rejected, []);
    const sections = await coverage();
    assert.equal(sections[2].status.limited, 1);
    assert.equal(sections[0].status.limited, 2);
    assert.equal(sections[6].status.limited, 1);
  });

  await t.test("question_answered is signalled once when no other signal said it", async () => {
    const { rows: [claim] } = await writer.query("SELECT id FROM kb.claim WHERE predicate = 'support.channel'");
    await writer.query(`
      UPDATE kb.question SET status = 'open'
      WHERE question_key LIKE (SELECT identity_key FROM kb.claim WHERE id = $1) || ':%'
    `, [claim.id]);
    const first = await withTransaction(writer, (tx) => markAnswered(tx, [claim.id], [], { recordedAt: new Date("2026-03-04T00:00:00Z") }));
    assert.deepEqual(first.map(({ kind, claimId, section, predicate }) => [kind, claimId, section, predicate]),
      [["question_answered", claim.id, 7, "support.channel"]]);
    const before = (await writer.query("SELECT count(*)::int AS n FROM kb.question_history")).rows[0].n;
    const again = await withTransaction(writer, (tx) => markAnswered(tx, [claim.id], [], { recordedAt: new Date("2026-03-05T00:00:00Z") }));
    assert.deepEqual(again, []);
    assert.equal((await writer.query("SELECT count(*)::int AS n FROM kb.question_history")).rows[0].n, before);
  });

  await t.test("the columns always add up to the questions", async () => {
    const sections = await coverage();
    for (const section of sections) {
      const unchecked = section.gaps.filter(({ kind }) => kind === "unchecked").length;
      assert.equal(unchecked, section.status.unchecked, `section ${section.n}`);
    }
    // A past moment sees neither later answers nor later variants.
    const past = await sectionCoverage(writer, "relay", { knowledgeAt: "2026-02-01T00:00:00Z", facts: [] });
    assert.equal(total(past), 77);
    assert.equal(column(past, "unchecked"), 77);
  });
});
