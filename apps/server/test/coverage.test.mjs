import assert from "node:assert/strict";
import test from "node:test";
import { withTransaction } from "../src/db/pool.mjs";
import { seedCatalogTerms } from "../src/db/terms.mjs";
import { prepareEvidence, recordEvidence } from "../src/intake/evidence.mjs";
import { recordGaps } from "../src/intake/gaps.mjs";
import { checkObservations } from "../src/intake/observations.mjs";
import { openClaimQuestion } from "../src/intake/conflicts.mjs";
import { createInitialQuestions, makeQuestion, markAnswered, saveQuestion } from "../src/intake/questions.mjs";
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

  await t.test("an open dispute outranks a gap, and a lost quote's gap outranks its fact", async () => {
    const { rows: claims } = await writer.query(`
      SELECT c.id, c.product_id AS "productId", c.section, c.predicate, c.subject, c.conditions, c.conditions->>'region' AS region
      FROM kb.claim c WHERE c.predicate = 'plan.price' ORDER BY region
    `);
    const [eu, us] = claims;
    await withTransaction(writer, (tx) => openClaimQuestion(tx, eu,
      { kind: "not_found", text: "The earlier quote is no longer on this page; another source is needed.", checked: [pricing.url] },
      { recordedAt: new Date("2026-03-06T00:00:00Z") }));
    const facts = await factsNow(writer);
    const conflicts = [{ claimId: us.id, versionIds: ["v-b", "v-a"] }];
    const sections = await sectionCoverage(writer, "relay", { knowledgeAt: later, facts, conflicts });
    assert.deepEqual(sections[1].status, { answered: 0, limited: 0, gaps: 1, conflicts: 1, unchecked: sections[1].status.unchecked });
    assert.deepEqual(sections[1].conflicts, [{ claimId: us.id, versionIds: ["v-a", "v-b"] }]);
    assert.deepEqual(sections[1].gaps.filter(({ kind }) => kind !== "unchecked").map(({ kind, checked }) => [kind, checked]),
      [["not_found", [pricing.url]]]);
    // Without the dispute the US price is a full answer again.
    assert.equal((await sectionCoverage(writer, "relay", { knowledgeAt: later, facts })).at(1).status.answered, 1);
  });

  await t.test("customer events answer the section 8 question of their kind", async () => {
    const events = [{ eventId: "ev-adacta", kind: "chose", evidenceIds: ["ev-proof"] }];
    const facts = await factsNow(writer);
    const without = await sectionCoverage(writer, "relay", { knowledgeAt: later, facts });
    const sections = await sectionCoverage(writer, "relay", { knowledgeAt: later, facts, events });
    assert.equal(sections[7].status.answered, without[7].status.answered + 1);
    assert.equal(sections[7].status.unchecked, without[7].status.unchecked - 1);
    assert.ok(!sections[7].gaps.some(({ text }) => text === "Who chose it over which candidates?"));
    assert.ok(sections[7].gaps.some(({ text }) => text === "Who migrated from which product to which other one?"));
    // The event's link to its evidence adds four source checks.
    assert.equal(sections[8].status.answered, without[8].status.answered + 4);
  });

  await t.test("a section 9 gap without a predicate is refused like a computed question", async () => {
    const page = { url: "https://northstar.example.com/relay/legal", readAt: "2026-03-07T09:00:00Z", text: "Legal notice." };
    const before = total(await coverage());
    const result = await deliver(writer, { pages: [page], gaps: [
      { key: "source", section: 9, kind: "not_found", text: "Publication date of the pricing page is unknown.", checked: [page.url] },
    ] });
    assert.deepEqual(result.rejected.map(({ key, reason }) => [key, reason]), [["source", "computed_question"]]);
    assert.equal(total(await coverage()), before);
  });

  await t.test("not_applicable does not take back an answer, so a repeat signals nothing", async () => {
    const { rows: [us] } = await writer.query("SELECT id FROM kb.claim WHERE predicate = 'plan.price' AND conditions->>'region' = 'us'");
    const page = { url: "https://northstar.example.com/relay/regions", readAt: "2026-03-08T09:00:00Z", text: "Relay is sold in every region." };
    const result = await deliver(writer, {
      pages: [page], quotes: [{ key: "regions", page: 0, quote: page.text, materialType: "about" }],
      gaps: [{ key: "na", section: 2, predicate: "plan.price", subject: { plan: "Starter" }, conditions: { region: "US", currency: "USD", billing: "annual" },
        kind: "not_applicable", text: "Not applicable.", checked: [page.url], evidenceKeys: ["regions"] }],
    });
    assert.deepEqual(result.rejected, []);
    const { rows: [question] } = await writer.query("SELECT status FROM kb.question WHERE id = $1", [result.gaps.accepted[0].questionId]);
    assert.equal(question.status, "answered");
    assert.deepEqual(await withTransaction(writer, (tx) => markAnswered(tx, [us.id], [], { recordedAt: new Date("2026-03-09T00:00:00Z") })), []);
  });

  await t.test("a general-scope question with another ask is not a catalog question", async () => {
    const before = await coverage();
    await withTransaction(writer, (tx) => saveQuestion(tx,
      makeQuestion({ productId: "relay", section: 2, predicate: "plan.trial", ask: "conditions" }),
      { createdAt: new Date("2026-06-01T00:00:00Z") }));
    // It refines the catalog question instead of adding a second general one.
    assert.equal(total(await coverage()), total(before));
    const past = await sectionCoverage(writer, "relay", { knowledgeAt: "2026-02-01T00:00:00Z", facts: [] });
    assert.ok(!past[1].gaps.some(({ text }) => text.includes("What conditions or exceptions apply?")));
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
