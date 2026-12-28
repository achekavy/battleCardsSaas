import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { getDraftSchema, validateDraft } from "../src/collector/draft-schema.mjs";
import { withWorkspace } from "../src/db/workspace.mjs";
import { traceEvidence } from "../src/profile/trace.mjs";
import { traceFragment } from "../src/materials/history.mjs";
import { TOPICS } from "../src/pair/situations.mjs";
import { claimPreviewJob } from "../src/ops/preview-jobs.mjs";
import { enqueueJob } from "../src/ops/jobs.mjs";
import { previewTick } from "../src/ops/preview-tick.mjs";
import { processPreviewJob } from "../src/ops/preview-worker.mjs";
import { processNextJob } from "../src/ops/worker.mjs";
import { readPublicCandidates } from "../src/preview/candidates.mjs";
import { expirePreview } from "../src/preview/expire.mjs";
import { previewCoverage, readPreviewStatus } from "../src/preview/status.mjs";
import { readProfileSnapshot } from "../src/profile/snapshot.mjs";
import { exportRelease } from "../src/release/export.mjs";
import { readReleaseRow } from "../src/release/read.mjs";
import { paidSettings } from "./helpers/pair-run.mjs";
import { startTestPostgres } from "./helpers/postgres.mjs";
import { previewClient, readyProducts } from "./helpers/preview-client.mjs";
import { limits, lookup, modelFor, readRun } from "./helpers/preview-isolation.mjs";
import { batches, expected, pages, timeline } from "./helpers/preview.mjs";

const run = promisify(execFile);
const proofUrl = "https://snitcher.example.com/platform/compare";
const coldCompetitors = expected.firstResult.firstProducts.map((key) => expected.products[key]);
const comparisonText = coldCompetitors.map(({ name, url }) =>
  `Snitcher and ${name} (${url}) both offer company identification for B2B sales teams.`).join("\n");
const linkedComparisons = {
  sections: [8], pages: ["exact-comparisons"],
  evidence: coldCompetitors.map(({ name }, index) => ({
    key: `exact-${index}`, page: "exact-comparisons", quote: comparisonText.split("\n")[index],
    authorType: "vendor", materialType: "comparison",
  })),
  mentions: coldCompetitors.map(({ name, url }, index) => ({
    key: `candidate-${index}`, name, domain: url, context: "Official product comparison", evidenceKeys: [`exact-${index}`],
  })),
};
const narrowProof = "Snitcher and HubSpot Buyer Intent are alternatives for identifying visiting companies.";
const pageFixtures = { ...pages, "exact-comparisons": { url: proofUrl, text: comparisonText },
  "narrow-comparison": { url: `${proofUrl}/buyer-intent`, text: narrowProof } };
const jobsByProduct = {
  B: "Reveal companies visiting a site", C: "Recognize businesses browsing a site",
  D: "See which companies visit", E: "Discover which companies visit a website",
};

function identityFixture(key) {
  const fixture = structuredClone(batches[`identify-${key}`]);
  const job = jobsByProduct[key === "Dealfront" ? "C" : key];
  if (!job) return fixture;
  const [product] = fixture.identity.products;
  const original = product.job;
  product.job = job;
  const addresses = new Map(fixture.pages.map((page) => {
    const id = `${key}-${page}`;
    const originalPage = pages[page];
    pageFixtures[id] = { ...originalPage, text: originalPage.text.replace(original, job) };
    return [page, id];
  }));
  fixture.pages = [...addresses.values()];
  for (const evidence of fixture.evidence) {
    evidence.page = addresses.get(evidence.page);
    evidence.quote = evidence.quote.replace(original, job);
  }
  return fixture;
}

// The fixture observations use the sparse intake format. Messages requires
// every schema field, so fill its empty optionals before handing it to the SDK adapter.
function providerFields(schema, value) {
  if (schema.anyOf) return providerFields(schema.anyOf.find(({ properties }) =>
    properties.type.const === value.type), value);
  if (schema.type === "object") return Object.fromEntries(Object.entries(schema.properties)
    .map(([key, field]) => [key, providerFields(field, value?.[key])]));
  if (schema.type === "array") return (value ?? []).map((entry) => providerFields(schema.items, entry));
  return value ?? "";
}

function collectorAnswer(request, fixture, at) {
  const { mode } = JSON.parse(request.messages[0].content);
  const evidence = fixture.evidence ?? [];
  const draft = providerFields(getDraftSchema(mode), {
    evidence: evidence.map(({ page, ...item }) => ({ ...item, url: pageFixtures[page].url })),
    mentions: fixture.mentions,
    ...(mode === "identify"
      ? { identity: fixture.identity ? [fixture.identity] : [] }
      : { claims: fixture.claims, events: fixture.events, gaps: fixture.gaps }),
  });
  validateDraft(mode, draft);
  const pageKeys = fixture.pages ?? [];
  const content = pageKeys.flatMap((key, index) => {
    const { url, text, outcome } = pageFixtures[key];
    const id = `fetch-${index}`;
    return [
      { type: "server_tool_use", name: "web_fetch", id, input: { url } },
      { type: "web_fetch_tool_result", tool_use_id: id, content: outcome === "unreachable"
        ? { type: "web_fetch_tool_error", error_code: "url_not_accessible" }
        : { type: "web_fetch_result", url, retrieved_at: at.toISOString(), content: {
          type: "document", title: key, source: { type: "text", media_type: "text/plain", data: text },
        } } },
    ];
  });
  content.push({ type: "text", text: JSON.stringify(draft) });
  return { model: request.model, stop_reason: "end_turn", content,
    usage: { input_tokens: 100, output_tokens: 50, server_tool_use: { web_fetch_requests: pageKeys.length } } };
}

async function bench(t, { dailyCeiling = 20, dailyAddressLimit, clock = Date.now(), virtualWorker = false, clientNow } = {}) {
  const { pools } = await startTestPostgres(t, { maxConnections: 12 });
  const deps = { ops: pools.ops_worker, ws: pools.ws_worker, kb: pools.kb_writer, impact: pools.impact_reader };
  const { ops, kb, ws } = deps;
  const now = () => new Date(clock);
  const advanceTo = (at) => { assert.ok(+at >= clock); clock = +at; };
  const http = await previewClient(t, deps, { dailyAddressLimit, now: clientNow ?? now });
  const privateCalls = [];
  const publicCalls = [];
  const config = { limits, lookup, dailyCeiling, budgetUsd: 20, model: modelFor(privateCalls) };
  const original = config.model.client.messages.create;
  config.model.client.messages.create = async (request) => {
    const response = await original(request);
    const { candidate } = JSON.parse(request.messages[0].content);
    if (candidate?.name !== expected.products.F.name) return response;
    const limit = candidate.facts.find(({ predicate }) => predicate === "feature.requirement");
    assert.ok(limit, "the reserve needs an accepted prerequisite");
    const text = response.content.at(-1);
    const answer = JSON.parse(text.text);
    text.text = JSON.stringify({ ...answer, fit: "narrow", limitKeys: [limit.key], scenario: limit.value.text });
    return response;
  };
  async function alignDatabaseClock() {
    const wait = clock - Date.now();
    if (!virtualWorker && wait > 0 && wait < 10_000) await delay(wait);
  }

  const jobs = async (where, args = []) => (await ops.query(
    `SELECT * FROM ops.job WHERE ${where} ORDER BY run_after, id`, args,
  )).rows;

  async function work(preview, action) {
    const [job] = await jobs("workspace_id = $1 AND status = 'queued' AND payload->>'action' = $2", [preview.id, action]);
    assert.ok(job, `expected a queued ${action}`);
    advanceTo(Math.max(clock, +job.run_after));
    await alignDatabaseClock();
    const result = await processPreviewJob(deps, config, { jobId: job.id, now });
    assert.equal(result.outcome, "advanced", JSON.stringify(result));
    return readRun(ws, preview.id);
  }

  async function collect(job, fixture, { afterIntake, recoveryAt } = {}) {
    // Snapshots also use PostgreSQL's transaction clock. Keep the short
    // evidence-producing steps at or before that clock.
    if (fixture.evidence?.length) await alignDatabaseClock();
    return processNextJob({ ops, kb, lookup, now: recoveryAt ? () => new Date(recoveryAt) : now, jobId: job.id, afterIntake,
      config: { ...paidSettings(), live: true }, client: { messages: { async create(request) {
        const input = JSON.parse(request.messages[0].content);
        assert.equal(input.mode, job.payload.mode);
        if (input.mode === "identify") assert.equal(input.target.url, job.payload.target.url);
        assert.ok(!(await pools.migration.query(
          "SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND state LIKE 'idle in transaction%'",
        )).rowCount, "no database transaction held across Messages");
        publicCalls.push(input);
        assert.equal(recoveryAt, undefined, "a committed intake receipt must recover without Messages");
        const findings = typeof fixture === "function" ? fixture(input) : fixture;
        return collectorAnswer(request, findings, now());
      } } } });
  }

  async function receive(job, fixture, options) {
    const result = await collect(job, fixture, options);
    assert.ok(["done", "recovered"].includes(result.state), JSON.stringify(result));
    assert.equal(result.error ?? result.intake?.error ?? null, null, JSON.stringify(result));
    return result;
  }

  async function collectQueued(job, fixture) {
    advanceTo(Math.max(clock + 1, +job.run_after));
    return receive(job, fixture);
  }

  async function identify(preview, fixture) {
    const started = await work(preview, "start");
    assert.equal(started.awaitingJobIds.length, 1);
    const [job] = await jobs("id = $1", started.awaitingJobIds);
    assert.equal(job.payload.mode, "identify");
    await receive(job, fixture);
    return work(preview, "identify");
  }

  async function enqueuePublic(scope, fixture, maxFetches = 6) {
    // Intake orders observations on the same source by the actual read time.
    advanceTo(Math.max(clock + 1, Date.now()));
    const job = await enqueueJob(ops, {
      taskId: randomUUID(), priority: "interactive", ...scope,
      budget: { maxSearches: 0, maxFetches, deadline: new Date(clock + 60_000).toISOString() },
    }, { reason: "initial", now: now() });
    const [stored] = await jobs("id = $1", [job.id]);
    return receive(stored, fixture);
  }
  const research = (productId, fixture, sections = fixture.sections) =>
    enqueuePublic({ mode: "research", productId, sections }, fixture);
  const reidentify = (fixture, url = fixture.target, maxFetches = 6) =>
    enqueuePublic({ mode: "identify", target: { url } }, fixture, maxFetches);
  const visit = async (key) => {
    const fixture = identityFixture(key);
    const preview = await http.create(fixture.target);
    const result = await identify(preview, fixture);
    assert.ok(result.productId, JSON.stringify(result));
    return { preview, id: result.productId };
  };
  return { deps, pools, config, http, jobs, work, identify, visit, research, reidentify,
    collect, receive, collectQueued, now, advanceTo, publicCalls, privateCalls };
}

const coldSeller = expected.products.A;
const coldEventRival = expected.products.B;
const coldVendor = { name: "Cobalt Software", domain: "cobalt.example.com" };
const sharedRivals = [
  { name: "Beacon Visits", url: "https://cobalt.example.com/beacon", job: "Recognize businesses browsing a site",
    page: "cold-library" },
  { name: "Prism Insights", url: "https://cobalt.example.com/prism", job: "See which companies visit",
    page: "cold-support" },
];
const coldRivals = [coldEventRival, ...sharedRivals];
const unconfirmedRival = { name: "Quartz Visits", url: "https://quartz.example.com/visitor-id" };
const coldCase = `Alder evaluated Snitcher and ${coldEventRival.name} (${coldEventRival.url}) before making a choice.`;
const unconfirmedComparison = "Snitcher and Quartz Visits both offer company identification for B2B sales teams.";
const coldCompare = sharedRivals.map(({ name, url }) =>
  `Snitcher and ${name} (${url}) both offer company identification for B2B sales teams.`);
const sharedQuote = ({ name, job }) => `${name} helps B2B sales teams ${job}.`;

Object.assign(pageFixtures, {
  "cold-case": { url: "https://snitcher.example.com/platform/alder", text: coldCase },
  "cold-comparisons": { url: "https://snitcher.example.com/platform/alternatives",
    text: [...coldCompare, unconfirmedComparison].join("\n") },
  "cold-library": { url: "https://cobalt.example.com/resources/offer-guide",
    text: [`See the official support guide at https://support.cobalt.example.com/guides/visitors.`,
      ...sharedRivals.map(sharedQuote)].join("\n\n") },
  "cold-support": { url: "https://support.cobalt.example.com/guides/visitors",
    text: [...sharedRivals].reverse().map(sharedQuote).join("\n\n") },
});
for (const { name, url } of sharedRivals) {
  pageFixtures[name] = { url, text: `${coldVendor.name} offers ${name} for B2B sales teams. Read the product guides at ${pageFixtures["cold-library"].url} and ${pageFixtures["cold-support"].url}.` };
}

const coldDiscovery = {
  pages: ["cold-comparisons", "cold-case"],
  evidence: [
    ...coldCompare.map((quote, index) => ({ key: `mention-${index}`, page: "cold-comparisons", quote,
      authorType: "vendor", materialType: "comparison" })),
    { key: "quartz", page: "cold-comparisons", quote: unconfirmedComparison,
      authorType: "vendor", materialType: "comparison" },
    { key: "alder", page: "cold-case", quote: coldCase, authorType: "vendor", materialType: "case_study" },
  ],
  mentions: [
    ...sharedRivals.map(({ name, url }, index) => ({ key: `rival-${index}`,
      name, domain: url, context: "Product comparison", evidenceKeys: [`mention-${index}`] })),
    { key: "unconfirmed", name: unconfirmedRival.name, domain: unconfirmedRival.url,
      context: "Address proposed without a literal public link", evidenceKeys: ["quartz"] },
  ],
  events: [{
    key: "alder-evaluated", customer: { name: "Alder" }, kind: "evaluated", confirmation: "vendor_case",
    participants: [{ name: coldSeller.name, role: "considered" },
      { name: coldEventRival.name, domain: coldEventRival.url, role: "considered" }],
    evidenceKeys: ["alder"],
  }],
};

function coldIdentity({ name, url }) {
  if (name === coldEventRival.name) return identityFixture("B");
  return {
    pages: [name],
    evidence: [{ key: "identity", page: name, quote: pageFixtures[name].text, authorType: "vendor", materialType: "about" }],
    identity: { vendor: coldVendor, verdict: "one_product", evidenceKeys: ["identity"],
      products: [{ name, urls: [url], formerNames: [], buyer: "B2B sales teams", job: "", isMain: false }] },
  };
}

function coldSharedFacts(rival) {
  const { page } = rival;
  const neighbor = sharedRivals.find(({ name }) => name !== rival.name);
  return {
    pages: [page],
    evidence: [rival, neighbor].map((product, i) => ({
      key: `job-${i}`, page, quote: sharedQuote(product), authorType: "vendor", materialType: "docs",
    })),
    claims: [rival, neighbor].map(({ job }, i) => ({
      key: i ? "neighbor-job" : "own-job", section: 1, predicate: "product.job", subject: {}, conditions: {},
      value: { type: "text", text: job }, vendorWording: job, kind: "vendor_claim", evidenceKeys: [`job-${i}`],
    })),
  };
}

function reportUnsupportedTopics(b) {
  const original = b.config.model.client.messages.create;
  b.config.model.client.messages.create = async (request) => {
    const response = await original(request);
    const input = JSON.parse(request.messages[0].content);
    if (input.stage === "pair" && !input.firstCardOnly) {
      const text = response.content.at(-1);
      const draft = JSON.parse(text.text);
      assert.equal(draft.cards[0]?.topic, "summary");
      const feature = input.situations.find(({ topic }) => topic === "feature")?.feature;
      assert.equal(feature, "company-identification");
      draft.gaps = TOPICS.filter((topic) => topic !== "summary").map((topic) => ({
        topic, feature: topic === "feature" ? feature : "", code: "missing_data",
        explanation: `The checked public material does not support a separate ${topic} comparison.`, conditionKeys: [],
      }));
      text.text = JSON.stringify(draft);
    }
    return response;
  };
}

async function finishColdChecks(b, preview) {
  for (let step = 0; step < 10; step++) {
    for (const job of await b.jobs("kind = 'research' AND status = 'queued'")) {
      assert.equal(job.payload.mode, "research", JSON.stringify(job.payload));
      const { intake } = await b.collectQueued(job, gapsForCheckedQuestions);
      assert.deepEqual(intake.rejected, []);
    }
    const run = await b.work(preview, "search");
    if (run.outcome.followUp?.finishedAt) return run;
  }
  assert.fail("the public and pair checklists did not finish");
}

test("cold preview publishes three new competitors from one POST and reuses the checked profiles", async (t) => {
  let clientAt;
  const b = await bench(t, { clientNow: () => clientAt ?? new Date(Math.max(+b.now(), Date.now())) });
  reportUnsupportedTopics(b);
  const { kb, ws } = b.deps;
  for (const [schema, tables] of Object.entries({
    kb: ["vendor", "product", "product_domain", "claim", "mention", "mention_address", "customer_event", "batch_receipt"],
    ws: ["workspace", "preview_run", "competitor", "material", "release"],
    ops: ["job", "collector_run", "usage"],
  })) {
    for (const table of tables) {
      assert.equal((await b.pools.migration.query(`SELECT 1 FROM ${schema}.${table}`)).rowCount, 0, `${schema}.${table}`);
    }
  }
  b.advanceTo(Date.now());
  const preview = await b.http.create(batches["identify-A"].target);
  assert.deepEqual(names(await b.http.poll(preview)), []);
  const seller = await b.identify(preview, batches["identify-A"]);
  assert.ok(seller.productId);
  const searching = await b.work(preview, "search");
  const [discovery] = await b.jobs("id = ANY($1) AND payload->'sections' = '[1,8]'::jsonb", [searching.awaitingJobIds]);
  assert.ok(discovery);
  const { intake } = await b.collectQueued(discovery, coldDiscovery);
  assert.deepEqual(intake.rejected, []);
  const candidates = await readPublicCandidates(ws, seller.productId);
  assert.equal(candidates.needAlternatives, true);
  assert.ok(candidates.candidates.every(({ productId, url }) => !productId && !url));
  const { rows: links } = await kb.query(`
    SELECT m.name, a.url, e.quote,
      EXISTS (SELECT 1 FROM kb.event_participant p WHERE p.mention_id = m.id) AS event_side
    FROM kb.mention_address a JOIN kb.mention m ON m.id = a.mention_id
    JOIN kb.evidence e ON e.id = a.evidence_id
    ORDER BY a.url
  `);
  assert.deepEqual(links, [
    ...sharedRivals.map(({ name, url }, index) => ({ name, url, quote: coldCompare[index], event_side: false })),
    { ...coldEventRival, quote: coldCase, event_side: true },
  ].sort((a, b) => a.url.localeCompare(b.url)));
  assert.equal((await kb.query("SELECT 1 FROM kb.mention WHERE name = $1", [coldEventRival.name])).rowCount, 1);

  const planned = await b.work(preview, "search");
  const candidateJobs = await b.jobs("id = ANY($1) AND payload->>'mode' = 'identify'", [planned.awaitingJobIds]);
  assert.deepEqual(candidateJobs.map(({ payload }) => payload.target.url).sort(), coldRivals.map(({ url }) => url).sort());
  const pending = new Map();
  const ids = new Map([[coldSeller.name, seller.productId]]);
  async function register(rival) {
    const job = candidateJobs.find(({ payload }) => payload.target.url === rival.url);
    const { registry, next, intake } = await b.collectQueued(job, coldIdentity(rival));
    assert.deepEqual(intake.rejected, []);
    assert.equal(registry.state, "registered");
    assert.equal(registry.products.length, 1);
    assert.equal(next.length, 1, "identify passes its known read remainder to scoped research");
    ids.set(rival.name, registry.products[0]);
    const [research] = await b.jobs("id = $1", next);
    assert.equal(research.payload.productId, registry.products[0]);
    assert.equal(research.payload.budget.maxFetches, 1);
    pending.set(rival.name, research);
  }
  await register(coldEventRival);
  await register(sharedRivals[0]);
  await register(sharedRivals[1]);
  assert.equal(new Set(ids.values()).size, 4);
  const { rows: bindings } = await kb.query(`
    SELECT p.name, d.url, p.vendor_id, v.main_domain FROM kb.product p
    JOIN kb.product_domain d ON d.product_id = p.id JOIN kb.vendor v ON v.id = p.vendor_id
    WHERE p.id = ANY($1) ORDER BY p.name
  `, [sharedRivals.map(({ name }) => ids.get(name))]);
  assert.deepEqual(bindings.map(({ name, url, main_domain }) => ({ name, url, main_domain })),
    sharedRivals.map(({ name, url }) => ({ name, url, main_domain: coldVendor.domain })));
  assert.equal(new Set(bindings.map(({ vendor_id }) => vendor_id)).size, 1);
  assert.equal((await kb.query("SELECT 1 FROM kb.product")).rowCount, 4);

  const [sellerResearch] = await b.jobs("kind = 'research' AND payload->>'productId' = $1 AND payload->'sections' = '[1,2,3,4,5,6,7,8]'::jsonb",
    [seller.productId]);
  assert.ok(sellerResearch);
  const { intake: sellerFacts } = await b.collectQueued(sellerResearch, (input) => ({
    ...gapsForCheckedQuestions(input, "a-features"),
    evidence: batches["facts-A"].evidence.filter(({ key }) => key === "A.company-identification"),
    claims: batches["facts-A"].claims.filter(({ key }) => key === "A.company-identification"),
  }));
  assert.deepEqual(sellerFacts.rejected, []);
  assert.equal(sellerFacts.accepted.observations, 1);
  await b.work(preview, "search");
  const first = await b.http.poll(preview);
  assert.deepEqual(names(first), [coldEventRival.name]);
  assert.ok(first.body.timings.firstCardMs >= 0 && first.body.timings.firstCardMs <= first.elapsedMs);
  assert.equal(first.body.timings.threeCompetitorsMs, undefined);
  for (const rival of sharedRivals) {
    const result = await b.collectQueued(pending.get(rival.name), (input) => {
      assert.deepEqual(input.product, { name: rival.name, urls: [rival.url] });
      return {
        ...coldSharedFacts(rival),
        gaps: gapsForCheckedQuestions(input, rival.page).gaps.filter(({ predicate }) => predicate !== "product.job"),
      };
    });
    assert.deepEqual(result.intake.rejected.map(({ key, reason }) => ({ key, reason })),
      [{ key: "neighbor-job", reason: "product_not_supported" }]);
    assert.equal(result.intake.accepted.observations, 1);
    await b.work(preview, "search");
  }
  const third = await b.http.poll(preview);
  const rivalNames = coldRivals.map(({ name }) => name).sort();
  assert.deepEqual(names(third), rivalNames);
  assert.equal(third.body.timings.firstCardMs, first.body.timings.firstCardMs);
  assert.ok(third.body.timings.threeCompetitorsMs >= first.body.timings.firstCardMs);
  assert.ok(third.body.timings.threeCompetitorsMs <= third.elapsedMs);
  const deadlineMs = expected.firstResult.deadlineMs;
  assert.ok(first.elapsedMs < third.elapsedMs && third.elapsedMs < deadlineMs);
  const run = await readRun(ws, preview.id);
  const coverage = await withWorkspace(ws, preview.id, (db) =>
    previewCoverage(db, run, new Date(+run.receivedAt + deadlineMs).toISOString()));
  assert.equal(coverage.comparable, true);
  assert.equal(coverage.threeCompetitors.ms, third.body.timings.threeCompetitorsMs);
  assert.deepEqual(coverage.at120.products, coldRivals.map(({ name }) => ids.get(name)).sort());
  assert.ok(!b.publicCalls.some(({ target }) => target?.url === unconfirmedRival.url));
  assert.ok(third.body.reserve.some(({ name, url, when }) =>
    name === unconfirmedRival.name && !url && when.startsWith("Hypothesis:")), JSON.stringify(third.body.reserve));
  const firstThreeRelease = await withWorkspace(ws, preview.id, (db) => readReleaseRow(db, preview.id));

  const checked = await finishColdChecks(b, preview);
  const { followUp, completedAt } = checked.outcome;
  assert.equal(followUp.reason, "done", JSON.stringify({
    expansion: followUp.expansion, pairs: followUp.remaining.pairs,
    unchecked: followUp.remaining.products.map(({ unchecked, section9Checked }) => ({ unchecked, section9Checked })),
  }));
  assert.equal(completedAt, followUp.finishedAt);
  assert.ok(followUp.remaining.products.every(({ unchecked, section9Checked }) => unchecked === 0 && section9Checked));
  const final = await b.http.open(preview);
  assert.equal(final.body.state, "partial");
  assert.deepEqual(names(final), rivalNames);
  assert.ok(final.body.timings.completeMs >= final.body.timings.threeCompetitorsMs);
  assert.equal(final.body.timings.completeMs, Date.parse(followUp.finishedAt) - +run.receivedAt);
  for (const { name, cards } of readyProducts(third.body)) {
    assert.equal(cards.length, 1);
    assert.equal(cards[0].points.length, 2);
    assert.ok(cards[0].say && cards[0].ask);
    for (const [locator, owner] of [["say", coldSeller], ["points[0]", coldSeller], ["points[1]", coldRivals.find((rival) => rival.name === name)]]) {
      const traced = await traceFragment(ws, preview.id, firstThreeRelease.n, cards[0].id, locator);
      assert.deepEqual(traced.facts.map(({ productId }) => productId), [ids.get(owner.name)]);
      if (owner.page) {
        const { url } = pageFixtures[owner.page];
        assert.deepEqual(traced.evidence.map(({ url, quote }) => ({ url, quote })), [{ url, quote: sharedQuote(owner) }]);
        assert.equal(traced.text, owner.job);
        const { rows: [{ day }] } = await kb.query(`
          SELECT (a.finished_at AT TIME ZONE 'UTC')::date::text AS day
          FROM kb.observation o JOIN kb.check_attempt a ON a.id = o.check_attempt_id
          WHERE o.version_id = $1 AND o.evidence_id = $2
        `, [traced.facts[0].versionId, traced.evidence[0].evidenceId]);
        assert.deepEqual(cards[0].sources.filter((source) => source.url === url), [{ url, checkedAt: day, kind: "public" }]);
      }
    }
  }

  const publicJobs = await b.jobs("kind = 'research'");
  assert.ok(publicJobs.every(({ status, attempts }) => status === "done" && attempts === 1));
  const { rows: collectorRuns } = await b.deps.ops.query("SELECT job_id, task FROM ops.collector_run ORDER BY job_id");
  assert.deepEqual(collectorRuns.map(({ job_id }) => job_id), publicJobs.map(({ id }) => id).sort());
  for (const { job_id: jobId, task } of collectorRuns) {
    const job = publicJobs.find(({ id }) => id === jobId);
    assert.deepEqual(job.request_ids, [task.taskId]);
    assert.deepEqual(task, job.payload);
  }
  assert.ok(b.publicCalls.every((input) => !("taskId" in input)));
  const callsBefore = b.publicCalls.length;
  const privateBefore = b.privateCalls.length;
  const publicUsage = async () => (await b.deps.ops.query(
    "SELECT attempt_id, job_id, record FROM ops.usage WHERE NOT record ? 'workspaceId' ORDER BY attempt_id",
  )).rows;
  const publicUsageBefore = await publicUsage();
  assert.equal(publicUsageBefore.length, callsBefore);
  assert.equal(new Set(publicUsageBefore.map(({ job_id }) => job_id)).size, publicJobs.length);
  await b.work(preview, "search");
  assert.equal(b.publicCalls.length, callsBefore, "same state cannot repeat a public call");
  assert.equal(b.privateCalls.length, privateBefore, "same state cannot repeat a private call");
  assert.equal(callsBefore, publicJobs.length);
  assert.deepEqual(b.publicCalls.filter(({ mode }) => mode === "identify").map(({ target }) => target.url).sort(),
    [batches["identify-A"].target, ...coldRivals.map(({ url }) => url)].sort());
  b.advanceTo(Math.max(+b.now(), Date.now()));
  const repeat = await b.http.create(batches["identify-A"].target);
  assert.notEqual(repeat.previewId, preview.previewId);
  assert.notEqual(repeat.accessToken, preview.accessToken);
  assert.equal((await b.work(repeat, "start")).productId, seller.productId);
  const repeated = await b.work(repeat, "search");
  assert.deepEqual(repeated.awaitingJobIds, []);
  const repeatedHttp = await b.http.open(repeat);
  assert.deepEqual(names(repeatedHttp), rivalNames);
  assert.deepEqual(readyProducts(repeatedHttp.body), readyProducts(final.body));
  assert.equal(b.publicCalls.length, callsBefore);
  assert.deepEqual(await publicUsage(), publicUsageBefore);
  assert.deepEqual((await b.jobs("kind = 'research'")).map(({ id }) => id), publicJobs.map(({ id }) => id));
  for (const [owner, other] of [[preview, repeat], [repeat, preview]]) {
    assert.equal((await b.http.request(`/${owner.previewId}/status`, other)).status, 404);
  }
  const releaseFor = (visit) => withWorkspace(ws, visit.id, (db) => readReleaseRow(db, visit.id));
  const [originalRelease, repeatRelease] = await Promise.all([releaseFor(preview), releaseFor(repeat)]);
  assert.equal(originalRelease.content.workspaceId, preview.id);
  assert.equal(repeatRelease.content.workspaceId, repeat.id);
  assert.ok(originalRelease.content.competitors.every(({ productId }) =>
    repeatRelease.content.competitors.some((entry) => entry.productId === productId)));
  assert.ok(!repeatRelease.material_version_ids.some((id) => originalRelease.material_version_ids.includes(id)));

  // Simulate the client poll at the boundary; PostgreSQL records real commits.
  clientAt = new Date(preview.sentAt + deadlineMs);
  const cutoff = await b.http.poll(preview);
  assert.equal(cutoff.elapsedMs, 120_000);
  assert.deepEqual(names(cutoff), rivalNames);

  const { rows: counts } = await b.deps.ops.query(`
    SELECT purpose, record ? 'workspaceId' AS private, count(*)::int AS calls,
      sum(coalesce((record->>'searches')::int, 0))::int AS searches,
      sum(coalesce((record->>'fetches')::int, 0))::int AS fetches
    FROM ops.usage GROUP BY 1, 2 ORDER BY 2, 1
  `);
  assert.equal(counts.filter(({ private: own }) => !own).reduce((total, { calls }) => total + calls, 0), callsBefore);
  const callsByStage = (calls) => {
    const counts = {};
    for (const { stage = "fit" } of calls) counts[stage] = (counts[stage] ?? 0) + 1;
    return counts;
  };
  t.diagnostic(JSON.stringify({
    clientMs: { first: first.elapsedMs, third: third.elapsedMs, cutoff: cutoff.elapsedMs, end: final.elapsedMs, repeat: repeatedHttp.elapsedMs },
    serverMs: final.body.timings, finishReason: followUp.reason, publicJobs: publicJobs.length,
    identify: b.publicCalls.filter(({ mode }) => mode === "identify").length,
    privateCalls: callsByStage(b.privateCalls.slice(0, privateBefore)),
    repeat: { publicCalls: b.publicCalls.length - callsBefore, privateCalls: callsByStage(b.privateCalls.slice(privateBefore)) },
    usage: counts,
  }));
});


test("cold preview leaves an unconfirmed candidate address out of the queue and explains the missing comparison", async (t) => {
  const b = await bench(t);
  const preview = await b.http.create(batches["identify-A"].target);
  await b.identify(preview, batches["identify-A"]);
  const searching = await b.work(preview, "search");
  const [discovery] = await b.jobs("id = ANY($1) AND payload->'sections' = '[1,8]'::jsonb", [searching.awaitingJobIds]);
  const { intake } = await b.collectQueued(discovery, {
    pages: ["cold-comparisons"],
    evidence: coldDiscovery.evidence.filter(({ key }) => key === "quartz"),
    mentions: coldDiscovery.mentions.filter(({ key }) => key === "unconfirmed"),
  });
  assert.deepEqual(intake.rejected, []);
  await b.work(preview, "search");
  const initial = await b.http.poll(preview);
  assert.deepEqual(names(initial), []);
  assert.deepEqual(initial.body.reserve.map(({ name }) => name), [unconfirmedRival.name]);
  assert.ok(initial.body.reserve.every(({ url, when }) => !url && when.startsWith("Hypothesis:")));
  assert.deepEqual((await b.jobs("payload->>'mode' = 'identify'")).map(({ payload }) => payload.target.url),
    [batches["identify-A"].target]);
  assert.equal((await b.deps.kb.query("SELECT 1 FROM kb.mention_address")).rowCount, 0);
  assert.equal((await b.deps.kb.query("SELECT 1 FROM kb.product")).rowCount, 1);
  const run = await readRun(b.deps.ws, preview.id);
  const cutoff = new Date(+run.receivedAt + expected.firstResult.deadlineMs);
  const justBefore = await readPreviewStatus(b.deps.ws, preview, { now: new Date(+cutoff - 1) });
  const atCutoff = await readPreviewStatus(b.deps.ws, preview, { now: cutoff });
  assert.deepEqual(justBefore.reasons, []);
  assert.deepEqual(atCutoff.reasons, [
    "Public evidence did not confirm enough suitable alternatives.",
    "No verified comparison is available yet. Research is still in progress after the 120-second target.",
  ]);
  assert.deepEqual(atCutoff.timings, {});
  assert.deepEqual(readyProducts(atCutoff), []);
});

const names = ({ body }) => readyProducts(body).map(({ name }) => name).sort();

async function validateExport(t, b, preview) {
  const tmp = await mkdtemp(join(await realpath(tmpdir()), "battlecards-acceptance-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const target = join(tmp, "release");
  const release = await exportRelease(b.deps.ws, preview.id, target, { now: b.now() });
  const files = (await readdir(target, { recursive: true })).filter((file) => file.includes("/") && file.endsWith(".json"));
  assert.ok(files.length > 0);
  await run("uv", ["run", "--offline", "--quiet",
    "../../agents/battlecard-generator/scripts/validate.py", ...files.map((file) => join(target, file))]);
  for (const file of files) {
    const cards = JSON.parse(await readFile(join(target, file), "utf8"));
    const document = await readFile(join(target, file.replace(/\.json$/, ".md")), "utf8");
    assert.ok(document.length > 0);
    assert.ok(cards.length > 0);
    for (const card of cards) {
      assert.ok(card.points.length >= expected.firstResult.minimumVerifiedArgumentsPerCard);
      assert.ok(card.points.length <= expected.firstResult.maximumVerifiedArgumentsPerCard);
      for (const [locator, text] of [["say", card.say], ...card.points.map((point, index) => [`points[${index}]`, point])]) {
        const trace = await traceFragment(b.deps.ws, preview.id, release.releaseN, card.id, locator);
        assert.equal(trace.text, text);
        assert.equal(trace.facts.length, 1);
        assert.equal(trace.facts[0].predicate, "product.job");
        assert.ok(trace.evidence.length > 0);
        assert.ok(trace.evidence.every(({ url, quote }) =>
          Object.values(pageFixtures).some((page) => page.url === url && page.text.includes(quote))), locator);
        assert.ok(trace.evidence.some(({ url, quote }) => quote.includes(text.replace(/[.!?]$/, "")) &&
          card.sources.some((source) => source.url === url && Number.isFinite(Date.parse(source.checkedAt)))), text);
      }
    }
  }
  return files.length;
}

test("established profiles produce independent releases, a fresh repeat and a reverse pair", async (t) => {
  const b = await bench(t);
  const a = await b.visit("A");
  const leadForensics = await b.visit("B");
  await b.research(a.id, linkedComparisons);
  await b.work(a.preview, "search");
  const opened = await b.http.open(a.preview);
  assert.deepEqual(names(opened), [expected.products.B.name]);

  const dealfront = await b.visit("Dealfront");
  const renamed = await b.reidentify(identityFixture("C"));
  assert.deepEqual(renamed.registry.products, [dealfront.id]);
  await b.work(a.preview, "search");
  assert.deepEqual(names(await b.http.poll(a.preview)), [expected.products.C.name, expected.products.B.name].sort());

  const rb2b = await b.visit("D");
  await b.work(a.preview, "search");
  const three = await b.http.poll(a.preview);
  assert.deepEqual(names(three), coldCompetitors.map(({ name }) => name).sort());
  assert.ok(three.body.timings.threeCompetitorsMs >= three.body.timings.firstCardMs);
  const releases = await withWorkspace(b.deps.ws, a.preview.id, (db) =>
    db.query("SELECT content FROM ws.release ORDER BY n").then(({ rows }) => rows.map(({ content }) =>
      content.competitors.filter(({ cards }) => cards.length).length)));
  assert.deepEqual([...new Set(releases)], [1, 2, 3]);
  assert.equal(await validateExport(t, b, a.preview), 3);

  const collectCount = b.publicCalls.length;
  // Run the client transport boundary against actual HTTP responses from
  // independent warm visits, with synthetic request and response latency.
  const { requestLatencyMs, responseLatencyMs, pollIntervalMs, thirdReleaseControls } = timeline.firstResult;
  for (const { elapsedMs, onTime } of thirdReleaseControls) {
    let clientTime = 0;
    const client = await previewClient(t, b.deps, {
      now: () => new Date(clientTime),
      departure: () => { clientTime += requestLatencyMs; },
      arrival: () => { clientTime += responseLatencyMs; },
    });
    const current = await client.create(batches["identify-A"].target);
    assert.deepEqual(names(await client.open(current)), []);
    const pollAt = elapsedMs - requestLatencyMs - responseLatencyMs;
    clientTime = pollAt - pollIntervalMs;
    assert.deepEqual(names(await client.poll(current)), []);
    await b.work(current, "start");
    await b.work(current, "search");
    clientTime = pollAt;
    const displayed = await client.poll(current);
    assert.deepEqual(names(displayed), names(three));
    assert.equal(displayed.elapsedMs, elapsedMs);
    assert.equal(displayed.elapsedMs <= expected.firstResult.deadlineMs, onTime);
  }

  const repeat = await b.http.create(batches["identify-A"].target);
  const repeated = await b.work(repeat, "start");
  assert.equal(repeated.productId, a.id);
  assert.notEqual(repeat.accessToken, a.preview.accessToken);
  assert.notEqual(repeat.id, a.preview.id);
  await b.work(repeat, "search");
  assert.deepEqual(names(await b.http.open(repeat)), names(three));
  assert.equal(await validateExport(t, b, repeat), 3);
  assert.deepEqual(await b.http.request(`/${repeat.previewId}/status`, a.preview), {
    status: 404, retryAfter: null, body: { error: "not_found" },
  });

  await b.work(leadForensics.preview, "search");
  assert.deepEqual(names(await b.http.open(leadForensics.preview)), [expected.products.A.name]);
  assert.equal(await validateExport(t, b, leadForensics.preview), 1);
  assert.equal(b.publicCalls.length, collectCount, "repeat and reverse used established public data");
  assert.ok(b.privateCalls.every(({ request }) => request.tools === undefined));
  t.diagnostic(JSON.stringify({ established: three.body.timings, repeat: (await b.http.poll(repeat)).body.timings }));

  for (const id of [a.id, leadForensics.id, dealfront.id, rb2b.id]) {
    const profile = await readProfileSnapshot(b.deps.kb, id, b.now().toISOString().slice(0, 10));
    assert.deepEqual(profile.sections.map(({ n }) => n), expected.quality.sections);
    assert.ok(profile.sections[0].facts.some(({ predicate }) => predicate === "product.job"));
    t.diagnostic(JSON.stringify({ sections: profile.sections.map(({ n, status }) => ({ section: n, ...status })) }));
  }

  const leadinfo = await b.visit("E");
  await b.research(leadinfo.id, batches["facts-E"]);
  await b.work(a.preview, "search");
  const fourth = await b.http.open(a.preview);
  assert.deepEqual(names(fourth), [...names(three), expected.products.E.name].sort());
  assert.equal(fourth.body.timings.threeCompetitorsMs, three.body.timings.threeCompetitorsMs);

  const hubspot = await b.visit("F");
  const module = structuredClone(batches["facts-F"]);
  const [prerequisite] = module.claims;
  module.claims.push({ ...prerequisite, key: "F.requirement", predicate: "feature.requirement",
    subject: { capability: prerequisite.subject.capability }, value: { type: "text", text: "Teams work in HubSpot." } });
  await b.research(hubspot.id, module);
  await b.research(a.id, {
    sections: [8], pages: ["narrow-comparison"],
    evidence: [{ key: "narrow", page: "narrow-comparison", quote: narrowProof, authorType: "vendor", materialType: "comparison" }],
    mentions: [{ key: "hubspot", name: expected.products.F.name, domain: expected.products.F.url,
      context: "Alternative with a prerequisite", evidenceKeys: ["narrow"] }],
  });
  await b.work(a.preview, "search");
  const reserve = await b.http.poll(a.preview);
  assert.deepEqual(names(reserve), names(fourth));
  assert.deepEqual(reserve.body.reserve, [{
    ...expected.products.F,
    when: `Narrower fit; consider when the buyer matches this public limit: ${prerequisite.vendorWording}`,
  }]);

  const oneOff = await b.visit("oneOff");
  const [{ id, run_after: cleanupAt }] = await b.jobs("workspace_id = $1 AND kind = 'preview_cleanup'", [oneOff.preview.id]);
  const cleanupClock = () => new Date(+cleanupAt + 1);
  const claim = await claimPreviewJob(b.deps.ops, { jobId: id, now: cleanupClock() });
  const cleaned = await expirePreview(b.deps, claim, { now: cleanupClock, databaseNow: cleanupClock() });
  assert.equal(cleaned.outcome, "deleted");
  assert.equal((await b.http.request(`/${oneOff.preview.previewId}/status`, oneOff.preview)).status, 404);
  const { rows: active } = await b.deps.kb.query("SELECT id FROM kb.product WHERE status = 'active'");
  assert.deepEqual(active.map((entry) => entry.id).sort(),
    [a.id, leadForensics.id, dealfront.id, rb2b.id, leadinfo.id, hubspot.id, oneOff.id].sort());
});

test("HTTP preserves exact product choice and distinguishes DNS from ambiguous provider results", async (t) => {
  const b = await bench(t);
  const invalid = await b.http.submit(timeline.incomplete.badAddress);
  assert.deepEqual(invalid, { status: 400, retryAfter: null, body: { error: "invalid_request" } });
  assert.deepEqual(await b.jobs("true"), []);

  const ambiguous = await b.http.create(batches["identify-ambiguous"].target);
  await b.identify(ambiguous, batches["identify-ambiguous"]);
  const { body: choice } = await b.http.open(ambiguous);
  assert.equal(choice.state, "needs_choice");
  assert.deepEqual(choice.choice.map(({ url }) => url).sort(), [expected.products.A.url, expected.products.API.url].sort());
  assert.deepEqual(choice.reasons, []);
  assert.equal((await b.http.choose(ambiguous, expected.products.A.url)).status, 202);
  await b.work(ambiguous, "identify");
  assert.deepEqual((await b.http.poll(ambiguous)).body.product, expected.products.A);

  for (const key of ["blocked", "unreachable"]) {
    const fixture = batches[`identify-${key}`];
    const preview = await b.http.create(fixture.target);
    const state = await b.identify(preview, fixture);
    const { body } = await b.http.poll(preview);
    assert.deepEqual(state.reasons, ["product_not_identified"]);
    assert.equal(body.state, "failed");
    assert.deepEqual(body.reasons, ["We could not identify a product from the public website."]);
    assert.deepEqual(readyProducts(body), []);
    const { rows: [attempt] } = await b.deps.kb.query(`
      SELECT a.outcome, a.error FROM kb.check_attempt a JOIN kb.source s ON s.id = a.source_id WHERE s.url = $1
    `, [fixture.target]);
    assert.deepEqual(attempt, key === "blocked"
      ? { outcome: "read", error: null }
      : { outcome: "unreachable", error: "url_not_accessible" });
  }

  b.config.lookup = async () => [];
  const dns = await b.http.create("unresolved.example.com");
  assert.deepEqual((await b.work(dns, "start")).reasons, ["site_unreachable"]);
  const { body } = await b.http.poll(dns);
  assert.equal(body.state, "failed");
  assert.deepEqual(body.reasons, ["We could not reach the product website."]);
  assert.equal((await b.jobs("payload->'target'->>'url' = $1", ["https://unresolved.example.com/"])).length, 0);
  b.config.lookup = lookup;
  const closed = await b.visit("closed");
  await b.research(closed.id, batches["close-product"]);
  const stopped = await b.work(closed.preview, "search");
  assert.deepEqual(stopped.reasons, ["seller_closed"]);
  assert.deepEqual(stopped.actions, []);
  const result = await b.http.poll(closed.preview);
  assert.equal(result.body.state, "failed");
  assert.deepEqual(result.body.reasons, ["The seller's product is confirmed closed."]);
  assert.deepEqual(readyProducts(result.body), []);
});

test("concurrent visits share public identify and recover its committed receipt without a second call", async (t) => {
  const b = await bench(t);
  const [v, repeat, rival] = await Promise.all(Object.values(timeline.concurrent.probes)
    .map((domain) => b.http.create(domain)));
  const [first, second, opposite] = await Promise.all([b.work(v, "start"), b.work(repeat, "start"), b.work(rival, "start")]);
  assert.equal(first.awaitingJobIds.length, 1);
  assert.deepEqual(first.awaitingJobIds, second.awaitingJobIds);
  assert.equal((await b.jobs("payload->>'mode' = 'identify'")).length, 2);
  const [rivalJob] = await b.jobs("id = $1", opposite.awaitingJobIds);
  await b.receive(rivalJob, identityFixture("B"));
  const rivalRun = await b.work(rival, "identify");
  assert.ok(rivalRun.productId);
  const [job] = await b.jobs("id = $1", first.awaitingJobIds);
  await assert.rejects(b.collect(job, batches["identify-A"], {
    afterIntake() { throw new Error("simulated worker exit after intake"); },
  }), /simulated worker exit after intake/);

  const [held] = await b.jobs("id = $1", [job.id]);
  assert.equal(held.status, "running");
  const recovered = await b.receive(job, {}, { recoveryAt: held.lease_until });
  assert.equal(recovered.state, "recovered");
  assert.equal(b.publicCalls.filter(({ target }) => target?.url === job.payload.target.url).length, 1);
  const identified = await b.work(v, "identify");
  assert.equal((await b.work(repeat, "identify")).productId, identified.productId);
  assert.notEqual(v.accessToken, repeat.accessToken);
  assert.equal((await b.http.request(`/${repeat.previewId}/status`, v)).status, 404);
  assert.equal((await b.deps.kb.query("SELECT 1 FROM kb.product WHERE name = 'Snitcher'")).rowCount, 1);
  const { rows: usage } = await b.deps.ops.query("SELECT record FROM ops.usage WHERE job_id = $1", [job.id]);
  assert.equal(usage.length, 1);
  assert.equal(usage[0].record.fetches, 1);
  assert.equal(usage[0].record.workspaceId, undefined);
  await b.reidentify(batches["identify-alias"]);
  const alias = await b.http.create(timeline.concurrent.alternateDomain);
  assert.equal((await b.work(alias, "start")).productId, identified.productId);
  await b.research(identified.productId, linkedComparisons);
  await Promise.all([b.work(v, "search"), b.work(repeat, "search"), b.work(rival, "search")]);
  assert.deepEqual(names(await b.http.poll(v)), [expected.products.B.name]);
  assert.deepEqual(names(await b.http.poll(repeat)), [expected.products.B.name]);
  assert.deepEqual(names(await b.http.poll(rival)), [expected.products.A.name]);
  assert.deepEqual((await b.jobs("payload->>'mode' = 'identify' AND payload->'target'->>'url' = $1",
    [batches["identify-B"].target])).map(({ id }) => id), [rivalJob.id]);
  const releases = await Promise.all([v, repeat, rival].map((preview) => withWorkspace(b.deps.ws, preview.id, (db) =>
    readReleaseRow(db, preview.id))));
  assert.ok(releases.every((release) => release?.material_version_ids.length > 0));
  assert.equal(new Set(releases.flatMap(({ material_version_ids: ids }) => ids)).size,
    releases.reduce((sum, { material_version_ids: ids }) => sum + ids.length, 0));
});

test("admission rejects before work; a restarted worker resumes the same deferred link", async (t) => {
  const day = 86_400_000;
  const submitAt = new Date(new Date().toISOString().slice(0, 10) + "T23:55:00Z").getTime() - 2 * day;
  const night = submitAt + (2 * 60 + 5) * 60_000;
  t.mock.timers.enable({ apis: ["Date"], now: submitAt });
  const b = await bench(t, { dailyCeiling: 2, dailyAddressLimit: 20, clock: submitAt, virtualWorker: true });

  assert.equal((await b.http.submit("cedar.example.com", "rejected")).status, 403);
  assert.equal((await b.http.request("", { body: { domain: "cedar.example.com" } })).status, 400);
  assert.deepEqual(await b.jobs("true"), []);

  const known = await b.identify(await b.http.create(batches["identify-B"].target, "valid-once"), identityFixture("B"));
  assert.ok(known.productId);
  const beforeReplay = (await b.jobs("true")).length;
  assert.equal((await b.http.submit("cedar.example.com", "valid-once")).status, 403);
  assert.equal((await b.jobs("true")).length, beforeReplay);

  const visits = await Promise.all(timeline.admission.raceDomains.map((domain) => b.http.create(domain)));
  const results = await Promise.all(visits.map((preview) => b.work(preview, "start")));
  assert.deepEqual(results.map(({ state }) => state).sort(), ["deferred", "identifying"]);
  const winner = results.find(({ state }) => state === "identifying");
  const [publicJob] = await b.jobs("id = $1", winner.awaitingJobIds);
  assert.ok(publicJob);
  assert.equal((await b.jobs("payload->>'mode' = 'identify'")).length, 2);

  const knownAgain = await b.http.create(batches["identify-B"].target);
  assert.equal((await b.work(knownAgain, "start")).productId, known.productId);
  const preview = await b.http.create(batches["identify-A"].target);
  const deferred = await b.work(preview, "start");
  assert.equal(deferred.state, "deferred");
  assert.equal(+deferred.deferredUntil, night);
  const { body: waiting } = await b.http.open(preview);
  assert.equal(waiting.state, "deferred");
  assert.ok(waiting.reasons.includes(`Research is scheduled to start at ${new Date(night).toISOString().replace(".000Z", "Z")} (UTC).`));

  const [nightJob] = await b.jobs("workspace_id = $1 AND payload->>'action' = 'night_start'", [preview.id]);
  const { deps, config } = b;
  const worker = (at) => processPreviewJob(deps, { ...config }, { jobId: nightJob.id, now: () => new Date(at) });
  assert.equal((await worker(night - 1)).outcome, "idle");
  assert.equal((await worker(night)).outcome, "advanced");
  const queued = await readRun(deps.ws, preview.id);
  const [resumed] = await b.jobs("id = $1", queued.awaitingJobIds);
  assert.equal(resumed.payload.target.url, batches["identify-A"].target);

  b.advanceTo(night);
  t.mock.timers.setTime(night);
  await b.receive(resumed, batches["identify-A"]);
  await b.work(preview, "identify");
  // Background work at night, with an established B and a cold A.
  const searching = await b.work(preview, "search");
  const [discovery] = await b.jobs("id = ANY($1) AND payload->'sections' = '[1,8]'::jsonb", [searching.awaitingJobIds]);
  assert.ok(discovery);
  await b.receive(discovery, linkedComparisons);
  await b.work(preview, "search");
  const opened = await b.http.open(preview);
  assert.equal(opened.body.previewId, preview.previewId);
  assert.deepEqual(names(opened), [expected.products.B.name]);
  assert.equal(opened.body.timings.threeCompetitorsMs, undefined);

  const missed = visits[results.findIndex(({ state }) => state === "deferred")];
  const late = night + 4 * 3_600_000;
  assert.ok((await previewTick(deps, { now: late })).nightDelayed >= 1);
  assert.ok((await previewTick(deps, { now: late })).nightDelayed >= 1);
  b.advanceTo(late);
  t.mock.timers.setTime(late);
  const resumedLate = await b.work(missed, "night_start");
  assert.equal(resumedLate.awaitingJobIds.length, 1);
  assert.equal((await b.http.poll(missed)).body.state, "identifying");
});

test("the address ceiling rejects an extra visitor before enqueuing any work", async (t) => {
  const b = await bench(t, { dailyAddressLimit: timeline.admission.addressLimit });
  for (const domain of timeline.admission.raceDomains) await b.http.create(domain);
  const queued = await b.jobs("true");
  const rejection = await b.http.submit(batches["identify-A"].target);
  assert.deepEqual([rejection.status, rejection.body], [429, { error: "rate_limited" }]);
  assert.deepEqual(await b.jobs("true"), queued);
  assert.deepEqual(b.publicCalls, []);
});

test("joint choice, reprint, renamed product and opposite switches retain their actual roles", async (t) => {
  const b = await bench(t);
  const { kb, ws } = b.deps;
  const a = await b.visit("A");
  const leadForensics = await b.visit("B");
  const dealfront = await b.visit("Dealfront");
  const renamed = await b.reidentify(identityFixture("C"));
  assert.deepEqual(renamed.registry.products, [dealfront.id]);
  await b.research(leadForensics.id, batches["adacta-reprint"]);
  await b.research(a.id, batches["facts-A"]);
  const before = await readPublicCandidates(ws, a.id);
  const [joint] = before.events.filter(({ customer }) => customer === "Adacta");
  assert.equal(before.events.filter(({ customer }) => customer === "Adacta").length, 1);
  assert.deepEqual(joint.participants.map(({ productId, role }) => [productId, role]).sort(), [
    [a.id, "chosen"], [leadForensics.id, "considered"], [dealfront.id, "considered"],
  ].sort());
  assert.deepEqual(new Set(joint.origins.map(({ url }) => url)), new Set([pages.adacta.url, pages["adacta-reprint"].url]));
  await b.research(dealfront.id, batches["reverse-switch"]);
  for (const seller of [a.id, dealfront.id]) {
    const { events } = await readPublicCandidates(ws, seller);
    for (const [customer, from, to] of [["Waylay", dealfront.id, a.id], ["Juniper", a.id, dealfront.id]]) {
      const event = events.find((entry) => entry.customer === customer);
      assert.ok(event, customer);
      assert.equal(event.participants.find(({ role }) => role === "from").productId, from);
      assert.equal(event.participants.find(({ role }) => role === "to").productId, to);
    }
  }
  await b.work(a.preview, "search");
  const { body } = await b.http.open(a.preview);
  assert.deepEqual(readyProducts(body).map(({ name }) => name).sort(), ["Lead Forensics", "Leadfeeder"]);
  assert.equal(body.timings.threeCompetitorsMs, undefined);
  assert.ok(body.reasons.includes("Verified answers are available for 2 of the 3 target products."));
  assert.deepEqual(body.competitors.filter(({ kind }) => kind !== "product").map(({ kind }) => kind).sort(), ["build", "status_quo"]);
  assert.ok(body.competitors.filter(({ kind }) => kind !== "product").every(({ url, cards }) => !url && !cards.length));
  assert.equal((await kb.query("SELECT 1 FROM kb.product")).rowCount, 3);

  // The bad read is accepted as an attempt but does not erase the existing pair.
  await b.research(a.id, batches["known-site-failure"]);
  assert.deepEqual(names(await b.http.poll(a.preview)), ["Lead Forensics", "Leadfeeder"]);
  const { rows } = await kb.query(`
    SELECT a.outcome FROM kb.check_attempt a JOIN kb.source s ON s.id = a.source_id WHERE s.url = $1
  `, [pages["known-failure"].url]);
  assert.ok(rows.some(({ outcome }) => outcome === "unreachable"));

  const snapshot = (id) => readProfileSnapshot(kb, id, b.now().toISOString().slice(0, 10));
  const integration = (profile) => profile.sections[3].facts.find(({ predicate }) => predicate === "integration.action");
  const previous = integration(await snapshot(a.id));
  assert.equal(previous.value.state, "yes");
  await b.research(a.id, batches["missing-source"]);
  const afterLoss = await snapshot(a.id);
  assert.equal(integration(afterLoss).versionId, previous.versionId);
  assert.equal((await traceEvidence(kb, previous.evidence[0].evidenceId)).stillOnPage, false);
  assert.ok(afterLoss.sections[3].gaps.some(({ kind }) => kind === "not_found"));
  await b.research(a.id, batches["changed-export"]);
  assert.equal(integration(await snapshot(a.id)).value.state, "excluded");

  await b.research(leadForensics.id, batches["facts-B"]);
  const crm = integration(await snapshot(leadForensics.id));
  assert.equal(crm.value.state, "conditional");
  assert.equal(crm.value.condition, expected.proofs["B.hubspot-automatic"].condition);

  await b.research(dealfront.id, batches["facts-C"]);
  await b.research(dealfront.id, batches["conflicting-source"]);
  const choices = (await snapshot(dealfront.id)).sections[2];
  assert.ok(choices.conflicts.length > 0);
  assert.ok(!choices.facts.some(({ subject }) => subject.capability === "csv-export"));

  const rb2b = await b.visit("D");
  await b.research(rb2b.id, batches["facts-D"]);
  const markets = (await snapshot(rb2b.id)).sections[2].facts
    .filter(({ subject }) => subject.capability === "person-identification");
  const excludedRegions = expected.proofs["D.non-us-no-people"].regions;
  const us = expected.proofs["D.us-people"];
  assert.deepEqual(markets.map(({ conditions, value }) => [conditions.region, value.state]).sort(),
    [...excludedRegions.map((region) => [region.toLowerCase(), "excluded"]), [us.region.toLowerCase(), us.state]].sort());
  assert.doesNotMatch(JSON.stringify(await b.http.poll(a.preview)), /automatically creates|includes CSV export for EU/);
});

test("HTTP ordering is independent of reprint arrival and changes on new public cases", async (t) => {
  const ranked = ({ body }) => readyProducts(body).map(({ name, key, why }) => ({ name, key, why }));
  const leadfeederName = expected.products.C.name;
  const forensicsName = expected.products.B.name;
  const newCases = ["Alder Works", "Northstar Supply"].map((name) => ({
    name, quote: `${name} switched from Snitcher to Lead Forensics.`,
  }));
  const page = "forensics-switches";
  const url = "https://leadforensics.example.com/cases/alder-and-northstar";
  pageFixtures[page] = { url, text: newCases.map(({ quote }) => quote).join("\n") };
  const switches = {
    sections: [8], pages: [page],
    evidence: newCases.map(({ quote }, index) => ({
      key: `proof-${index}`, page, quote, authorType: "vendor", materialType: "case_study",
    })),
    events: newCases.map(({ name }, index) => ({
      key: `switch-${index}`, customer: { name }, kind: "switched", confirmation: "vendor_case",
      participants: [{ name: "Snitcher", role: "from" }, { name: forensicsName, role: "to" }],
      evidenceKeys: [`proof-${index}`],
    })),
  };

  const outcomes = [];
  for (const order of timeline.snitcher.arrivalOrders) {
    await t.test(order.join(" → "), async (orderTest) => {
      const b = await bench(orderTest);
      const a = await b.visit("A");
      const forensics = await b.visit("B");
      const leadfeeder = await b.visit("Dealfront");
      assert.deepEqual((await b.reidentify(identityFixture("C"))).registry.products, [leadfeeder.id]);

      // Keep the joint choice separate from Waylay so either first copy
      // stands on its own before we introduce a directional case.
      const original = structuredClone(batches["facts-A"]);
      original.pages = ["adacta"];
      original.evidence = original.evidence.filter(({ page: source }) => source === "adacta");
      original.claims = [];
      original.mentions = [];
      original.events = original.events.filter(({ customer }) => customer.name === "Adacta");
      const reprint = structuredClone(batches["adacta-reprint"]);
      // Register the former name in both trials before delivering either copy.
      const copies = { "facts-A": [a.id, original], "adacta-reprint": [forensics.id, reprint] };

      for (const copy of order) {
        await b.research(...copies[copy]);
        await b.work(a.preview, "search");
        const { body } = await b.http.poll(a.preview);
        const pairs = ranked({ body });
        assert.equal(pairs.length, 2);
        assert.ok(pairs.every(({ why }) => why.includes("1 confirmed evaluation of both products")));
      }
      const jointCases = (await readPublicCandidates(b.deps.ws, a.id)).events.filter(({ customer }) => customer === "Adacta");
      assert.equal(jointCases.length, 1);
      assert.deepEqual(new Set(jointCases[0].origins.map(({ url: source }) => source)),
        new Set([pages.adacta.url, pages["adacta-reprint"].url]));
      assert.deepEqual(jointCases[0].participants.map(({ productId, role }) => [productId, role]).sort(),
        [[a.id, "chosen"], [leadfeeder.id, "considered"], [forensics.id, "considered"]].sort());

      const waylay = structuredClone(batches["facts-A"]);
      waylay.pages = ["waylay"];
      waylay.evidence = waylay.evidence.filter(({ page: source }) => source === "waylay");
      waylay.events = waylay.events.filter(({ customer }) => customer.name === "Waylay");
      waylay.claims = [];
      waylay.mentions = [];
      await b.research(a.id, waylay);
      await b.work(a.preview, "search");
      const before = ranked(await b.http.poll(a.preview));
      assert.deepEqual(before.map(({ name }) => name), [leadfeederName, forensicsName]);
      assert.match(before[0].why, /1 confirmed switch from Leadfeeder to Snitcher/);

      await b.research(forensics.id, switches);
      await b.work(a.preview, "search");
      const after = ranked(await b.http.poll(a.preview));
      assert.deepEqual(after.map(({ name }) => name), [forensicsName, leadfeederName]);
      assert.match(after[0].why, /2 confirmed switches from Snitcher to Lead Forensics/);
      assert.deepEqual(after.map(({ key }) => key), before.map(({ key }) => key).reverse());
      outcomes.push({ before, after });
    });
  }
  assert.equal(outcomes.length, 2);
  assert.deepEqual(outcomes[0], outcomes[1]);
});

test("a public fact changed during verification fences the stale publication and preserves the neighbor", async (t) => {
  const b = await bench(t);
  const a = await b.visit("A");
  const c = await b.visit("C");
  const { ws, kb } = b.deps;
  const release = () => withWorkspace(ws, a.preview.id, (db) => readReleaseRow(db, a.preview.id));
  const readJob = async (id) => {
    const profile = await readProfileSnapshot(kb, id, b.now().toISOString().slice(0, 10));
    return profile.sections[0].facts.find(({ predicate }) => predicate === "product.job");
  };

  await b.research(a.id, linkedComparisons);
  await b.work(a.preview, "search");
  const { body: initial } = await b.http.open(a.preview);
  const [neighbor] = readyProducts(initial);
  assert.equal(neighbor?.name, expected.products.C.name);
  const neighborRelease = await release();
  const forensics = await b.visit("B");
  const before = await readJob(forensics.id);
  const previousJob = jobsByProduct.B;
  assert.deepEqual(before.value, { type: "text", text: previousJob });
  const newJob = "Recognize companies that browse a website";
  const page = "forensics-revised-offer";
  const quote = `Forensics Software offers Lead Forensics for B2B sales teams to ${newJob}.`;
  pageFixtures[page] = { url: expected.products.B.url, text: quote };
  const change = {
    sections: [1], pages: [page],
    evidence: [{ key: "new-job", page, quote, authorType: "vendor", materialType: "about" }],
    claims: [{
      key: "job", section: 1, predicate: "product.job", subject: {}, conditions: {},
      value: { type: "text", text: newJob }, vendorWording: newJob, kind: "vendor_claim", evidenceKeys: ["new-job"],
    }],
  };

  let raced = false;
  const send = b.config.model.client.messages.create;
  b.config.model.client.messages.create = async (request) => {
    const response = await send(request);
    const input = JSON.parse(request.messages[0].content);
    const stale = input.stage === "verify" && input.text.some(({ materialKey, text }) =>
      materialKey === "lead-forensics.summary.shortlist" && text === previousJob);
    if (!raced && stale) {
      raced = true;
      const result = await b.research(forensics.id, change);
      assert.ok(result.intake.changes.some(({ kind, claimId, previousVersionId }) =>
        kind === "changed" && claimId === before.claimId && previousVersionId === before.versionId), JSON.stringify(result.intake));
      assert.equal((await release()).n, neighborRelease.n);
      assert.deepEqual(readyProducts((await b.http.poll(a.preview)).body), [neighbor]);
    }
    return response;
  };

  await b.work(a.preview, "search");
  assert.equal(raced, true, "the verifier saw the old argument before the public update committed");
  const current = await readJob(forensics.id);
  assert.equal(current.claimId, before.claimId);
  assert.notEqual(current.versionId, before.versionId);
  assert.deepEqual(current.value, { type: "text", text: newJob });
  const immediately = await b.http.poll(a.preview);
  assert.deepEqual(readyProducts(immediately.body).find(({ key }) => key === neighbor.key), neighbor);
  assert.ok(!JSON.stringify(immediately.body).includes(previousJob));

  await b.work(a.preview, "search");
  const { body } = await b.http.poll(a.preview);
  assert.deepEqual(readyProducts(body).find(({ key }) => key === neighbor.key), neighbor);
  const rival = readyProducts(body).find(({ name }) => name === expected.products.B.name);
  assert.ok(rival?.cards.some(({ points }) => points.includes(newJob)));
  for (const card of rival.cards.filter(({ points }) => points.includes(newJob))) {
    const index = card.points.indexOf(newJob);
    const trace = await traceFragment(ws, a.preview.id, (await release()).n, card.id, `points[${index}]`);
    assert.equal(trace.facts[0].versionId, current.versionId);
    assert.ok(trace.evidence.some((item) => item.url === expected.products.B.url && item.quote === quote));
  }
  const { rows: published } = await withWorkspace(ws, a.preview.id, (db) => db.query(`
    SELECT DISTINCT m.key, v.content FROM ws.release r
    JOIN ws.material_version v ON v.workspace_id = r.workspace_id AND v.id = ANY(r.material_version_ids)
    JOIN ws.material m ON m.workspace_id = v.workspace_id AND m.id = v.material_id
    WHERE m.kind <> 'brief'
  `));
  assert.ok(published.some(({ key }) => key === rival.cards[0].id));
  assert.ok(published.every(({ content }) => !JSON.stringify(content).includes(previousJob)));
});

function gapsForCheckedQuestions(input, page = `checklist-${input.product.name}`) {
  if (!pageFixtures[page]) {
    const url = new URL("/docs/availability", input.product.urls[0]).href;
    pageFixtures[page] = { url, text: `${input.product.name} publishes an overview of its offer on its product page. Further details are available on request.` };
  }
  const { url } = pageFixtures[page];
  const scopes = [...input.checklist, ...input.questions].map(({ section, predicate, subject = {}, conditions = {} }) =>
    ({ section, predicate, subject, conditions }));
  const distinct = new Map(scopes.map((scope) => [JSON.stringify(scope), scope]));
  return { pages: [page], gaps: [...distinct.values()].map((scope, index) => ({
    ...scope, key: `gap-${index}`, kind: "not_found", checked: [url],
    text: `The public availability page does not answer ${scope.predicate} for this scope.`,
  })) };
}

test("the preview worker completes only a fully checked profile and pair checklist", async (t) => {
  for (const existingResearch of [false, true]) {
    await t.test(existingResearch ? "previously researched profiles" : "mostly unchecked profiles", async (scenario) => {
      const b = await bench(scenario);
      const ids = {};
      // Register with one official read per product. The public worker has no
      // remaining registration budget for a separate full-profile job.
      for (const key of ["A", "B", "C", "D", "F"]) {
        const result = await b.reidentify(identityFixture(key), undefined, 1);
        assert.equal(result.registry.products.length, 1);
        ids[key] = result.registry.products[0];
        assert.deepEqual(result.next, []);
      }
      await b.research(ids.A, linkedComparisons);
      await b.research(ids.A, {
        sections: [3], pages: ["a-features"],
        evidence: [batches["facts-A"].evidence.find(({ key }) => key === "A.company-identification")],
        claims: [batches["facts-A"].claims.find(({ key }) => key === "A.company-identification")],
      });
      const module = structuredClone(batches["facts-F"]);
      const [proof] = module.claims;
      module.claims.push({ ...proof, key: "F.requirement", predicate: "feature.requirement",
        subject: { capability: proof.subject.capability }, value: { type: "text", text: "Teams work in HubSpot." } });
      await b.research(ids.F, module);
      await b.research(ids.A, {
        sections: [8], pages: ["narrow-comparison"],
        evidence: [{ key: "narrow", page: "narrow-comparison", quote: narrowProof, authorType: "vendor", materialType: "comparison" }],
        mentions: [{ key: "hubspot", name: expected.products.F.name, domain: expected.products.F.url,
          context: "Alternative with a prerequisite", evidenceKeys: ["narrow"] }],
      });

      if (existingResearch) {
        for (const id of Object.values(ids)) {
          await b.research(id, gapsForCheckedQuestions, [2, 3, 4, 5]);
        }
      }

      reportUnsupportedTopics(b);

      const preview = await b.http.create(batches["identify-A"].target);
      await b.work(preview, "start");
      let checked = await b.work(preview, "search");
      const initial = await b.http.poll(preview);
      assert.deepEqual(names(initial), coldCompetitors.map(({ name }) => name).sort());
      assert.equal(initial.body.timings.completeMs, undefined);
      const initialScopes = checked.outcome.followUp.research;
      assert.ok(initialScopes.length > 0);
      assert.ok(initialScopes.some(({ productId }) => productId === ids.F), "reserve receives background research");

      const attempted = new Set();
      const questionsByProduct = new Map();
      const longScope = (await b.jobs("kind = 'research' AND status = 'queued'"))
        .find(({ work_key }) => work_key.startsWith("research:"));
      if (!existingResearch) {
        assert.ok(longScope);
        const repeatId = randomUUID();
        const repeated = await enqueueJob(b.deps.ops, {
          ...longScope.payload, taskId: repeatId, questionIds: [...longScope.payload.questionIds].reverse(),
        }, { reason: "preview", now: b.now() });
        assert.equal(repeated.id, longScope.id);
        assert.ok(repeated.request_ids.includes(repeatId));
      }
      for (let iteration = 0; iteration < 8 && !checked.outcome.followUp.finishedAt; iteration++) {
        const queue = await b.jobs("kind = 'research' AND status = 'queued'");
        for (const job of queue) {
          const { productId, questionIds, budget } = job.payload;
          if (initialScopes.some(({ taskId }) => job.request_ids.includes(taskId))) {
            assert.equal(budget.maxSearches, limits.work.background.maxSearches);
            assert.equal(budget.maxFetches, limits.work.background.maxFetches);
            assert.ok(!questionsByProduct.has(productId), "one background allowance per product");
            questionsByProduct.set(productId, questionIds);
          }
          const { intake } = await b.receive(job, gapsForCheckedQuestions);
          assert.deepEqual(intake.rejected, []);
          assert.ok(intake.accepted.gaps > 0);
          attempted.add(job.id);
        }
        checked = await b.work(preview, "search");
      }
      assert.ok(checked.outcome.followUp.finishedAt, "the attempt must end");
      assert.ok(attempted.size > 0);
      const { followUp, completedAt } = checked.outcome;
      const { products, pairs } = followUp.remaining;
      assert.equal(followUp.reason, "done");
      assert.deepEqual(Object.values(followUp.expansion), ["done", "done", "done"]);
      assert.deepEqual(new Set(products.map(({ productId }) => productId)), new Set(Object.values(ids)));
      assert.ok(products.every(({ gapsWithoutAttempt, section9Checked }) => gapsWithoutAttempt === 0 && section9Checked));
      assert.equal(pairs.length, 3);
      assert.ok(pairs.every(({ topicsPending, released }) => topicsPending === 0 && released), JSON.stringify({
        reason: followUp.reason, expansion: followUp.expansion, pairs,
        pairCalls: b.privateCalls.filter(({ stage }) => stage === "pair").map(({ input }) =>
          ({ first: input.firstCardOnly, topics: input.topics, rowsToWrite: input.rowsToWrite })),
      }));
      assert.ok(products.some(({ gaps }) => gaps.some(({ kind }) => kind === "not_found")));

      const { rows: unprovenGaps } = await b.deps.kb.query(`
        SELECT h.question_id FROM kb.question_history h LEFT JOIN kb.check_attempt a ON a.id = h.check_attempt_id
        WHERE h.kind = 'not_found' AND (a.id IS NULL OR a.outcome <> 'read' OR cardinality(h.checked) = 0)
      `);
      assert.deepEqual(unprovenGaps, []);
      const { body } = await b.http.open(preview);
      assert.equal(body.state, "partial");
      scenario.diagnostic(JSON.stringify({ existingResearch, attempted: attempted.size, reason: followUp.reason,
        unchecked: Object.fromEntries(Object.entries(ids).map(([key, id]) =>
          [key, products.find(({ productId }) => productId === id)?.unchecked])),
        completedAt, timings: body.timings, state: body.state }));
      assert.ok(products.every(({ unchecked }) => unchecked === 0));
      assert.equal(completedAt, followUp.finishedAt);
      assert.ok(body.timings.completeMs >= body.timings.threeCompetitorsMs);
      assert.equal(questionsByProduct.size, Object.keys(ids).length);
      if (!existingResearch) assert.ok([...questionsByProduct].some(([id, questions]) =>
        Buffer.byteLength(JSON.stringify([id, ...questions])) > 2000));
      for (const [productId, questionIds] of questionsByProduct) {
        assert.equal(new Set(questionIds).size, questionIds.length);
        const received = b.publicCalls.filter(({ questions }) =>
          questions?.some(({ questionId }) => questionIds.includes(questionId)));
        assert.equal(received.length, 1, `one public call for background scope of ${productId}`);
        assert.deepEqual(received[0].questions.map(({ questionId }) => questionId).sort(), [...questionIds].sort());
      }
    });
  }
});
