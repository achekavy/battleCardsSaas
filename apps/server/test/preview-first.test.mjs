import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { withWorkspace } from "../src/db/workspace.mjs";
import { seedCatalogTerms } from "../src/db/terms.mjs";
import { registerPairBuild } from "../src/ops/pair-attempts.mjs";
import { saveUsage } from "../src/ops/usage.mjs";
import { createBudget, pairCaller } from "../src/pair/messages.mjs";
import { runComparisons } from "../src/pair/run.mjs";
import { createPreview } from "../src/preview/access.mjs";
import { preparePreviewFirst } from "../src/preview/first.mjs";
import { readRelease } from "../src/release/read.mjs";
import { datedNow, messagesClient, modelDouble, paidSettings, pairInput } from "./helpers/pair-run.mjs";
import { startTestPostgres } from "./helpers/postgres.mjs";
import { deliverPreview, previewBatch } from "./helpers/preview.mjs";

const task = "Identify companies visiting the website";

async function world(t, { deferPairs = false } = {}) {
  const { pools } = await startTestPostgres(t);
  const deps = { ws: pools.ws_worker, kb: pools.kb_writer, ops: pools.ops_worker };
  const { ws, kb } = deps;
  await seedCatalogTerms(kb);
  const products = [];
  for (const [letter, job] of [["A", task], ["B", "Reveal companies visiting a site"], ["C", "Recognize businesses browsing a site"], ["D", "See which companies visit"]]) {
    const fixture = previewBatch(`identify-${letter}`);
    fixture.batch.identity.products[0].job = job;
    for (const page of fixture.batch.pages) page.text = page.text.replace("identify visiting companies", job);
    for (const evidence of fixture.batch.evidence) evidence.quote = evidence.quote.replace("identify visiting companies", job);
    const identified = await deliverPreview(kb, fixture);
    assert.deepEqual(identified.result.rejected, []);
    products.push(identified.registry.products[0].productId);
  }
  const [seller, ...rivals] = products;
  const pairs = rivals.map((productId, index) => ({ productId, key: ["lead-forensics", "leadfeeder", "rb2b"][index] }));
  const { workspaceId } = await createPreview(ws, { domain: "https://snitcher.example.com/", receivedAt: datedNow() });
  const inside = (work) => withWorkspace(ws, workspaceId, work);
  await inside((tx) => tx.query("UPDATE ws.preview_run SET product_id = $2 WHERE workspace_id = $1", [workspaceId, seller]));
  const ready = ({ key, productId }) => inside((tx) => tx.query(
    "INSERT INTO ws.competitor (workspace_id,id,key,kind,product_id) VALUES ($1,$2,$2,'product',$3)", [workspaceId, key, productId],
  ));
  if (!deferPairs) for (const pair of pairs) await ready(pair);
  const jobId = "preview-first-test-job";
  await registerPairBuild(deps.ops, workspaceId, jobId, datedNow());
  const client = messagesClient(modelDouble([]));
  const call = pairCaller({
    client, settings: paidSettings(), budget: createBudget(100), workspaceId, jobId, now: datedNow,
    onUsage: ({ callId, record }) => saveUsage(deps.ops, callId, record),
  });
  const opts = { operationKey: "first-wave", call, now: datedNow };
  const prepare = (overrides) => preparePreviewFirst(deps, workspaceId, { ...opts, ...overrides });
  const read = () => readRelease(ws, workspaceId, { now: datedNow() });
  const usage = async () => (await deps.ops.query("SELECT 1 FROM ops.usage WHERE job_id = $1", [jobId])).rowCount;
  return { deps, seller, pairs, ready, inside, prepare, client, call, read, usage, owner: pools.migration };
}

test("one shared brief and three independent releases keep all verified cards and the assumed job", { timeout: 10_000 }, async (t) => {
  const { prepare, pairs, ready, client, read, usage, inside } = await world(t, { deferPairs: true });
  const atPublish = Promise.withResolvers();
  let publishing = 0;
  const publish = async (work) => {
    if (++publishing === 3) atPublish.resolve();
    await atPublish.promise;
    return work();
  };
  const [first, joined] = await Promise.all([prepare({ publish }), prepare({ publish })]);
  assert.equal(first.briefVersionId, joined.briefVersionId);
  assert.deepEqual(client.requests.map(({ stage }) => stage), ["brief", "verify"]);
  for (const pair of pairs) await ready(pair);
  const releases = await Promise.all([
    first.publishPair(pairs[0]), joined.publishPair(pairs[1]), first.publishPair(pairs[2]),
  ]);
  assert.deepEqual(releases.map(({ release }) => release.n).sort(), [1, 2, 3]);
  assert.equal(publishing, 3);
  assert.ok(releases.every(({ release }) => release.brief.versionId === first.briefVersionId));
  const { competitors } = await read();
  assert.equal(competitors.length, 3);
  for (const pair of competitors) {
    assert.equal(pair.cards.length, 1);
    assert.ok(pair.cards[0].sources.length > 0);
    assert.ok(pair.cards[0].sources.every(({ checkedAt }) => checkedAt === "2026-03-26"));
    assert.match(pair.document, /Assumption: The lead's job is inferred from the seller's profile: Identify companies visiting the website/);
  }
  const pairRequests = client.requests.filter(({ stage }) => stage === "pair");
  assert.equal(pairRequests.length, 3);
  for (const { input } of pairRequests) {
    assert.equal(input.firstCardOnly, true);
    assert.deepEqual(input.lead, { task, assumed: true });
    assert.deepEqual(input.scenarios, [{ key: "lead", text: task }]);
  }
  const { rows } = await inside((tx) => tx.query("SELECT context FROM ws.comparison"));
  assert.equal(rows.length, 3);
  assert.ok(rows.every(({ context }) => context.assumed && context.leadTask === task && !context.volume && !context.plans));
  assert.equal(await usage(), 8);
});

test("a paused refusal cannot block another pair, and refusal and foreign text are never sent again", { timeout: 10_000 }, async (t) => {
  const { prepare, pairs, client, read, usage } = await world(t);
  const [bravo, charlie, delta] = pairs;
  const waiting = Promise.withResolvers();
  const refused = Promise.withResolvers();
  const create = client.messages.create;
  client.messages.create = async (request) => {
    const input = JSON.parse(request.messages[0].content);
    const answer = await create(request);
    if (input.stage !== "pair") return answer;
    if (input.competitor.name === "Lead Forensics") {
      waiting.resolve();
      await refused.promise;
      return { ...answer, stop_reason: "refusal" };
    }
    if (input.competitor.name === "RB2B") {
      const draft = JSON.parse(answer.content[0].text);
      draft.cards[0].say[0].text = "Lead Forensics is the answer.";
      return { ...answer, content: [{ type: "text", text: JSON.stringify(draft) }] };
    }
    return answer;
  };
  const first = await prepare();
  const blocked = first.publishPair(bravo);
  try {
    await waiting.promise;
    await assert.rejects(first.publishPair(bravo), { code: "usage_unknown" });
    assert.equal((await first.publishPair(charlie)).release.n, 1);
    assert.deepEqual((await read()).competitors.map(({ key }) => key), [charlie.key]);
  } finally {
    refused.resolve();
    assert.deepEqual((await blocked).unproven, [bravo.key]);
  }
  assert.deepEqual((await first.publishPair(delta)).unproven, [delta.key]);
  const resumed = await prepare({ operationKey: "later-wave" });
  await resumed.publishPair(bravo);
  await resumed.publishPair(delta);
  assert.equal(await usage(), 6);
  assert.deepEqual(client.requests.map(({ stage }) => stage), ["brief", "verify", "pair", "pair", "verify", "pair"]);
  assert.ok((await read()).competitors.every(({ key, cards }) => cards.length === Number(key === charlie.key)));
});

test("a saved draft and a saved verification resume from their actual stage", async (t) => {
  const { prepare, pairs: [pair], usage, client } = await world(t);
  const first = await prepare({ beforeCall({ phase, stageKey }) {
    if (phase === "verify" && client.requests.at(-1)?.stage === "pair") {
      throw Object.assign(new Error("interrupted"), { code: "interrupted", stageKey });
    }
  } });
  await assert.rejects(first.publishPair(pair), { code: "interrupted" });
  assert.equal(await usage(), 3);
  const verified = await prepare({ publish() { throw new Error("interrupted before release"); } });
  await assert.rejects(verified.publishPair(pair), /interrupted before release/);
  assert.equal(await usage(), 4);
  const resumed = await prepare();
  assert.equal((await resumed.publishPair(pair)).release.competitors[0].cards.length, 1);
  assert.equal(await usage(), 4);
});

for (const stage of ["pair", "verify", "publish"]) {
  test(`expiry during ${stage} prevents late private writes but keeps usage`, { timeout: 10_000 }, async (t) => {
    const { prepare, pairs: [pair], inside, read, usage, call, owner } = await world(t);
    const ready = Promise.withResolvers();
    const finish = Promise.withResolvers();
    const beforePublish = await prepare();
    const first = await prepare({
      async call(args) {
        const value = await call(args);
        if (args.stage === stage) {
          ready.resolve();
          await finish.promise;
        }
        return value;
      },
      async publish(work) {
        if (stage === "publish") {
          ready.resolve();
          await finish.promise;
        }
        return work();
      },
    });
    assert.equal(first.briefVersionId, beforePublish.briefVersionId);
    const pending = assert.rejects(first.publishPair(pair), { code: "workspace_unavailable" });
    await ready.promise;
    try {
      const idle = await owner.query("SELECT 1 FROM pg_stat_activity WHERE state = 'idle in transaction'");
      assert.equal(idle.rowCount, 0);
      await inside((tx) => tx.query("UPDATE ws.workspace SET expires_at = clock_timestamp() WHERE id = ws.current_workspace_id()"));
    } finally {
      finish.resolve();
    }
    await pending;
    await assert.rejects(read, { code: "release_unavailable" });
    const { rows } = await inside((tx) => tx.query("SELECT status FROM ws.material_version ORDER BY status"));
    const statuses = { pair: ["verified"], verify: ["draft", "draft", "verified"], publish: ["verified", "verified", "verified"] };
    assert.deepEqual(rows.map(({ status }) => status), statuses[stage]);
    assert.equal(await usage(), stage === "pair" ? 3 : 4);
  });
}

test("expiry is checked after waiting for the root lock, and companies keep explicit lead tasks", { timeout: 10_000 }, async (t) => {
  const { prepare, deps, pairs: [pair], seller, inside, owner, usage } = await world(t);
  const first = await prepare();
  let rejected;
  const { rows: [root] } = await inside((tx) => tx.query(`
    UPDATE ws.workspace SET expires_at = clock_timestamp() + interval '1 second'
    WHERE id = ws.current_workspace_id() RETURNING expires_at
  `));
  await inside(async (tx) => {
    await tx.query("SELECT 1 FROM ws.workspace WHERE id = ws.current_workspace_id() FOR UPDATE");
    rejected = assert.rejects(first.publishPair(pair), { code: "workspace_unavailable" });
    for (;;) {
      const { rowCount } = await owner.query("SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND usename = 'ws_worker'");
      if (rowCount) break;
      await delay(10);
    }
    await delay(Math.max(0, root.expires_at - Date.now()) + 30);
  });
  await rejected;
  assert.equal(await usage(), 2);

  const company = "W_COMPANY";
  await withWorkspace(deps.ws, company, async (tx) => {
    await tx.query("INSERT INTO ws.workspace (id,workspace_id,kind,name) VALUES ($1,$1,'company',$1)", [company]);
    await tx.query("INSERT INTO ws.sales_context (workspace_id,seller_product_id) VALUES ($1,$2)", [company, seller]);
  });
  const calls = [];
  const leadTask = "Explicit task from the company";
  await runComparisons(deps, company, [pairInput(pair.productId, { leadTask, assumed: true })], {
    operationKey: "explicit", call: modelDouble(calls), now: datedNow,
  });
  const { competitors: [rival] } = await readRelease(deps.ws, company, { now: datedNow() });
  assert.doesNotMatch(rival.document, /Assumption:/);
  assert.deepEqual(calls.find(({ stage }) => stage === "pair").input.scenarios, [{ key: "lead", text: leadTask }]);
});
