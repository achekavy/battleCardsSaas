import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import test from "node:test";
import { runPairCommand } from "../src/cli/pair.mjs";
import { runPreviewCommand } from "../src/cli/preview.mjs";
import { withWorkspace } from "../src/db/workspace.mjs";
import { dispatchPending } from "../src/ops/dispatch.mjs";
import { claimJob, enqueueJob, finishJob, getJob } from "../src/ops/jobs.mjs";
import { enqueuePreviewJob } from "../src/ops/preview-jobs.mjs";
import { previewTick } from "../src/ops/preview-tick.mjs";
import { previewModelBudget, processPreviewJob, previewFastWork, reconcilePreviewCalls } from "../src/ops/preview-worker.mjs";
import { saveUsage } from "../src/ops/usage.mjs";
import { processNextJob } from "../src/ops/worker.mjs";
import { callModelStage, PairCallError } from "../src/pair/messages.mjs";
import { prepareComparison } from "../src/pair/request.mjs";
import { createPreview, decodeAccessToken, workspaceIdForSecret } from "../src/preview/access.mjs";
import { advancePreviewFollowUp } from "../src/preview/follow-up.mjs";
import { previewCoverage, readPreviewStatus } from "../src/preview/status.mjs";
import { preparePreviewFirst } from "../src/preview/first.mjs";
import { readProfileSnapshot } from "../src/profile/snapshot.mjs";

import { readPreviewRun, updatePreviewRun } from "../src/preview/store.mjs";
import { datedNow, messagesClient, modelDouble, paidSettings, pairInput, smallPairWorld } from "./helpers/pair-run.mjs";
import { startTestPostgres } from "./helpers/postgres.mjs";

const run = promisify(execFile);
const limits = JSON.parse(readFileSync(new URL("./fixtures/preview/limits.json", import.meta.url)));
const day = 86_400_000;
const origin = "http://localhost";
const workspaceIdOf = ({ accessToken }) => workspaceIdForSecret(decodeAccessToken(accessToken));
const state = (deps, id) => withWorkspace(deps.ws, id, readPreviewRun);

function testDeps(pools) {
  return { ops: pools.ops_worker, ws: pools.ws_worker, kb: pools.kb_writer, impact: pools.impact_reader };
}

function testEnv(deps) {
  return {
    PGHOST: deps.ops.options.host, PGPORT: String(deps.ops.options.port), PGDATABASE: "postgres",
    PREVIEW_POOL_SIZE: "6", PREVIEW_ORIGIN: origin,
    PREVIEW_ADDRESS_KEY: "12".repeat(32), PREVIEW_ADDRESS_LIMIT: "2",
    PREVIEW_DAILY_CEILING: "3", PREVIEW_BUDGET_USD: "10", PREVIEW_WORK_LIMITS: JSON.stringify(limits),
  };
}

async function freePort() {
  const socket = createServer();
  socket.listen(0, "127.0.0.1");
  await once(socket, "listening");
  const port = socket.address().port;
  await new Promise((resolve) => socket.close(resolve));
  return port;
}

async function until(read, predicate) {
  for (let attempt = 0; attempt < 150; attempt += 1) {
    const current = await read();
    if (predicate(current)) return current;
    await delay(40);
  }
  assert.fail("The worker did not reach the expected state");
}

const model = () => ({ client: messagesClient(modelDouble([])), settings: paidSettings() });
const confirmation = (token) => ({
  ok: true, fingerprint: createHash("sha256").update(token).digest("hex"), expiresAt: new Date(Date.now() + 60_000).toISOString(),
});

test("preview commands run through the local HTTP and queue with injected transports", { timeout: 24_000 }, async (t) => {
  const { pools } = await startTestPostgres(t);
  const deps = testDeps(pools);
  const env = { ...testEnv(deps), PREVIEW_PORT: String(await freePort()) };
  const calls = [];
  const logs = [];
  const settings = paidSettings();
  const collector = {
    settings: { ...settings, live: true },
    client: { messages: { create: async (input) => {
      calls.push(input);
      return { model: settings.model, stop_reason: "refusal", usage: { input_tokens: 9, output_tokens: 2 }, content: [] };
    } } },
  };
  const adapters = {
    model: model(), collector, lookup: async () => [{ address: "93.184.216.34", family: 4 }],
    async verifyAntiBot(token) {
      calls.push(token);
      if (token === "timeout") throw new Error("PRIVATE-SECRET: provider failure");
      return token === "reject" ? { ok: false, reason: "invalid" } : confirmation(token);
    },
  };

  await assert.rejects(runPreviewCommand(["serve"], { env }), /transport is disabled/);
  await assert.rejects(runPreviewCommand(["work"], { env }), /transport is disabled/);
  await assert.rejects(runPreviewCommand(["serve"], { env: { ...env, PREVIEW_ADDRESS_KEY: "" }, adapters }));
  await assert.rejects(runPreviewCommand(["serve"], { env: { ...env, PREVIEW_ORIGIN: "https://example.com" }, adapters }), /proxy/);
  await assert.rejects(runPreviewCommand(["work"], { env: { ...env, PREVIEW_WORK_LIMITS: "{}" }, adapters }));
  await assert.rejects(runPreviewCommand(["tick"], { env: {} }), /PGHOST/);

  const stop = new AbortController();
  function launch(command) {
    const ready = Promise.withResolvers();
    const done = runPreviewCommand([command], { env, adapters, signal: stop.signal, ready: ready.resolve, log: (line) => logs.push(line) });
    done.catch(ready.reject);
    return { done, ready: ready.promise };
  }
  const server = launch("serve");
  const worker = launch("work");
  t.after(async () => { stop.abort(); await Promise.all([server.done, worker.done]); });
  const [{ address, port }] = await Promise.all([server.ready, worker.ready]);
  const request = (path, options) => fetch(`http://${address}:${port}/api/previews${path}`, options);
  const post = (path, value, headers) => request(path, {
    method: "POST", body: JSON.stringify(value), headers: { "Content-Type": "application/json", Origin: origin, ...headers },
  });

  const invalidOrigin = await post("", { domain: "new.example.org", antiBotToken: "reject" }, { Origin: "https://another.example.org" });
  assert.equal(invalidOrigin.status, 403);
  assert.equal((await post("", { domain: "http://127.0.0.1/", antiBotToken: "reject" })).status, 400);
  assert.equal((await post("", { domain: "new.example.org" })).status, 400);
  assert.equal((await post("", { domain: "new.example.org", antiBotToken: "reject" }, { "Content-Type": "text/plain" })).status, 400);
  assert.equal((await post("", { domain: "a".repeat(20_000), antiBotToken: "reject" })).status, 400);
  assert.deepEqual(calls, []);
  assert.equal((await post("", { domain: "new.example.org", antiBotToken: "reject" })).status, 403);
  const failedCheck = await post("", { domain: "new.example.org", antiBotToken: "timeout" });
  assert.equal(failedCheck.status, 503);
  assert.doesNotMatch(await failedCheck.text(), /PRIVATE-SECRET/);
  assert.deepEqual(logs, ["preview_http_unavailable"]);

  const method = await request("", { method: "PUT" });
  assert.equal(method.status, 405);
  assert.equal(method.headers.get("allow"), "POST");

  // Seed two confirmed products on the same host so choice happens in the
  // normal identify handler. The exact selected path remains the target.
  const owner = pools.migration;
  await owner.query(`
    INSERT INTO kb.vendor (id,name,main_domain) VALUES ('v-http','Visitor Tools','visitor.example.org');
    INSERT INTO kb.product (id,vendor_id,name) VALUES ('p-one','v-http','Platform'), ('p-two','v-http','API');
    INSERT INTO kb.source (id,url) VALUES ('http-one','https://visitor.example.org/platform'), ('http-two','https://visitor.example.org/api');
    INSERT INTO kb.evidence (id,source_id,locator,quote,quote_hash,author_type,material_type,origin_key) VALUES
      ('http-e1','http-one','p1','Platform','h','vendor','about','one'),
      ('http-e2','http-two','p1','API','h','vendor','about','two');
    INSERT INTO kb.product_domain (host,path_prefix,product_id,is_main,url,evidence_id,valid_from) VALUES
      ('visitor.example.org','/platform','p-one',true,'https://visitor.example.org/platform','http-e1','2026-01-01'),
      ('visitor.example.org','/api','p-two',true,'https://visitor.example.org/api','http-e2','2026-01-01');
  `);
  const created = await post("", { domain: "visitor.example.org", antiBotToken: "first-confirmation" });
  assert.equal(created.status, 202);
  const access = await created.json();
  assert.deepEqual(Object.keys(access).sort(), ["accessToken", "previewId"]);
  const path = `/${access.previewId}`;
  const auth = { Authorization: `Bearer ${access.accessToken}` };
  assert.equal((await request(path)).status, 404);
  assert.equal((await post(`/${randomUUID()}/choice`, {}, auth)).status, 404);
  assert.equal((await request(`${path}?accessToken=${access.accessToken}`)).status, 404);

  const workspaceId = workspaceIdOf(access);
  await until(() => state(deps, workspaceId), ({ state }) => state === "needs_choice");
  const get = (part) => request(`${path}${part}`, { headers: auth });
  const opened = await get("");
  assert.equal(opened.status, 200);
  for (const [key, value] of Object.entries({
    "cache-control": "no-store", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff",
  })) assert.equal(opened.headers.get(key), value);
  const offered = await opened.json();
  assert.equal(offered.choice.length, 2);
  const unchanged = () => owner.query(`
    SELECT l.last_used_at, l.expires_at, r.step, (SELECT count(*) FROM ops.job WHERE workspace_id = $1) AS jobs
    FROM ws.access_link l JOIN ws.preview_run r USING (workspace_id) WHERE workspace_id = $1
  `, [workspaceId]).then(({ rows }) => rows);
  const snapshot = await unchanged();
  assert.ok(snapshot[0].last_used_at > (await state(deps, workspaceId)).receivedAt);
  assert.deepEqual(await (await get("/status")).json(), offered);
  assert.deepEqual(await (await get("/status")).json(), offered);
  assert.deepEqual(await unchanged(), snapshot);

  const chosen = { url: "https://visitor.example.org/api" };
  assert.equal((await post(`${path}/choice`, chosen, auth)).status, 202);
  assert.equal((await post(`${path}/choice`, chosen, auth)).status, 202);
  assert.equal((await post(`${path}/choice`, { url: "https://visitor.example.org/platform" }, auth)).status, 409);
  const selected = await until(() => state(deps, workspaceId), ({ productId }) => productId === "p-two");
  assert.equal(selected.selectedUrl, chosen.url);
  assert.doesNotMatch(JSON.stringify(await (await get("/status")).json()), /workspaceId|first-confirmation|PRIVATE-SECRET/);

  const newSite = await post("", {
    domain: "https://unknown.example.org/?utm_source=PRIVATE-CAMPAIGN#PRIVATE-FRAGMENT",
    antiBotToken: "second-confirmation",
  });
  assert.equal(newSite.status, 202);
  const newAccess = await newSite.json();
  const newWorkspace = workspaceIdOf(newAccess);
  await until(() => state(deps, newWorkspace), ({ state }) => state === "failed");
  const { rows: [job] } = await deps.ops.query("SELECT * FROM ops.job WHERE payload->>'mode' = 'identify'");
  assert.equal(job.workspace_id, null);
  assert.equal(job.payload.target.url, "https://unknown.example.org/");
  assert.doesNotMatch(JSON.stringify(job), new RegExp(`${newWorkspace}|${newAccess.previewId}`));
  const privateFields = new RegExp(`PRIVATE-CAMPAIGN|PRIVATE-FRAGMENT|second-confirmation|${newAccess.accessToken}|${newWorkspace}|${newAccess.previewId}`);
  assert.doesNotMatch(JSON.stringify([job, logs, ...calls.filter((call) => typeof call === "object")]), privateFields);
  assert.equal((await request(`/${newAccess.previewId}/status`, { headers: auth })).status, 404);
  assert.equal((await post("", { domain: "unknown.example.org", antiBotToken: "third-confirmation" })).status, 429);

  const { stdout, stderr } = await run(process.execPath, ["src/cli/preview.mjs", "tick"], { env });
  assert.equal(stderr, "");
  assert.equal(typeof JSON.parse(stdout).overdue, "number");
  stop.abort();
  await Promise.all([server.done, worker.done]);
});

test("proven fast remainder uses the shared job receipt; night delays and retention survive state transitions", async (t) => {
  const { pools } = await startTestPostgres(t);
  const deps = testDeps(pools);
  const now = new Date();
  const start = new Date(+now - 6 * 3_600_000);
  const task = { taskId: randomUUID(), mode: "research", productId: "public-product",
    sections: [1], budget: { maxSearches: 3, maxFetches: 6, deadline: new Date(+now + 20_000).toISOString() }, priority: "interactive" };
  const publicJob = await enqueueJob(deps.ops, task, { reason: "preview", now: start });
  const joined = await enqueueJob(deps.ops, { ...task, taskId: randomUUID() }, { reason: "preview", now: start });
  assert.equal(joined.id, publicJob.id);
  const requests = { [joined.request_ids[1]]: { kind: "alternatives", task } };
  await deps.ops.query("UPDATE ops.job SET status = 'failed', error = 'usage_unknown', finished_at = $2 WHERE id = $1", [publicJob.id, now]);
  assert.deepEqual((await previewFastWork(deps.ops, requests)).continuations, []);
  await deps.ops.query(`
    UPDATE ops.job SET status = 'done', error = NULL, result = $2 WHERE id = $1
  `, [publicJob.id, { error: "deadline_exceeded", remainingBudget: { ...task.budget, maxSearches: 1, maxFetches: 2 } }]);
  assert.deepEqual((await previewFastWork(deps.ops, requests)).continuations.map(({ used }) => used), [{ searches: 2, fetches: 4 }]);
  const narrowRequests = { [joined.request_ids[1]]: { jobId: publicJob.id, kind: "alternatives",
    task: { ...task, budget: { ...task.budget, maxSearches: 2, maxFetches: 5 } } } };
  assert.deepEqual((await previewFastWork(deps.ops, narrowRequests)).continuations.map(({ used }) => used), [{ searches: 2, fetches: 4 }]);

  const access = await createPreview(deps.ws, { domain: "https://night.example.org/", receivedAt: start });
  const workspaceId = workspaceIdOf(access);
  const delayed = await withWorkspace(deps.ws, workspaceId, (client) => updatePreviewRun(client, 0, {
    state: "deferred", stage: "deferred", deferredUntil: start, actions: ["night_start"],
    timings: { waits: [{ kind: "deferred", from: start.toISOString() }] },
  }));
  const starter = await enqueuePreviewJob(deps.ops, { workspaceId, step: delayed.step, action: "night_start",
    runAfter: start, deadline: new Date(+now + day), now: start });
  await processPreviewJob(deps, { limits, dailyCeiling: 0, lookup: async () => [{ address: "93.184.216.34", family: 4 }] }, { jobId: starter.id });
  assert.equal((await getJob(deps.ops, starter.id)).status, "done");
  assert.match((await readPreviewStatus(deps.ws, access)).reasons.join(" "), /overnight.*longer/i);
  assert.equal((await previewTick(deps)).nightDelayed, 1);

  const older = new Date(+now - 91 * day);
  const newer = new Date(+now - 89 * day);
  for (const [step, time, status] of [[9, older, "done"], [10, newer, "done"], [11, older, "queued"], [12, older, "running"]]) {
    const job = await enqueuePreviewJob(deps.ops, { workspaceId, step, action: "choice_wake", runAfter: time,
      deadline: now, now: time });
    await deps.ops.query("UPDATE ops.job SET status = $2, finished_at = $3, lease_until = $4 WHERE id = $1",
      [job.id, status, status === "done" ? time : null, status === "running" ? new Date(+now + day) : null]);
  }
  await previewTick(deps);
  const { rows } = await deps.ops.query(`
    SELECT payload->>'step' AS step FROM ops.job WHERE workspace_id = $1 AND payload->>'action' = 'choice_wake' ORDER BY id
  `, [workspaceId]);
  assert.deepEqual(rows.map(({ step }) => step), ["10", "11", "12"]);
  assert.ok(await getJob(deps.ops, publicJob.id));
});

test("work commands take only their own rebuilds in either start order", async (t) => {
  for (const first of ["pair", "preview"]) await t.test(`${first} starts first`, async (t) => {
    const { pools } = await startTestPostgres(t);
    const { deps, create, productIds } = await smallPairWorld(pools);
    const env = testEnv(deps);
    const company = "routing-company";
    await create(company);
    const access = await createPreview(deps.ws, { domain: "https://snitcher.example.com/", receivedAt: new Date() });
    const preview = workspaceIdOf(access);
    const expired = workspaceIdOf(await createPreview(deps.ws, {
      domain: "https://snitcher.example.com/", receivedAt: new Date(),
    }));
    const removed = workspaceIdOf(await createPreview(deps.ws, {
      domain: "https://snitcher.example.com/", receivedAt: new Date(),
    }));
    for (const id of [company, preview, expired, removed]) {
      if (id !== company) await withWorkspace(deps.ws, id, (client) => client.query(
        "INSERT INTO ws.sales_context (workspace_id,seller_product_id) VALUES ($1,$2)", [id, productIds.alpha],
      ));
      await prepareComparison(deps.ws, id, pairInput(productIds.bravo));
    }
    await dispatchPending(deps, { now: new Date(Date.now() - 20_000) });
    const rebuilds = async () => (await deps.ops.query(
      "SELECT workspace_id, status, attempts, error FROM ops.job WHERE kind = 'rebuild' ORDER BY workspace_id",
    )).rows;
    assert.equal((await rebuilds()).length, 4);
    assert.ok((await rebuilds()).every(({ status }) => status === "queued"));
    await withWorkspace(deps.ws, expired, (client) => client.query("UPDATE ws.workspace SET expires_at = clock_timestamp()"));
    await withWorkspace(deps.ws, removed, (client) => client.query("DELETE FROM ws.workspace"));
    const pairClaims = [];
    const pairCalls = [];
    const previewModel = model();
    const startPair = () => runPairCommand(["work", "--live"], { ...deps, makeCall(id) {
      pairClaims.push(id);
      return modelDouble(pairCalls);
    } });
    const startPreview = async () => {
      const stop = new AbortController();
      const ready = Promise.withResolvers();
      const done = runPreviewCommand(["work"], {
        env, adapters: { model: previewModel, collector: { settings: {}, client: {} } },
        signal: stop.signal, ready: ready.resolve,
      });
      done.catch(ready.reject);
      try {
        await ready.promise;
        await until(rebuilds, (rows) => rows.filter(({ workspace_id }) => workspace_id !== company)
          .every(({ status }) => ["done", "failed"].includes(status)));
      } finally {
        stop.abort();
        await done;
      }
    };
    if (first === "pair") {
      await startPair();
      assert.ok((await rebuilds()).filter(({ workspace_id }) => workspace_id !== company)
        .every(({ attempts }) => attempts === 0));
      await startPreview();
    } else {
      await startPreview();
      assert.equal((await rebuilds()).find(({ workspace_id }) => workspace_id === company).attempts, 0);
      await startPair();
    }
    assert.deepEqual(pairClaims, [company]);
    assert.ok(pairCalls.length > 0);
    assert.ok(previewModel.client.requests.length > 0);
    const { rows: charges } = await deps.ops.query("SELECT DISTINCT record->>'workspaceId' AS id FROM ops.usage");
    assert.deepEqual(charges.map(({ id }) => id), [preview]);
    assert.ok((await rebuilds()).filter(({ workspace_id }) => [company, preview].includes(workspace_id))
      .every(({ status, attempts }) => status === "done" && attempts === 1));
    for (const id of [expired, removed]) {
      assert.deepEqual((await rebuilds()).find(({ workspace_id }) => workspace_id === id), {
        workspace_id: id, status: "failed", attempts: 1, error: "workspace_unavailable",
      });
    }
  });
});

test("a new process restores the common private budget and fences an unaccounted send", async (t) => {
  const { pools } = await startTestPostgres(t);
  const { deps, productIds } = await smallPairWorld(pools);
  const now = datedNow();
  const access = await createPreview(deps.ws, { domain: "https://snitcher.example.com/", receivedAt: now });
  const workspaceId = workspaceIdOf(access);
  const runState = await withWorkspace(deps.ws, workspaceId, (client) => updatePreviewRun(client, 0, {
    state: "searching", stage: "seller_known", productId: productIds.alpha, actions: ["search"],
  }));
  const job = await enqueuePreviewJob(deps.ops, { workspaceId, step: runState.step, action: "search", runAfter: now,
    deadline: new Date(+now + day), now });
  const adapter = model();
  const config = { model: adapter, limits, budgetUsd: 10 };
  assert.equal((await processPreviewJob(deps, config, { now: datedNow, jobId: job.id })).outcome, "advanced");
  assert.deepEqual(adapter.client.requests.map(({ stage }) => stage), ["brief", "verify"]);
  const { rows } = await deps.ops.query("SELECT record FROM ops.usage WHERE record->>'workspaceId' = $1", [workspaceId]);
  assert.equal(rows.length, 2);
  const spent = rows.reduce((total, { record }) => total + record.costUsd, 0);
  assert.ok(spent > 0);
  const marker = randomUUID();
  const reserveInNewProcess = async (limit) => {
    const script = `
      import { createPool } from "./src/db/pool.mjs";
      import { previewModelBudget } from "./src/ops/preview-worker.mjs";
      const [host, workspaceId, operationId, callId, limit] = process.argv.slice(1);
      const ops = createPool("ops_worker", { host, database: "postgres" });
      try {
        await previewModelBudget(ops, { workspaceId, operationId, limitUsd: Number(limit), fit: true }).reserve(0.001, callId);
        process.stdout.write("reserved");
      } catch (error) {
        process.stdout.write(String(error.code));
      } finally {
        await ops.end();
      }
    `;
    return (await run(process.execPath, ["--input-type=module", "-e", script,
      deps.ops.options.host, workspaceId, job.id, marker, String(limit)])).stdout;
  };
  assert.equal(await reserveInNewProcess(spent), "budget_exceeded");

  const priorCall = randomUUID();
  await deps.ops.query(`
    INSERT INTO ops.pair_attempt (workspace_id,id,operation_id,stage_key,phase,started_at,lane,reserved_usd)
    VALUES ($1,$2,$3,'unknown-stage','build',clock_timestamp(),'old-pair',1)
  `, [workspaceId, priorCall, job.id]);
  assert.equal(await reconcilePreviewCalls(deps, workspaceId), false);
  assert.equal(await reserveInNewProcess(10), "usage_unknown");

  // A recorded charge alone proves spending, but it does not prove the stage output.
  await saveUsage(deps.ops, priorCall, rows[0].record);
  assert.equal(await reserveInNewProcess(10), "usage_unknown");
  await pools.migration.query(`
    UPDATE ws.preview_run SET outcome = coalesce(outcome, '{}') ||
      '{"firstStageFailures":{"unknown-stage":{"build":"refusal"}}}'::jsonb WHERE workspace_id = $1
  `, [workspaceId]);
  assert.equal(await reconcilePreviewCalls(deps, workspaceId), true);
  assert.equal(await reserveInNewProcess(spent), "budget_exceeded");

  const unsent = randomUUID();
  let calls = 0;
  await assert.rejects(callModelStage({
    workspaceId, jobId: job.id, productId: productIds.alpha, purpose: "build", settings: paidSettings(),
    budget: previewModelBudget(deps.ops, { workspaceId, operationId: job.id, limitUsd: 10, fit: true }),
    createCallId: () => unsent,
    input: {}, system: () => "", schema: () => ({}), validate: () => {},
    client: { messages: { create: async () => { calls += 1; } } },
    beforeSend: async () => {
      const mark = await deps.ops.query("SELECT reserved_usd FROM ops.pair_attempt WHERE id = $1", [unsent]);
      assert.equal(mark.rowCount, 1);
      throw new PairCallError("preview_claim_lost");
    },
  }), { code: "preview_claim_lost" });
  assert.equal(calls, 0);
  assert.equal(await reconcilePreviewCalls(deps, workspaceId), true);
  assert.equal(await reserveInNewProcess(10), "reserved");
});

test("a proven remainder belongs to the actual public job across active and completed continuations", async (t) => {
  const { pools } = await startTestPostgres(t);
  const { deps, productIds } = await smallPairWorld(pools);
  const now = datedNow();
  const snapshot = await readProfileSnapshot(deps.kb, productIds.alpha, now.toISOString().slice(0, 10));
  const [covered, extra] = snapshot.sections.slice(0, 8).flatMap(({ gaps }) =>
    gaps.filter(({ kind }) => kind === "unchecked").map(({ questionId }) => questionId));
  assert.ok(covered && extra);
  const fastTask = () => ({ taskId: randomUUID(), mode: "research", productId: productIds.alpha,
    questionIds: [covered, extra], priority: "interactive",
    budget: { maxSearches: 3, maxFetches: 6, deadline: new Date(+now + 30_000).toISOString() } });
  const enqueue = (task) => enqueueJob(deps.ops, task, { reason: "preview", now });
  const firstRequest = fastTask();
  const joinedRequest = { ...fastTask(), priority: "background" };
  const independentRequest = fastTask();
  const source = await enqueue(firstRequest);
  assert.equal((await enqueue(joinedRequest)).id, source.id);

  let calls = 0;
  const collect = (jobId) => processNextJob({
    ...deps, config: { ...paidSettings(), live: true }, jobId, now: datedNow,
    client: { messages: { async create() {
      calls += 1;
      return { stop_reason: "max_tokens", content: [],
        usage: { input_tokens: 100, output_tokens: 100, server_tool_use: { web_search_requests: 1 } } };
    } } },
  });
  assert.equal((await collect(source.id)).state, "done");

  async function attach(request, jobId) {
    const access = await createPreview(deps.ws, {
      domain: "https://snitcher.example.com/", receivedAt: new Date(+now - limits.fastStageMs),
    });
    const workspaceId = workspaceIdOf(access);
    const { step } = await withWorkspace(deps.ws, workspaceId, (client) => updatePreviewRun(client, 0, { productId: productIds.alpha }));
    const observed = await previewFastWork(deps.ops, {
      [request.taskId]: { kind: "sellerQuestions", task: request, jobId },
    });
    assert.equal(observed.continuations.length, 1);
    const advance = () => advancePreviewFollowUp(deps, { workspaceId, step, stillOwned: () => true }, {
      limits, call: modelDouble([]), now: datedNow, ...observed,
    });
    await advance();
    const plan = (await state(deps, workspaceId)).outcome.followUp;
    const continuation = plan.research.find(({ budget }) => budget.maxSearches === 2);
    assert.ok(continuation);
    return { workspaceId, advance, job: await getJob(deps.ops, continuation.taskId) };
  }

  // The set still open when the first probe schedules the remainder can be
  // narrower than the set another probe later sees.
  const temporary = randomUUID();
  await pools.migration.query(`
    INSERT INTO kb.question_history (id, question_id, recorded_at, status, kind, text)
    SELECT $1, id, $2, 'not_applicable', 'not_applicable', text FROM kb.question WHERE id = $3
  `, [temporary, now, extra]);
  const first = await attach(firstRequest, source.id);
  assert.deepEqual(first.job.payload.questionIds, [covered]);
  await pools.migration.query("DELETE FROM kb.question_history WHERE id = $1", [temporary]);
  const active = await attach(joinedRequest, source.id);
  assert.equal(active.job.id, first.job.id);
  assert.equal((await collect(first.job.id)).state, "done");
  const late = await attach(joinedRequest, source.id);
  assert.equal(late.job.id, first.job.id);
  assert.equal(late.job.status, "done");
  assert.equal((await collect(late.job.id)).state, "idle");
  assert.equal(calls, 2);
  const { rows: queued } = await deps.ops.query("SELECT * FROM ops.job WHERE kind = 'research' AND status = 'queued'");
  for (const job of queued) {
    assert.ok(!job.payload.questionIds.includes(extra));
    const claim = await claimJob(deps.ops, { jobId: job.id, now });
    assert.ok(await finishJob(deps.ops, claim, { status: "done", now }));
  }
  assert.equal((await late.advance()).state, "finished");
  const { remaining } = (await state(deps, late.workspaceId)).outcome.followUp;
  assert.ok(remaining.products[0].gaps.some(({ questionId }) => questionId === extra));

  const otherSource = await enqueue(independentRequest);
  assert.notEqual(otherSource.id, source.id);
  assert.equal((await collect(otherSource.id)).state, "done");
  const other = await attach(independentRequest, otherSource.id);
  assert.notEqual(other.job.id, first.job.id);
  assert.deepEqual(other.job.payload.questionIds, [covered, extra].sort());
  assert.doesNotMatch(JSON.stringify(other.job), new RegExp(`${first.workspaceId}|${active.workspaceId}|${late.workspaceId}|${other.workspaceId}`));
  assert.equal((await collect(other.job.id)).state, "done");
  assert.equal(calls, 4);
});

test("cancellation during private budget reservation does not dispatch a call", async () => {
  const stop = new AbortController();
  const events = [];
  await assert.rejects(callModelStage({
    purpose: "build", workspaceId: randomUUID(), jobId: randomUUID(), productId: "public-product",
    settings: paidSettings(), input: {}, system: () => "", schema: () => ({}), validate: () => {},
    signal: stop.signal,
    budget: {
      async reserve(_amount, id) {
        events.push("reserved");
        stop.abort();
        return id;
      },
      cancel() { events.push("cancelled"); },
      unknown() { events.push("unknown"); },
    },
    client: { messages: { async create() {
      events.push("sent");
      throw new Error("Cancelled");
    } } },
  }), { code: "request_aborted" });
  assert.deepEqual(events, ["reserved", "cancelled"]);
});

test("a refused preview brief advances the worker without resending the refused stage", async (t) => {
  const { pools } = await startTestPostgres(t);
  const { deps, productIds } = await smallPairWorld(pools);
  const now = datedNow();
  const access = await createPreview(deps.ws, { domain: "https://snitcher.example.com/", receivedAt: now });
  const workspaceId = workspaceIdOf(access);
  const { step } = await withWorkspace(deps.ws, workspaceId, (client) => updatePreviewRun(client, 0, {
    state: "searching", stage: "seller_known", productId: productIds.alpha, actions: ["search"],
  }));
  const job = await enqueuePreviewJob(deps.ops, { workspaceId, step, action: "search", runAfter: now,
    deadline: new Date(+now + day), now });
  let calls = 0;
  const settings = paidSettings();
  const client = { messages: { async create() {
    calls += 1;
    return { model: settings.model, stop_reason: "refusal", usage: { input_tokens: 9, output_tokens: 2 }, content: [] };
  } } };
  const config = { model: { client, settings }, limits, budgetUsd: 10 };
  assert.equal((await processPreviewJob(deps, config, { now: datedNow, jobId: job.id })).outcome, "advanced");
  assert.equal((await processPreviewJob(deps, config, { now: () => new Date(+now + 1_001) })).outcome, "advanced");
  assert.equal(calls, 1);
});

test("the 120-second slice uses the selected, verified cards between releases", async (t) => {
  const { pools } = await startTestPostgres(t);
  const { deps, productIds } = await smallPairWorld(pools);
  const receivedAt = new Date(+datedNow() - 20_000);
  const access = await createPreview(deps.ws, { domain: "https://snitcher.example.com/", receivedAt });
  const workspaceId = workspaceIdOf(access);
  const pairs = ["bravo", "charlie", "delta"].map((key) => ({ key, productId: productIds[key] }));
  const at = (seconds) => new Date(+receivedAt + seconds * 1000).toISOString();
  await withWorkspace(deps.ws, workspaceId, async (client) => {
    await updatePreviewRun(client, 0, { state: "building", productId: productIds.alpha, timings: { selection: [
      { at: at(1), keys: ["bravo", "charlie"] },
      { at: at(102), keys: ["bravo", "charlie", "delta"] },
      { at: at(128), keys: ["bravo", "charlie"] },
    ] } });
    for (const { key, productId } of pairs) {
      await client.query(`
        INSERT INTO ws.competitor (workspace_id,id,key,kind,product_id,selection,reason)
        VALUES ($1,$2,$2,'product',$3,$4,'Selected by the public comparison')
      `, [workspaceId, key, productId, key === "delta" ? "reserve" : "main"]);
    }
  });
  const first = await preparePreviewFirst(deps, workspaceId, { operationKey: "initial", call: modelDouble([]), now: datedNow });
  for (const pair of pairs) await first.publishPair(pair);

  const late = await readPreviewStatus(deps.ws, access, { now: at(135) });
  assert.deepEqual(late.competitors.filter(({ cards }) => cards.length).map(({ key }) => key), ["bravo", "charlie"]);
  assert.equal(late.timings.threeCompetitorsMs, 102_000);
  const coverage = await withWorkspace(deps.ws, workspaceId, async (client) => previewCoverage(client, await readPreviewRun(client), at(135)));
  assert.deepEqual(coverage.at120, { release: 3, products: pairs.map(({ productId }) => productId).sort() });

  await withWorkspace(deps.ws, workspaceId, (client) => client.query(`
    UPDATE ws.preview_run SET timings = jsonb_set(timings, '{selection,1,at}', to_jsonb($1::text))
  `, [at(125)]));
  const shifted = await withWorkspace(deps.ws, workspaceId, async (client) => previewCoverage(client, await readPreviewRun(client), at(135)));
  assert.equal(shifted.threeCompetitors.ms, 125_000);
  assert.deepEqual(shifted.at120.products, [productIds.bravo, productIds.charlie].sort());

  await withWorkspace(deps.ws, workspaceId, (client) => client.query(`
    UPDATE ws.preview_run SET timings = timings - 'selection'
  `));
  const legacy = await withWorkspace(deps.ws, workspaceId, async (client) => previewCoverage(client, await readPreviewRun(client), at(135)));
  assert.equal(legacy.at120, undefined);
  assert.ok(legacy.firstCard);
});
