import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { withTransaction } from "../src/db/pool.mjs";
import { prepareEvidence, recordEvidence, verifyBatchRun } from "../src/intake/evidence.mjs";
import { normalizePublicUrl, verifyPublicUrl } from "../src/intake/public-url.mjs";
import { startTestPostgres } from "./helpers/postgres.mjs";

const at = (hour) => `2026-03-01T${hour}:00:00Z`;
const url = "https://northstar.example.com/relay/pricing";
const otherUrl = "https://catalog.example.net/relay";
const restricted = "https://northstar.example.com/relay?token=synthetic-marker";
const quote = "Starter does not include PDF export.";
const page = { url, readAt: at("10"), text: "Features\nStarter does not\ninclude PDF export." };
const attempt = {
  key: "read-1", url, scope: ["3"], outcome: "read", startedAt: at("09"), finishedAt: at("11"),
};
const evidence = { key: "proof-1", url, quote, attemptKey: attempt.key, authorType: "vendor", materialType: "docs" };
const batch = {
  batchId: "batch-1", taskId: "task-1", runId: "run-1", collector: "checklist@1", productId: "p1",
  pages: [page], attempts: [attempt], evidence: [evidence], claims: [], gaps: [], events: [], mentions: [],
};
const run = {
  id: "run-1", batch_id: "batch-1", collector: "checklist@1",
  task: { taskId: "task-1", productId: "p1", mode: "research" },
};
const vendorHosts = ["northstar.example.com"];

async function lookup(host, options) {
  assert.deepEqual(options, { all: true });
  if (host === "private.example.com") return [{ address: "10.0.0.2", family: 4 }];
  return [{ address: "93.184.216.34", family: 4 }];
}

const prepare = (data, options = {}) => prepareEvidence({ ...batch, ...data }, run, { lookup, vendorHosts, ...options });
const reasons = (result) => result.rejected.map(({ key, reason }) => `${key}:${reason}`);

test("public addresses preserve paths and approved options", async () => {
  assert.equal(normalizePublicUrl("EXAMPLE.com/Api?lang=en&page=2&utm_source=a#heading"), "https://example.com/Api?lang=en&page=2");
  assert.equal(normalizePublicUrl("https://münchen.example.com/"), "https://xn--mnchen-3ya.example.com/");
  assert.equal(await verifyPublicUrl("https://example.com/Relay?article=5", { external: false, lookup }), "https://example.com/Relay?article=5");
  await assert.rejects(verifyPublicUrl("https://private.example.com/", { lookup }), { code: "non_public_url" });
  await assert.rejects(verifyPublicUrl("https://example.com/", {
    lookup: async () => [{ address: "93.184.216.34", family: 4 }, { address: "fd00::1", family: 6 }],
  }), { code: "non_public_url" });
  await assert.rejects(verifyPublicUrl("https://example.com/", { lookup: async () => [] }), { code: "dns_unresolved" });
  await assert.rejects(verifyPublicUrl("http://127.0.0.1/admin", { lookup }), { code: "non_public_url" });
  await assert.rejects(verifyPublicUrl("https://example.com:8443/", { lookup }), { code: "invalid_url" });
  assert.throws(() => normalizePublicUrl(restricted), { code: "restricted_url" });
  assert.throws(() => normalizePublicUrl("https://user:pw@example.com/"), { code: "restricted_url" });
  assert.throws(() => normalizePublicUrl("https://example.com/share/token=abc/plans"), { code: "restricted_url" });
});

test("only a linked reading is proof, including normalized line breaks", async () => {
  const prepared = await prepare({});
  assert.equal(prepared.evidence.get(evidence.key).quote, quote);
  assert.equal(prepared.evidence.get(evidence.key).observedAt, at("10"));
  assert.equal(prepared.evidence.get(evidence.key).publisher, "northstar.example.com");
  assert.deepEqual(prepared.rejected, []);
  const truncatedTimestamp = await prepare({ attempts: [{ ...attempt, startedAt: "2026-03-01T10:00:00.234Z" }] });
  assert.equal(truncatedTimestamp.evidence.size, 1);

  const unmatched = [
    { ...evidence, key: "wrong-url", url: otherUrl },
    { ...evidence, key: "other-text", quote: "Other page copy." },
    { ...evidence, key: "dropped-negation", quote: "Starter does include PDF export." },
    { ...evidence, key: "snippet-only", quote: "Starter exports PDF automatically." },
    { ...evidence, key: "wrong-attempt", attemptKey: "not-this-run" },
    { ...evidence, key: "secret", url: restricted },
    { ...evidence, key: "case-changed", quote: "starter does not include pdf export." },
    { ...evidence, key: "third-party-as-vendor", url: otherUrl, attemptKey: "read-2" },
  ];
  const result = await prepare({
    attempts: [attempt, { ...attempt, key: "read-2", url: otherUrl }],
    pages: [page, { ...page, url: otherUrl, text: "Other page copy. Starter does not include PDF export." }],
    evidence: unmatched,
  });
  assert.equal(result.evidence.size, 0);
  assert.deepEqual(reasons(result), [
    "wrong-url:attempt_url_mismatch", "other-text:quote_not_found", "dropped-negation:quote_not_found",
    "snippet-only:quote_not_found", "wrong-attempt:missing_reading", "secret:non_public_evidence_url",
    "case-changed:quote_not_found", "third-party-as-vendor:author_not_vendor",
  ]);
  // The same quote from a review site is fine when attributed to its real author.
  const reviewer = await prepare({
    attempts: [{ ...attempt, key: "read-2", url: otherUrl }],
    pages: [{ ...page, url: otherUrl }],
    evidence: [{ ...evidence, url: otherUrl, attemptKey: "read-2", authorType: "reviewer" }],
  });
  assert.equal(reviewer.evidence.size, 1);
  // A vendor subdomain is still the vendor.
  const docs = "https://docs.northstar.example.com/export";
  const subdomain = await prepare({
    attempts: [{ ...attempt, url: docs }], pages: [{ ...page, url: docs }], evidence: [{ ...evidence, url: docs }],
  });
  assert.equal(subdomain.evidence.size, 1);
  // The vendor's own subdomains and extra domains are one publisher, named by the main domain.
  assert.equal(subdomain.evidence.get(evidence.key).publisher, "northstar.example.com");
  const extra = "https://northstar-help.example.net/export";
  const extraDomain = await prepare({
    attempts: [{ ...attempt, url: extra }], pages: [{ ...page, url: extra }], evidence: [{ ...evidence, url: extra }],
  }, { vendorHosts: ["www.northstar.example.com", "northstar-help.example.net"] });
  assert.equal(extraDomain.evidence.get(evidence.key).publisher, "northstar.example.com");

  assert.throws(
    () => verifyBatchRun({ ...batch, evidence: [{ ...evidence, quote: "x".repeat(501) }] }, run),
    /\/evidence\/0\/quote/,
  );
  const exactly500 = "x".repeat(500);
  const long = await prepare({ pages: [{ ...page, text: `a ${exactly500} b` }], evidence: [{ ...evidence, quote: exactly500 }] });
  assert.equal(long.evidence.size, 1);
  assert.throws(() => verifyBatchRun({ ...batch, runId: "foreign" }, run), { code: "batch_run_mismatch" });
  assert.throws(() => verifyBatchRun(batch, { ...run, batch_id: "other" }), { code: "batch_run_mismatch" });
  assert.throws(() => verifyBatchRun({ ...batch, productId: "p2" }, run), { code: "batch_run_mismatch" });
});

test("a quote cannot start or end inside a number on the page", async () => {
  const pricing = { ...page, text: "Pro costs $149 per month or 1,249 USD per year. Lite: 49 per month." };
  const result = await prepare({
    pages: [pricing],
    evidence: [
      { ...evidence, key: "whole", quote: "Pro costs $149 per month" },
      { ...evidence, key: "elsewhere-whole", quote: "49 per month." },
      { ...evidence, key: "tail-of-number", quote: "49 per month or" },
      { ...evidence, key: "after-separator", quote: "249 USD per year" },
      { ...evidence, key: "head-of-number", quote: "Pro costs $14" },
    ],
  });
  assert.deepEqual([...result.evidence.keys()], ["whole", "elsewhere-whole"]);
  assert.deepEqual(reasons(result), [
    "tail-of-number:quote_not_found", "after-separator:quote_not_found", "head-of-number:quote_not_found",
  ]);
});

test("failed and ambiguous reads cannot substantiate a finding; partial proof can", async () => {
  const partial = await prepare({ attempts: [{ ...attempt, outcome: "partial" }] });
  assert.equal(partial.evidence.size, 1);

  for (const data of [
    { pages: [] },
    { attempts: [{ ...attempt, outcome: "unreachable" }] },
    { attempts: [{ ...attempt, outcome: "empty" }] },
    { pages: [page, { ...page, readAt: at("11"), text: "Another response for the same URL." }] },
    { attempts: [{ ...attempt, finishedAt: at("09") }] },
  ]) {
    const result = await prepare(data);
    assert.equal(result.evidence.size, 0);
    assert.deepEqual(result.rejected, [{ key: evidence.key, reason: "missing_reading" }]);
  }
});

test("correctly attributed mirrors preserve separate addresses and a shared origin", async () => {
  const mirrorAttempt = { ...attempt, key: "read-2", url: otherUrl };
  const mirror = { ...evidence, url: otherUrl, key: "proof-2", attemptKey: mirrorAttempt.key, authorType: "media" };
  const result = await prepare({
    attempts: [attempt, mirrorAttempt], evidence: [evidence, mirror], pages: [page, { ...page, url: otherUrl }],
  });
  const [left, right] = [...result.evidence.values()];
  assert.notEqual(left.url, right.url);
  assert.notEqual(left.publisher, right.publisher);
  assert.equal(left.originKey, right.originKey);
});

test("verified pages, attempts and quotes are written without touching claims", async (t) => {
  const { pools } = await startTestPostgres(t);
  const writer = pools.kb_writer;
  await writer.query(`
    INSERT INTO kb.vendor (id, name, main_domain) VALUES ('v1', 'Northstar', 'northstar.example.com');
    INSERT INTO kb.product (id, vendor_id, name) VALUES ('p1', 'v1', 'Relay'), ('p2', 'v1', 'Other');
    INSERT INTO kb.question (id, product_id, section, predicate, text, question_key)
    VALUES ('q1', 'p1', 3, 'capability.export', 'Export?', 'q1-key'),
           ('q-other', 'p2', 3, 'capability.export', 'Export?', 'q-other-key');
  `);
  const save = async (prepared) => withTransaction(writer, (tx) => recordEvidence(tx, prepared));
  const source = async (address = url) => (await writer.query(
    `SELECT last_text, last_read_at, last_read_outcome, last_outcome, last_outcome_at
     FROM kb.source WHERE url = $1`, [address],
  )).rows[0];
  const count = async (table) => (await writer.query(`SELECT count(*)::int AS n FROM kb.${table}`)).rows[0].n;

  await t.test("a verified quote gets a source, an attempt and a link", async () => {
    const saved = await save(await prepare({ attempts: [{ ...attempt, questionId: "q1" }] }));
    assert.deepEqual(saved.rejected, []);
    const record = saved.evidence.get(evidence.key);
    const { rows } = await writer.query(`
      SELECT e.quote, e.author_type, e.material_type, e.first_seen_at, s.url, a.key, a.read_at, a.question_id
      FROM kb.evidence e JOIN kb.source s ON s.id = e.source_id
      JOIN kb.evidence_attempt ea ON ea.evidence_id = e.id JOIN kb.check_attempt a ON a.id = ea.check_attempt_id
      WHERE e.id = $1
    `, [record.id]);
    assert.deepEqual(rows, [{
      quote, author_type: "vendor", material_type: "docs", first_seen_at: new Date(at("10")), url,
      key: "read-1", read_at: new Date(at("10")), question_id: "q1",
    }]);
    assert.deepEqual(await source(), {
      last_text: page.text, last_read_at: new Date(at("10")), last_read_outcome: "read",
      last_outcome: "read", last_outcome_at: new Date(at("11")),
    });
    assert.equal(await count("claim"), 0);
    assert.equal(await count("observation"), 0);
  });

  await t.test("a later read of the same quote links to the same evidence", async () => {
    const later = {
      batchId: "batch-2", runId: "run-2",
      pages: [{ ...page, readAt: "2026-03-02T10:00:00Z", text: "Starter does not include PDF export. New layout." }],
      attempts: [{ ...attempt, startedAt: "2026-03-02T09:00:00Z", finishedAt: "2026-03-02T11:00:00Z" }],
    };
    const laterRun = { ...run, id: "run-2", batch_id: "batch-2" };
    const saved = await withTransaction(writer, async (tx) => recordEvidence(tx,
      await prepareEvidence({ ...batch, ...later }, laterRun, { lookup, vendorHosts })));
    assert.equal(await count("evidence"), 1);
    assert.equal(await count("evidence_attempt"), 2);
    assert.equal(await count("check_attempt"), 2);
    assert.equal((await source()).last_read_at.toISOString(), "2026-03-02T10:00:00.000Z");
    assert.equal(saved.evidence.get(evidence.key).id, (await writer.query("SELECT id FROM kb.evidence")).rows[0].id);
  });

  await t.test("an empty read records only the attempt", async () => {
    const before = await source();
    await withTransaction(writer, async (tx) => recordEvidence(tx, await prepareEvidence({
      ...batch, batchId: "batch-3", runId: "run-3", pages: [], evidence: [],
      attempts: [{ ...attempt, outcome: "empty", startedAt: "2026-03-03T09:00:00Z", finishedAt: "2026-03-03T09:01:00Z" }],
    }, { ...run, id: "run-3", batch_id: "batch-3" }, { lookup, vendorHosts })));
    const after = await source();
    assert.equal(after.last_text, before.last_text);
    assert.deepEqual(after.last_read_at, before.last_read_at);
    assert.equal(after.last_outcome, "empty");
    assert.equal(after.last_outcome_at.toISOString(), "2026-03-03T09:01:00.000Z");
    assert.equal(await count("check_attempt"), 3);
    assert.equal(await count("evidence"), 1);
  });

  await t.test("a late delivery of an older read keeps the newer text and outcome", async () => {
    const before = await source();
    await withTransaction(writer, async (tx) => recordEvidence(tx, await prepareEvidence({
      ...batch, batchId: "batch-0", runId: "run-0",
      pages: [{ ...page, readAt: "2026-02-20T10:00:00Z", text: "Old text. Starter does not include PDF export." }],
      attempts: [{ ...attempt, startedAt: "2026-02-20T09:00:00Z", finishedAt: "2026-02-20T11:00:00Z" }],
    }, { ...run, id: "run-0", batch_id: "batch-0" }, { lookup, vendorHosts })));
    assert.deepEqual(await source(), before);
    // History keeps the earlier sighting.
    const { rows } = await writer.query("SELECT first_seen_at FROM kb.evidence");
    assert.equal(rows[0].first_seen_at.toISOString(), "2026-02-20T10:00:00.000Z");
  });

  await t.test("a partial read is marked partial, not a full copy", async () => {
    await withTransaction(writer, async (tx) => recordEvidence(tx, await prepareEvidence({
      ...batch, batchId: "batch-4", runId: "run-4",
      pages: [{ ...page, readAt: "2026-03-04T10:00:00Z", text: "Starter does not include PDF export." }],
      attempts: [{ ...attempt, outcome: "partial", startedAt: "2026-03-04T09:00:00Z", finishedAt: "2026-03-04T11:00:00Z" }],
    }, { ...run, id: "run-4", batch_id: "batch-4" }, { lookup, vendorHosts })));
    const after = await source();
    assert.equal(after.last_read_outcome, "partial");
    assert.equal(after.last_outcome, "partial");
  });

  await t.test("a foreign question rejects the attempt and every quote resting on it", async () => {
    const before = [await count("check_attempt"), await count("evidence_attempt")];
    const saved = await withTransaction(writer, async (tx) => recordEvidence(tx, await prepareEvidence({
      ...batch, batchId: "batch-5", runId: "run-5",
      attempts: [{ ...attempt, questionId: "q-other" }],
    }, { ...run, id: "run-5", batch_id: "batch-5" }, { lookup, vendorHosts })));
    assert.deepEqual(reasons(saved), ["read-1:unknown_question", "proof-1:rejected_dependency"]);
    assert.deepEqual([await count("check_attempt"), await count("evidence_attempt")], before);
  });

  await t.test("two mirrors are two sources with one origin", async () => {
    const mirrorAttempt = { ...attempt, key: "read-2", url: otherUrl };
    const saved = await withTransaction(writer, async (tx) => recordEvidence(tx, await prepareEvidence({
      ...batch, batchId: "batch-6", runId: "run-6",
      attempts: [attempt, mirrorAttempt], pages: [page, { ...page, url: otherUrl }],
      evidence: [evidence, { ...evidence, key: "proof-2", url: otherUrl, attemptKey: "read-2", authorType: "media" }],
    }, { ...run, id: "run-6", batch_id: "batch-6" }, { lookup, vendorHosts })));
    const ids = [...saved.evidence.values()].map(({ id }) => id);
    const { rows } = await writer.query(
      "SELECT DISTINCT origin_key, count(DISTINCT source_id)::int AS sources FROM kb.evidence WHERE id = ANY($1) GROUP BY origin_key",
      [ids],
    );
    assert.equal(rows.length, 1);
    assert.equal(rows[0].sources, 2);
  });

  await t.test("a vendor subdomain page is published by the vendor", async () => {
    const docs = "https://docs.northstar.example.com/export";
    await withTransaction(writer, async (tx) => recordEvidence(tx, await prepareEvidence({
      ...batch, batchId: "batch-7", runId: "run-7",
      attempts: [{ ...attempt, url: docs }], pages: [{ ...page, url: docs }], evidence: [{ ...evidence, url: docs }],
    }, { ...run, id: "run-7", batch_id: "batch-7" }, { lookup, vendorHosts })));
    const { rows } = await writer.query("SELECT publisher FROM kb.source WHERE url = $1", [docs]);
    assert.deepEqual(rows, [{ publisher: "northstar.example.com" }]);
  });

  await t.test("a stored quote keeps its first author and material type", async () => {
    const saved = await withTransaction(writer, async (tx) => recordEvidence(tx, await prepareEvidence({
      ...batch, batchId: "batch-8", runId: "run-8",
      evidence: [{ ...evidence, authorType: "other", materialType: "pricing" }],
    }, { ...run, id: "run-8", batch_id: "batch-8" }, { lookup, vendorHosts })));
    const record = saved.evidence.get(evidence.key);
    const { rows } = await writer.query("SELECT author_type, material_type FROM kb.evidence WHERE id = $1", [record.id]);
    assert.deepEqual(rows, [{ author_type: "vendor", material_type: "docs" }]);
    assert.deepEqual([record.authorType, record.materialType], ["vendor", "docs"]);
  });

  await t.test("batches reading the same pages in opposite order do not deadlock", async () => {
    const prepareOrder = (id, order) => prepareEvidence({
      ...batch, batchId: id, runId: id, evidence: [],
      attempts: order.map((address, index) => ({ ...attempt, key: `read-${index}`, url: address })),
      pages: order.map((address) => ({ ...page, url: address })),
    }, { ...run, id, batch_id: id }, { lookup, vendorHosts });
    const forward = await prepareOrder("batch-9", [otherUrl, url]);
    const backward = await prepareOrder("batch-10", [url, otherUrl]);
    const waiting = async (n) => {
      const query = "SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted";
      while ((await pools.migration.query(query)).rows[0].n < n) await delay(5);
    };
    // Hold the first source so that both batches queue on it in a known order.
    const holder = await writer.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT 1 FROM kb.source WHERE url = $1 FOR UPDATE", [otherUrl]);
      const first = withTransaction(writer, (tx) => recordEvidence(tx, forward));
      await waiting(1);
      const second = withTransaction(writer, (tx) => recordEvidence(tx, backward));
      await waiting(2);
      await holder.query("ROLLBACK");
      const outcomes = await Promise.allSettled([first, second]);
      assert.deepEqual(outcomes.map(({ status, reason }) => reason?.code ?? status), ["fulfilled", "fulfilled"]);
    } finally {
      holder.release();
    }
  });
});
