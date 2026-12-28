import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { withWorkspace } from "../src/db/workspace.mjs";
import { claimJob, enqueueJob, finishJob } from "../src/ops/jobs.mjs";
import { dispatchChange } from "../src/ops/dispatch.mjs";
import { registerPairBuild } from "../src/ops/pair-attempts.mjs";
import { processPairJob } from "../src/ops/pair-worker.mjs";
import { saveUsage } from "../src/ops/usage.mjs";
import { processNextJob } from "../src/ops/worker.mjs";
import { createBudget, pairCaller } from "../src/pair/messages.mjs";
import { profileSnapshot } from "../src/profile/snapshot.mjs";
import { acceptPairBatch, buildBatch, loadPairFixtures } from "./helpers/pair.mjs";
import { createPreview } from "../src/preview/access.mjs";
import { preparePreviewFirst } from "../src/preview/first.mjs";
import { advancePreviewFollowUp } from "../src/preview/follow-up.mjs";
import { readRelease } from "../src/release/read.mjs";
import { datedNow, modelDouble, paidSettings, part, smallPairWorld } from "./helpers/pair-run.mjs";
import { startTestPostgres } from "./helpers/postgres.mjs";

const limits = JSON.parse(readFileSync(new URL("./fixtures/preview/limits.json", import.meta.url)));
const domain = "https://snitcher.example.com/";

async function world(t) {
  const { pools } = await startTestPostgres(t);
  const { deps, productIds, create } = await smallPairWorld(pools);
  const pair = { key: "leadfeeder", productId: productIds.bravo };
  const reserve = productIds.charlie;
  assert.ok(reserve);
  async function preview({ publish = true, receivedAt = datedNow() } = {}) {
    const { workspaceId, previewId } = await createPreview(deps.ws, { domain, receivedAt });
    const inside = (work) => withWorkspace(deps.ws, workspaceId, work);
    await inside(async (client) => {
      await client.query("UPDATE ws.preview_run SET product_id = $1", [productIds.alpha]);
      await client.query(`
        INSERT INTO ws.competitor (workspace_id,id,key,kind,product_id,selection,reason)
        VALUES ($1,'main','leadfeeder','product',$2,'main','Public comparison'),
               ($1,'reserve','reserve','product',$3,'reserve','Reserve conditions')
      `, [workspaceId, pair.productId, reserve]);
    });
    const calls = [];
    const call = modelDouble(calls);
    if (publish) {
      const first = await preparePreviewFirst(deps, workspaceId, { operationKey: "first", call, now: datedNow });
      await first.publishPair(pair);
    }
    const run = (options = {}, stillOwned = async () => true) => advancePreviewFollowUp(deps, {
      workspaceId, step: 0, stillOwned,
    }, { limits, call, now: datedNow, ...options });
    return { workspaceId, previewId, inside, run, calls, call };
  }
  return { deps, productIds, pair, reserve, create, preview, owner: pools.migration };
}

const researchRows = async ({ ops }) => (await ops.query("SELECT * FROM ops.job WHERE kind = 'research' ORDER BY created_at,id")).rows;

test("a worker can expand and queue a concrete remainder after the visitor leaves", async (t) => {
  const { deps, productIds, pair, reserve, preview, create } = await world(t);
  const first = await preview();
  const other = await preview();
  await create("company");
  const before = await readRelease(deps.ws, first.workspaceId, { now: datedNow() });
  assert.equal((await first.run()).state, "waiting");
  const jobs = await researchRows(deps);
  assert.deepEqual(new Set(jobs.map(({ payload }) => payload.productId)), new Set([productIds.alpha, pair.productId, reserve]));
  for (const { payload, idempotency_key: key, workspace_id: scope } of jobs) {
    assert.equal(scope, null);
    assert.equal(payload.priority, "background");
    assert.equal(payload.mode, "research");
    assert.equal(payload.sections, undefined);
    assert.ok(payload.questionIds.length);
    assert.ok(Buffer.byteLength(key) < 2700);
    assert.match(payload.taskId, /^[0-9a-f-]{36}$/u);
    assert.ok(!JSON.stringify(payload).includes(first.workspaceId));
    assert.ok(!JSON.stringify(payload).includes(first.previewId));
    const { rows } = await deps.kb.query("SELECT section,predicate,status FROM kb.question WHERE id = ANY($1)", [payload.questionIds]);
    assert.equal(rows.length, payload.questionIds.length);
    assert.ok(rows.every(({ section, predicate, status }) => section < 9 && predicate !== "product.job" && status === "open"));
  }
  const after = await readRelease(deps.ws, first.workspaceId, { now: datedNow() });
  assert.equal(after.competitors.length, 1);
  assert.equal(after.competitors[0].key, pair.key);
  assert.equal(after.competitors[0].cards[0].id, before.competitors[0].cards[0].id);
  assert.equal(first.calls.filter(({ stage }) => stage === "pair").length, 2);
  assert.equal(first.calls.findLast(({ stage }) => stage === "pair").input.firstCardOnly, false);
  assert.equal((await readRelease(deps.ws, other.workspaceId, { now: datedNow() })).n, 1);
  const { rowCount: foreignOutcomes } = await other.inside((client) => client.query(
    "SELECT outcome FROM ws.preview_run WHERE workspace_id = $1", [first.workspaceId],
  ));
  assert.equal(foreignOutcomes, 0);
  for (const pool of [deps.kb, deps.ops]) {
    await assert.rejects(pool.query("SELECT outcome FROM ws.preview_run"), { code: "42501" });
  }
  await assert.rejects(readRelease(deps.ws, "company", { now: datedNow() }), { code: "release_unavailable" });
  assert.equal((await other.run()).state, "waiting");
  assert.equal((await researchRows(deps)).length, jobs.length);
  assert.equal((await first.run()).state, "waiting");
  assert.equal(first.calls.filter(({ stage }) => stage === "pair").length, 2);

  for (const job of jobs) {
    const claim = await claimJob(deps.ops, { now: datedNow(), jobId: job.id });
    assert.ok(await finishJob(deps.ops, claim, { status: "failed", error: "deadline_exceeded", now: datedNow() }));
  }
  for (let count = 0; count < 3; count += 1) assert.equal((await first.run()).state, "finished");
  assert.equal((await researchRows(deps)).length, jobs.length);
  const { rows: [{ outcome }] } = await first.inside((client) => client.query("SELECT outcome FROM ws.preview_run"));
  assert.equal(outcome.attempts.length, 1);
  assert.equal(outcome.attempts[0].reason, "deadline");
  const reserveQuestions = new Set(jobs.find(({ payload }) => payload.productId === reserve).payload.questionIds);
  const reserveLeft = outcome.followUp.remaining.products.find(({ productId }) => productId === reserve);
  assert.ok(reserveLeft.gaps.some(({ section, questionId, kind }) => section < 9
    && kind === "unchecked" && reserveQuestions.has(questionId)));
  assert.equal(outcome.completedAt, undefined);
});

test("without a first card, the fast deadline gates background work", async (t) => {
  const { deps, preview } = await world(t);
  const run = await preview({ publish: false });
  assert.equal((await run.run()).state, "fast_stage");
  assert.deepEqual(await researchRows(deps), []);
  const later = () => new Date(+datedNow() + limits.fastStageMs);
  assert.equal((await run.run({ now: later })).state, "waiting");
  assert.equal(run.calls.filter(({ stage }) => stage === "pair").length, 1);
  assert.ok((await researchRows(deps)).length > 0);
});

test("an already admitted product joins an existing follow-up under its original deadline", async (t) => {
  const { deps, preview, reserve } = await world(t);
  const run = await preview({ publish: false, receivedAt: new Date(+datedNow() - limits.fastStageMs) });
  await run.inside((db) => db.query("DELETE FROM ws.competitor WHERE selection = 'reserve'"));
  assert.equal((await run.run({ awaitingSelection: true })).state, "waiting");
  const readPlan = () => run.inside(async (db) => (await db.query("SELECT outcome->'followUp' AS plan FROM ws.preview_run")).rows[0].plan);
  const first = await readPlan();
  assert.ok(first.research.length > 0);
  assert.ok(first.research.every(({ productId }) => productId !== reserve));
  const next = () => run.run({
    now: () => new Date(+datedNow() + 10_000), admittedProducts: [reserve], awaitingSelection: true,
  });
  assert.equal((await next()).state, "waiting");
  const extended = await readPlan();
  assert.equal(extended.key, first.key);
  assert.equal(extended.deadline, first.deadline);
  assert.deepEqual(extended.research.slice(0, first.research.length), first.research);
  const [added] = extended.research.slice(first.research.length);
  assert.equal(extended.research.length, first.research.length + 1);
  assert.equal(added.productId, reserve);
  assert.equal(added.budget.deadline, first.deadline);
  assert.ok(added.questionIds.length);
  assert.equal((await researchRows(deps)).filter(({ payload }) => payload.productId === reserve).length, 1);
  await next();
  assert.deepEqual(await readPlan(), extended);
});

test("a finished collector with unchecked questions leaves an incomplete attempt without a retry", async (t) => {
  const { deps, preview } = await world(t);
  const visit = await preview();
  assert.equal((await visit.run()).state, "waiting");
  const jobs = await researchRows(deps);
  assert.ok(jobs.length > 0);
  for (const job of jobs) {
    const claim = await claimJob(deps.ops, { now: datedNow(), jobId: job.id });
    assert.ok(await finishJob(deps.ops, claim, {
      status: "done", result: { remainingBudget: job.payload.budget }, now: datedNow(),
    }));
  }
  assert.deepEqual(await visit.run(), { state: "finished", reason: "incomplete" });
  assert.deepEqual(await visit.run(), { state: "finished", reason: "incomplete" });
  const { rows: [{ outcome }] } = await visit.inside((client) => client.query("SELECT outcome FROM ws.preview_run"));
  assert.equal(outcome.completedAt, undefined);
  assert.ok(outcome.followUp.remaining.products.some(({ unchecked }) => unchecked > 0));
  assert.deepEqual((await researchRows(deps)).map(({ id }) => id), jobs.map(({ id }) => id));
});

test("a follow-up waiting on the root cannot write or call after expiry", async (t) => {
  const { deps, preview } = await world(t);
  const run = await preview();
  const locked = Promise.withResolvers();
  const release = Promise.withResolvers();
  const holding = run.inside(async (client) => {
    await client.query("SELECT id FROM ws.workspace FOR UPDATE");
    locked.resolve();
    await release.promise;
    await client.query("UPDATE ws.workspace SET expires_at = clock_timestamp()");
  });
  await locked.promise;
  const attempt = run.run();
  release.resolve();
  await holding;
  assert.equal((await attempt).state, "inactive");
  assert.deepEqual(await researchRows(deps), []);
  assert.equal(run.calls.filter(({ stage }) => stage === "pair").length, 1);
  const { rows: [{ outcome }] } = await run.inside((client) => client.query("SELECT outcome FROM ws.preview_run"));
  assert.equal(outcome, null);
});

const alphaQuote = "Snitcher can create companies automatically in HubSpot.";
const bravoQuote = "Leadfeeder can automatically create companies in HubSpot through built-in automations.";

async function acceptFact(kb, productIds, { key, claimKey, quote, conflict = false, effectiveTo }) {
  const { profiles } = loadPairFixtures();
  const evidence = profiles.evidence[claimKey];
  const page = profiles.pages[evidence.page];
  evidence.quote = page.text = effectiveTo ? `${quote} Applies through ${effectiveTo}.` : quote;
  const claim = profiles.claims[claimKey];
  if (key === "alpha") page.readAt = "2026-12-23T18:00:00Z";
  delete claim.subject.plan;
  if (effectiveTo) claim.effectiveTo = effectiveTo;
  if (key === "bravo") claim.value.condition = "through built-in automations";
  if (conflict) {
    claim.value = { type: "availability", state: "excluded" };
    page.url = "https://snitcher.example.com/docs/hubspot-limits";
    // Use the same checked date and opposing source for the same period.
    const previous = Date.parse(page.readAt);
    page.readAt = new Date(previous + 180_000).toISOString();
  }
  claim.vendorWording = quote;
  const batch = buildBatch(profiles, { product: key, pages: [evidence.page], evidence: [claimKey], claims: [claimKey], events: [], gaps: [] },
    { batchId: `proof:${claimKey}:${conflict}` });
  const accepted = await acceptPairBatch(kb, { ...batch, productId: productIds[key] });
  assert.deepEqual(accepted.result.rejected, []);
  return accepted.result.changes;
}

function crmModel(base) {
  return async (args) => {
    const answer = await base(args);
    if (args.stage === "brief") {
      for (const row of answer.rows) {
        for (const fragment of row.parts) {
          if (fragment.text.startsWith(alphaQuote)) fragment.text = alphaQuote;
        }
      }
    }
    if (args.stage !== "pair" || args.input.firstCardOnly) return answer;
    const row = args.input.rows.find(({ key }) => key.startsWith("s6.row:integrations:hubspot:company:create-in"));
    if (!row?.seller.length) {
      const condition = args.input.conditions.find(({ side, predicate }) => side === "seller" && predicate === "integration.action");
      if (condition) answer.gaps.push({ topic: "integrations", feature: "", code: "missing_data",
        explanation: "Check which CRM action applies.", conditionKeys: [condition.key] });
      return answer;
    }
    const situation = args.input.situations.find(({ topic, key }) => topic === "integrations" && key.includes("create-in"));
    const a = part(alphaQuote, [row.seller[0].key]);
    const b = part(bravoQuote, [row.competitor[0].key]);
    answer.rows.push({ key: row.key, section: 6, side: "seller", parts: [a] }, { key: row.key, section: 6, side: "competitor", parts: [b] });
    answer.cards.push({
      situationKey: situation.key, topic: "integrations", feature: "", rowKeys: [row.key],
      title: '"Can you create companies in HubSpot?"',
      leadSays: ["Can it create companies?", "How does HubSpot work?", "Does it use an automation?", "Can it create records?", "What do I need to set up?"],
      say: [a], points: [{ parts: [a] }, { parts: [b] }], ask: [part("How would your team use company records?")],
    });
    return answer;
  };
}

test("late proof uses the fact dispatcher once, and a dispute hides the old argument even before rebuilding", async (t) => {
  const { deps, productIds, preview } = await world(t);
  await acceptFact(deps.kb, productIds, { key: "bravo", claimKey: "b.hubspot.create", quote: bravoQuote });
  const run = await preview();
  const call = crmModel(run.call);
  assert.equal((await run.run({ call })).state, "waiting");
  const read = () => readRelease(deps.ws, run.workspaceId, { now: datedNow() });
  const initial = (await read()).competitors[0];
  assert.deepEqual(initial.cards.map(({ topic }) => topic), ["summary"]);
  const [{ payload: question }] = (await researchRows(deps)).filter(({ payload }) => payload.mode === "question");
  const { rows: [intent] } = await run.inside((client) => client.query("SELECT question_id FROM ws.research_request"));
  assert.deepEqual(question.questionIds, [intent.question_id]);
  const [change] = await acceptFact(deps.kb, productIds, { key: "alpha", claimKey: "a.hubspot.create", quote: alphaQuote, effectiveTo: "2026-12-24" });
  const dispatch = await dispatchChange(deps, change, { now: datedNow() });
  assert.equal(dispatch.jobs.length, 1);
  assert.deepEqual(await dispatchChange(deps, change, { now: datedNow() }), { repeated: true, jobs: [] });
  const rebuilt = await processPairJob(deps, { preparePreviewCall: () => call, now: datedNow });
  assert.equal(rebuilt.state, "done", rebuilt.code);
  const latest = (await read()).competitors[0];
  assert.equal(latest.key, initial.key);
  assert.equal(latest.cards.find(({ topic }) => topic === "summary").id, initial.cards[0].id);
  assert.match(latest.cards.find(({ topic }) => topic === "integrations").say, /create companies automatically/);
  const afterExpiry = await readRelease(deps.ws, run.workspaceId, { now: new Date("2026-12-25T00:00:00Z") });
  assert.deepEqual(afterExpiry.competitors[0].cards.map(({ topic }) => topic), ["summary"]);

  const changes = await acceptFact(deps.kb, productIds, { key: "alpha", claimKey: "a.hubspot.create",
    quote: "Snitcher does not create companies automatically in HubSpot.", conflict: true, effectiveTo: "2026-12-24" });
  const dispute = changes.find(({ kind }) => kind === "conflict_opened");
  assert.ok(dispute);
  const unsafe = await dispatchChange(deps, dispute, { now: datedNow() });
  assert.equal(unsafe.jobs.length, 1);
  assert.deepEqual((await read()).competitors[0].cards.map(({ topic }) => topic), ["summary"]);
  assert.equal((await run.run({ call })).state, "waiting");
  const { rows } = await deps.ops.query("SELECT payload FROM ops.job WHERE kind = 'rebuild'");
  assert.equal(rows.filter(({ payload }) => payload.changeIds.includes(change.changeId)).length, 1);
});

test("a public answer committed before the private question link still reaches the pair", async (t) => {
  const { deps, productIds, preview } = await world(t);
  await acceptFact(deps.kb, productIds, { key: "bravo", claimKey: "b.hubspot.create", quote: bravoQuote });
  const run = await preview();
  const call = crmModel(run.call);
  const kb = deps.kb;
  let delivery;
  deps.kb = {
    connect: kb.connect.bind(kb),
    async query(sql, values) {
      if (!delivery && sql.includes("AS opened_at")) {
        const { rowCount } = await run.inside((client) => client.query("SELECT 1 FROM ws.research_request"));
        assert.equal(rowCount, 0);
        const [change] = await acceptFact(kb, productIds, { key: "alpha", claimKey: "a.hubspot.create", quote: alphaQuote });
        delivery = await dispatchChange({ ...deps, kb }, change, { now: datedNow() });
      }
      return kb.query(sql, values);
    },
  };
  assert.equal((await run.run({ call })).state, "waiting");
  assert.equal(delivery.jobs.length, 1);
  const { rows } = await deps.ops.query("SELECT id FROM ops.job WHERE kind = 'rebuild'");
  assert.deepEqual(rows.map(({ id }) => id), delivery.jobs);
  const rebuilt = await processPairJob(deps, { preparePreviewCall: () => call, now: datedNow });
  assert.equal(rebuilt.state, "done", rebuilt.code);
  const release = await readRelease(deps.ws, run.workspaceId, { now: datedNow() });
  assert.ok(release.competitors[0].cards.some(({ topic }) => topic === "integrations"), JSON.stringify({
    pair: release.competitors[0], calls: run.calls.filter(({ stage }) => stage === "pair").map(({ input }) => ({
      rows: input.rows.filter(({ key }) => key.includes("hubspot")), targets: input.rowsToWrite, situations: input.situations.map(({ key }) => key),
    })),
  }));
});

test("a confirmed reserve keeps its accepted public facts but has no comparison in either visit", async (t) => {
  const { deps, productIds, reserve, preview } = await world(t);
  const first = await preview();
  await first.run();
  const { profiles } = loadPairFixtures();
  const quote = profiles.evidence["c.iso"].quote;
  const [fact] = await acceptFact(deps.kb, productIds, { key: "charlie", claimKey: "c.iso", quote });
  assert.ok(fact);
  await dispatchChange(deps, fact, { now: datedNow() });
  const reserveCall = () => assert.fail("Reserve must not start a pair call");
  assert.equal((await processPairJob(deps, { preparePreviewCall: () => reserveCall, now: datedNow })).state, "done");
  const second = await preview();
  await second.run();
  const snapshot = await profileSnapshot(deps.kb, reserve, "2026-12-23");
  assert.ok(snapshot.sections[4].facts.some(({ predicate }) => predicate === "security.document"));
  for (const run of [first, second]) {
    const { rowCount } = await run.inside((client) => client.query(`
      SELECT 1 FROM ws.comparison cmp JOIN ws.competitor c ON (c.workspace_id,c.id) = (cmp.workspace_id,cmp.competitor_id)
      WHERE c.product_id = $1
    `, [reserve]));
    assert.equal(rowCount, 0);
  }
  assert.ok((await researchRows(deps)).every(({ payload }) => payload.questionIds?.length && !payload.sections));
});

test("known cumulative use leaves one bounded continuation and unknown use leaves none", async (t) => {
  const { deps, productIds, preview } = await world(t);
  const run = await preview();
  const { rows: questions } = await deps.kb.query(`
    SELECT id, predicate FROM kb.question WHERE product_id = $1 AND predicate IN ('product.buyer','product.market')
  `, [productIds.alpha]);
  const buyer = questions.find(({ predicate }) => predicate === "product.buyer").id;
  const market = questions.find(({ predicate }) => predicate === "product.market").id;
  const continuations = [
    { kind: "sellerQuestions", task: { productId: productIds.alpha, mode: "research", questionIds: [buyer] },
      outcome: "incomplete", used: { searches: 1, fetches: 2 } },
    { kind: "sellerQuestions", task: { productId: productIds.alpha, mode: "research", questionIds: [market] }, outcome: "unknown" },
  ];
  await run.run({ continuations });
  await run.run({ continuations });
  const jobs = (await researchRows(deps)).filter(({ payload }) => payload.productId === productIds.alpha);
  const carrying = jobs.filter(({ payload }) => payload.questionIds.includes(buyer));
  assert.equal(carrying.length, 1);
  assert.deepEqual(carrying[0].payload.questionIds, [buyer]);
  assert.equal(carrying[0].payload.budget.maxSearches, 0);
  assert.equal(carrying[0].payload.budget.maxFetches, 1);
  assert.ok(jobs.every(({ payload }) => !payload.questionIds.includes(market)));
});

test("a paused external call leaves the root and database transactions free", async (t) => {
  const { owner, preview } = await world(t);
  const run = await preview();
  const entered = Promise.withResolvers();
  const resume = Promise.withResolvers();
  let paused = false;
  const work = run.run({
    call: async (args) => {
      if (args.stage === "pair" && !paused) {
        paused = true;
        entered.resolve();
        await resume.promise;
      }
      return run.call(args);
    },
  });
  await Promise.race([work, entered.promise]);
  try {
    assert.ok(paused);
    const { rows } = await owner.query(`
      SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND state = 'idle in transaction'
    `);
    assert.deepEqual(rows, []);
    const { rowCount } = await run.inside((client) => client.query("SELECT 1 FROM ws.workspace FOR UPDATE NOWAIT"));
    assert.equal(rowCount, 1);
  } finally {
    resume.resolve();
    await work;
  }
});

test("loss of the claim while saving a follow-up plan rolls back private state", async (t) => {
  const { deps, preview } = await world(t);
  const run = await preview();
  let owned = true;
  const now = () => {
    owned = false;
    return datedNow();
  };
  assert.equal((await run.run({ now }, async () => owned)).state, "inactive");
  const { rows: [{ outcome }] } = await run.inside((client) => client.query("SELECT outcome FROM ws.preview_run"));
  assert.equal(outcome, null);
  assert.deepEqual(await researchRows(deps), []);
});

test("loss of the claim after reserving a stage prevents dispatch", async (t) => {
  const { deps, preview } = await world(t);
  const run = await preview();
  let owned = true;
  const ops = deps.ops;
  deps.ops = {
    connect: ops.connect.bind(ops),
    async query(sql, values) {
      const result = await ops.query(sql, values);
      if (sql.includes("INSERT INTO ops.pair_attempt")) owned = false;
      return result;
    },
  };
  const call = () => assert.fail("A worker that lost its claim cannot send the call");
  assert.equal((await run.run({ call }, async () => owned)).state, "inactive");
  assert.deepEqual(await researchRows(deps), []);
  assert.equal((await ops.query("SELECT 1 FROM ops.pair_attempt WHERE workspace_id = $1", [run.workspaceId])).rowCount, 0);
});

test("section research uses only the proven remainder and never reopens an unknown scope", async (t) => {
  const { deps, preview, productIds } = await world(t);
  const run = await preview();
  const config = { live: true, model: "collector-test", maxTokens: 1024, tariff: {
    effectiveOn: "2026-01-01", inputUsdPerMillion: 3, outputUsdPerMillion: 15, cacheReadUsdPerMillion: 0.3,
    cacheWriteUsdPerMillion: 3.75, searchUsdPerThousand: 10,
  } };
  const budget = { maxSearches: 5, maxFetches: 6, deadline: new Date(+datedNow() + 24_000).toISOString() };
  const known = await enqueueJob(deps.ops, {
    taskId: "known-fast", mode: "research", productId: productIds.alpha, sections: [1, 8], budget, priority: "interactive",
  }, { reason: "preview", now: datedNow() });
  const unknown = await enqueueJob(deps.ops, {
    taskId: "unknown-fast", mode: "research", productId: productIds.alpha, sections: [2], budget, priority: "interactive",
  }, { reason: "preview", now: datedNow() });
  await run.inside((client) => client.query("UPDATE ws.preview_run SET awaiting_job_ids = $1", [[known.id, unknown.id]]));
  assert.equal((await run.run()).state, "waiting");
  let calls = 0;
  const work = (jobId, create) => processNextJob({
    ...deps, config, jobId, now: datedNow, lookup: async () => [{ address: "93.184.216.34", family: 4 }],
    client: { messages: { create: async (request) => {
      calls++;
      return create(request);
    } } },
  });
  const response = () => ({
    stop_reason: "max_tokens", content: [],
    usage: { input_tokens: 100, output_tokens: 100, server_tool_use: { web_search_requests: 1, web_fetch_requests: 0 } },
  });
  assert.equal((await work(known.id, response)).state, "done");
  assert.equal((await work(unknown.id, () => { throw new Error("connection lost"); })).state, "usage_unknown");
  const { rows: [usage] } = await deps.ops.query("SELECT record FROM ops.usage WHERE job_id = $1", [known.id]);
  assert.equal(usage.record.searches, 1);
  assert.equal(usage.record.workspaceId, undefined);
  assert.equal(usage.record.productId, productIds.alpha);
  const continuations = [{
    kind: "alternatives", task: known.payload, outcome: "incomplete",
    used: { searches: usage.record.searches, fetches: usage.record.fetches },
  }];
  assert.equal((await run.run({ continuations })).state, "waiting");
  const { rows: questions } = await deps.kb.query("SELECT id,section FROM kb.question WHERE product_id = $1", [productIds.alpha]);
  const section = new Map(questions.map(({ id, section }) => [id, section]));
  const background = async () => (await researchRows(deps)).filter(({ payload }) =>
    payload.productId === productIds.alpha && payload.priority === "background");
  const jobs = await background();
  assert.ok(jobs.every(({ payload }) => payload.questionIds.every((id) => section.get(id) !== 2)));
  const carried = jobs.filter(({ payload }) => payload.questionIds.some((id) => [1, 8].includes(section.get(id))));
  assert.equal(carried.length, 1);
  assert.ok(carried[0].payload.questionIds.every((id) => [1, 8].includes(section.get(id))));
  assert.equal(carried[0].payload.budget.maxSearches, 4);
  assert.equal(carried[0].payload.budget.maxFetches, 6);
  assert.equal((await work(carried[0].id, response)).state, "done");
  assert.equal((await work(carried[0].id, () => assert.fail("terminal job called again"))).state, "idle");
  await run.run({ continuations });
  assert.deepEqual((await background()).map(({ id }) => id), jobs.map(({ id }) => id));
  assert.equal(calls, 3);
  const { rows: records } = await deps.ops.query("SELECT record FROM ops.usage WHERE job_id = $1", [carried[0].id]);
  assert.equal(records.length, 1);
  assert.equal(records[0].record.searches, 1);
  assert.equal(records[0].record.workspaceId, undefined);
});

test("a rejected pair response or unknown charge stops the expansion once", async (t) => {
  const { deps, preview, pair } = await world(t);
  for (const unknown of [false, true]) {
    const run = await preview();
    const jobId = unknown ? "unknown-expansion" : "rejected-expansion";
    await registerPairBuild(deps.ops, run.workspaceId, jobId, datedNow());
    let sent = 0;
    let owned = true;
    const call = pairCaller({
      workspaceId: run.workspaceId, jobId, now: datedNow, budget: createBudget(100), settings: paidSettings(),
      onUsage: ({ callId, record }) => saveUsage(deps.ops, callId, record),
      client: { messages: { create: async () => {
        sent++;
        owned = false;
        if (unknown) throw new Error("connection lost");
        return {
          stop_reason: "end_turn", content: [{ type: "tool_use", name: "unexpected" }],
          usage: { input_tokens: 100, output_tokens: 100 },
        };
      } } },
    });
    assert.equal((await run.run({ call }, async () => owned)).state, "inactive");
    assert.equal((await deps.ops.query("SELECT 1 FROM ops.usage WHERE job_id = $1", [jobId])).rowCount, unknown ? 0 : 1);
    for (let repeat = 0; repeat < 3; repeat++) assert.equal((await run.run({ call })).state, "waiting");
    assert.equal(sent, 1);
    assert.equal((await deps.ops.query("SELECT 1 FROM ops.usage WHERE job_id = $1", [jobId])).rowCount, unknown ? 0 : 1);
    assert.equal((await deps.ops.query("SELECT 1 FROM ops.pair_attempt WHERE workspace_id = $1", [run.workspaceId])).rowCount, unknown ? 1 : 0);
    const { rows: [{ outcome }] } = await run.inside((client) => client.query("SELECT outcome FROM ws.preview_run"));
    assert.equal(outcome.followUp.expansion[pair.key], "failed");
  }
});
