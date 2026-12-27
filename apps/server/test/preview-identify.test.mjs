import assert from "node:assert/strict";
import test from "node:test";
import { withWorkspace } from "../src/db/workspace.mjs";
import { acceptBatch } from "../src/intake/accept.mjs";
import { claimJob, finishJob, getJob } from "../src/ops/jobs.mjs";
import { enqueuePreviewJob } from "../src/ops/preview-jobs.mjs";
import { beginRun } from "../src/ops/runs.mjs";
import { processNextJob } from "../src/ops/worker.mjs";
import { createPreview, PreviewNotFound, withPreviewAccess } from "../src/preview/access.mjs";
import { advancePreview } from "../src/preview/advance.mjs";
import { ChoiceError, submitChoice } from "../src/preview/choice.mjs";
import { afterIdentify, identifyHandlers, PreviewInputError, previewTarget, resolveSeller } from "../src/preview/identify.mjs";
import { readPreviewRun, updatePreviewRun } from "../src/preview/store.mjs";
import { startTestPostgres } from "./helpers/postgres.mjs";

const now = new Date("2026-12-24T10:00:00Z");
const budget = (at) => ({ maxSearches: 1, maxFetches: 3, deadline: new Date(at.getTime() + 15_000).toISOString() });
const publicDns = async () => [{ address: "93.184.216.34", family: 4 }];
let dnsCalls = 0;
const noDns = async () => { dnsCalls += 1; throw new Error("DNS must not be used"); };

async function seedRegistry(owner) {
  let n = 0;
  const bind = async (productId, host, path, { isMain = false, mainProduct = false } = {}) => {
    n += 1;
    await owner.query("INSERT INTO kb.source (id, url) VALUES ($1, $2)", [`s${n}`, `https://${host}${path}`]);
    await owner.query(`INSERT INTO kb.evidence (id, source_id, locator, quote, quote_hash, author_type, material_type, origin_key)
      VALUES ($1, $2, 'p1', 'Official page', 'h', 'vendor', 'about', $3)`, [`e${n}`, `s${n}`, host]);
    await owner.query(`INSERT INTO kb.product_domain (host, path_prefix, product_id, is_main, url, evidence_id, valid_from, is_main_product)
      VALUES ($1, $2, $3, $4, $5, $6, '2026-01-01T00:00:00Z', $7)`, [host, path, productId, isMain, `https://${host}${path}`, `e${n}`, mainProduct]);
  };
  await owner.query(`
    INSERT INTO kb.vendor (id, name, main_domain) VALUES ('v-relay', 'Relay Inc', 'relay.example.org'), ('v-main', 'Main Co', 'main.example.org');
    INSERT INTO kb.product (id, vendor_id, name) VALUES
      ('p-platform', 'v-relay', 'Relay Platform'), ('p-api', 'v-relay', 'Relay API'),
      ('p-core', 'v-main', 'Main Core'), ('p-addon', 'v-main', 'Main Addon');
  `);
  await bind("p-platform", "relay.example.org", "/", { isMain: true });
  await bind("p-api", "relay.example.org", "/api", { isMain: true });
  await bind("p-api", "relay-dev.example.org", "/", { isMain: false });
  await bind("p-core", "main.example.org", "/", { isMain: true, mainProduct: true });
  await bind("p-addon", "main.example.org", "/addon", { isMain: true });
}

test("address syntax is checked before a preview exists", () => {
  assert.equal(previewTarget("Bücher.Example.org"), "https://xn--bcher-kva.example.org/");
  assert.equal(previewTarget("https://www.Relay.example.org/Pricing?utm_source=ad"), "https://www.relay.example.org/Pricing");
  for (const bad of ["http://10.0.0.1/", "localhost", "https://user:pw@relay.example.org/", "relay.example.org:8443", "relay .example.org", "ftp://relay.example.org/", ""]) {
    assert.throws(() => previewTarget(bad), (error) => error instanceof PreviewInputError && error.code === "invalid_domain", bad);
  }
});

test("the seller is resolved from the registry first and researched only when unknown", async (t) => {
  const { pools } = await startTestPostgres(t, { maxConnections: 4 });
  const { migration: owner, kb_writer: kb, ops_worker: ops, ws_worker: ws } = pools;
  await seedRegistry(owner);
  const resolve = (url, options = {}) => resolveSeller({ kb, ops }, { url, taskId: options.taskId ?? `t-${Math.random()}`, budget: budget(now) }, {
    dailyCeiling: options.ceiling ?? 5, now, lookup: options.lookup ?? publicDns,
  });
  const jobs = async () => (await owner.query("SELECT count(*)::int AS n FROM ops.job")).rows[0].n;

  await t.test("an exact path, a main product and equal products on one host", async () => {
    // Known addresses work without DNS: a site that is down still resolves.
    assert.deepEqual(await resolve("https://relay.example.org/api/v2", { lookup: noDns }), { state: "found", productId: "p-api" });
    assert.deepEqual(await resolve("https://main.example.org/", { lookup: noDns }), { state: "found", productId: "p-core" });
    assert.deepEqual(await resolve("https://relay.example.org/", { lookup: noDns }), {
      state: "needs_choice",
      choices: [{ name: "Relay API", url: "https://relay.example.org/api" }, { name: "Relay Platform", url: "https://relay.example.org/" }],
    });
    assert.equal(await jobs(), 0);
    assert.equal(dnsCalls, 0, "known addresses never touch DNS");
  });

  await t.test("an unknown site that cannot be resolved or resolves privately gets a reason and no job", async () => {
    assert.deepEqual(await resolve("https://down.example.org/", { lookup: async () => { throw new Error("ENOTFOUND"); } }), { state: "failed", reason: "site_unreachable" });
    assert.deepEqual(await resolve("https://inside.example.org/", { lookup: async () => [{ address: "10.0.0.7", family: 4 }] }), { state: "failed", reason: "unsafe_address" });
    assert.deepEqual(await resolve("https://mixed.example.org/", { lookup: async () => [{ address: "93.184.216.34", family: 4 }, { address: "fd00::1", family: 6 }] }), { state: "failed", reason: "unsafe_address" });
    assert.equal(await jobs(), 0);
  });

  await t.test("a new site starts one identify; a second preview joins it; the outcome follows the job", async () => {
    const first = await resolve("https://new.example.org/", { taskId: "id-1" });
    const second = await resolve("https://new.example.org/pricing", { taskId: "id-2" });
    assert.equal(first.state, "identifying");
    assert.equal(second.jobId, first.jobId);
    assert.deepEqual(await afterIdentify({ kb, ops }, { url: "https://new.example.org/", jobId: first.jobId }), { state: "identifying", jobId: first.jobId });

    const claim = await claimJob(ops, { now });
    await finishJob(ops, claim, { status: "done", result: { outcome: "not_a_product" }, now });
    assert.deepEqual(await afterIdentify({ kb, ops }, { url: "https://new.example.org/", jobId: first.jobId }), { state: "failed", reason: "product_not_identified" });
  });

  await t.test("over the daily ceiling a new site is deferred, a known one is not", async () => {
    assert.equal((await resolve("https://later.example.org/", { ceiling: 0 })).state, "deferred");
    assert.equal((await resolve("https://main.example.org/", { ceiling: 0, lookup: noDns })).state, "found");
  });

  await t.test("step handlers record the choice wait and the night wait", async () => {
    const handlers = identifyHandlers({ kb, ops, ws }, { dailyCeiling: 0, budget, lookup: publicDns });
    const base = { workspaceId: "V", step: 3, domain: "https://relay.example.org/", selectedUrl: null, awaitingJobIds: [], timings: {}, state: "identifying" };
    const choice = await handlers.identify.run({ run: base, now });
    assert.equal(choice.changes.state, "needs_choice");
    assert.deepEqual(choice.changes.timings.waits, [{ kind: "choice", from: now.toISOString() }]);
    assert.deepEqual(choice.actions, ["choice_wake"]);

    const access = await createPreview(ws, { domain: "https://night.example.org/", receivedAt: now.toISOString() });
    const run = await withWorkspace(ws, access.workspaceId, readPreviewRun);
    const stillOwned = async () => true;
    const deferred = await handlers.identify.run({ run, now, stillOwned });
    assert.deepEqual([deferred.changes.state, deferred.changes.reasons, deferred.actions], ["deferred", ["deferred_until_night"], ["night_start"]]);
    assert.equal(handlers.night_start.schedule({ deferredUntil: deferred.changes.deferredUntil }).runAfter, "2026-12-25T02:00:00.000Z");

    const nightInput = { run: { ...run, ...deferred.changes }, now: new Date("2026-12-25T02:00:00Z"), stillOwned };
    const night = await handlers.night_start.run(nightInput);
    assert.equal(night.changes.state, "identifying");
    assert.equal(night.changes.deferredUntil, null);
    assert.equal(night.changes.timings.waits[0].to, "2026-12-25T02:00:00.000Z");
    const { rows: [job] } = await owner.query("SELECT priority FROM ops.job WHERE id = $1", [night.changes.awaitingJobIds[0]]);
    assert.equal(job.priority, "background");
    assert.deepEqual(await handlers.night_start.run(nightInput), night);
    const { outcome: { identifyRequest } } = await withWorkspace(ws, access.workspaceId, readPreviewRun);
    assert.notEqual(identifyRequest.day, identifyRequest.night);
    assert.equal(identifyRequest.night, night.changes.awaitingJobIds[0]);
    assert.equal(await getJob(ops, identifyRequest.day), null);

    const found = await handlers.identify.run({ run: { ...base, domain: "https://main.example.org/" }, now });
    assert.deepEqual([found.changes.state, found.changes.productId, found.actions], ["searching", "p-core", ["search"]]);
  });

  await t.test("a choice: offered product or same-site page, first answer wins, other domains refused", async () => {
    const preview = async () => {
      const access = await createPreview(ws, { domain: "https://relay.example.org/", receivedAt: now.toISOString() });
      await withWorkspace(ws, access.workspaceId, (client) => updatePreviewRun(client, 0, {
        state: "needs_choice",
        choices: [{ name: "Relay API", url: "https://relay.example.org/api" }, { name: "Relay Platform", url: "https://relay.example.org/" }],
        timings: { waits: [{ kind: "choice", from: now.toISOString() }] },
      }));
      return access;
    };
    const choose = (access, url, at = new Date(now.getTime() + 30_000)) => withPreviewAccess(ws, access, {}, (client) => submitChoice(client, { url }, { now: at }));
    const rejects = (promise, code) => assert.rejects(promise, (error) => error instanceof ChoiceError && error.code === code);

    const a = await preview();
    assert.deepEqual(await choose(a, "https://relay.example.org/api"), { accepted: true, step: 2, repeated: false, actions: ["identify"] });
    const run = await withWorkspace(ws, a.workspaceId, (client) => readPreviewRun(client));
    assert.deepEqual([run.state, run.selectedUrl, run.actions, run.choices], ["identifying", "https://relay.example.org/api", ["identify"], []]);
    assert.deepEqual(run.timings.waits, [{ kind: "choice", from: now.toISOString(), to: new Date(now.getTime() + 30_000).toISOString() }]);
    assert.deepEqual(await choose(a, "https://relay.example.org/api"), { accepted: true, step: 2, repeated: true, actions: ["identify"] });
    await rejects(choose(a, "https://relay.example.org/"), "conflict");

    const b = await preview();
    const results = await Promise.allSettled([choose(b, "https://relay.example.org/api"), choose(b, "https://relay.example.org/")]);
    assert.deepEqual(results.map((result) => result.status).sort(), ["fulfilled", "rejected"]);
    assert.equal(results.find((result) => result.status === "rejected").reason.code, "conflict");

    const c = await preview();
    await rejects(choose(c, "https://evil.example.org/"), "choice_not_allowed");
    await rejects(choose(c, "https://relay.example.net/"), "choice_not_allowed");
    await rejects(choose(c, "http://10.0.0.1/"), "invalid_url");
    // An unknown page of the same site goes through the normal identify.
    assert.equal((await choose(c, "https://relay.example.org/pricing")).accepted, true);

    const d = await preview();
    await owner.query("UPDATE ws.workspace SET expires_at = now() + interval '1 second' WHERE id = $1", [d.workspaceId]);
    await owner.query("UPDATE ws.access_link SET created_at = now() - interval '720 hours', last_used_at = now() - interval '720 hours' + interval '1 second', expires_at = now() + interval '1 second' WHERE workspace_id = $1", [d.workspaceId]);
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    await assert.rejects(choose(d, "https://relay.example.org/api"), (error) => error instanceof PreviewNotFound);
  });
});

test("review: alias and namesake, repeated choice, first step, night polling, failed jobs", async (t) => {
  const { pools } = await startTestPostgres(t, { maxConnections: 4 });
  const { migration: owner, kb_writer: kb, ops_worker: ops, ws_worker: ws } = pools;
  await seedRegistry(owner);
  // A namesake: another vendor's product with the same name on another domain.
  await owner.query(`
    INSERT INTO kb.vendor (id, name, main_domain) VALUES ('v-other', 'Other Relay', 'relay.example.net');
    INSERT INTO kb.product (id, vendor_id, name) VALUES ('p-namesake', 'v-other', 'Relay API');
    INSERT INTO kb.source (id, url) VALUES ('s-n', 'https://relay.example.net/');
    INSERT INTO kb.evidence (id, source_id, locator, quote, quote_hash, author_type, material_type, origin_key)
      VALUES ('e-n', 's-n', 'p1', 'Official page', 'h', 'vendor', 'about', 'relay.example.net');
    INSERT INTO kb.product_domain (host, path_prefix, product_id, is_main, url, evidence_id, valid_from, is_main_product)
      VALUES ('relay.example.net', '/', 'p-namesake', true, 'https://relay.example.net/', 'e-n', '2026-01-01T00:00:00Z', false);
  `);
  const resolve = (url) => resolveSeller({ kb, ops }, { url, taskId: `t-${Math.random()}`, budget: budget(now) }, { dailyCeiling: 5, now, lookup: noDns });
  const relayChoices = [{ name: "Relay API", url: "https://relay.example.org/api" }, { name: "Relay Platform", url: "https://relay.example.org/" }];
  const preview = async () => {
    const access = await createPreview(ws, { domain: "https://relay.example.org/", receivedAt: now.toISOString() });
    await withWorkspace(ws, access.workspaceId, (client) => updatePreviewRun(client, 0, { state: "needs_choice", choices: relayChoices }));
    return access;
  };
  const choose = (access, url) => withPreviewAccess(ws, access, {}, (client) => submitChoice(client, { url }, { now }));

  await t.test("a confirmed alias resolves to the same product, a namesake stays another product", async () => {
    assert.deepEqual(await resolve("https://relay-dev.example.org/"), { state: "found", productId: "p-api" });
    assert.deepEqual(await resolve("https://relay.example.net/"), { state: "found", productId: "p-namesake" });
  });

  await t.test("a page of an offered product's confirmed alias is accepted, the namesake's site is not", async () => {
    const a = await preview();
    assert.equal((await choose(a, "https://relay-dev.example.org/docs")).accepted, true);
    const b = await preview();
    await assert.rejects(choose(b, "https://relay.example.net/"), (error) => error instanceof ChoiceError && error.code === "choice_not_allowed");
  });

  await t.test("a repeated choice hands back the current step's own actions, never a second identify", async () => {
    const a = await preview();
    const first = await choose(a, "https://relay.example.org/api");
    assert.deepEqual([first.step, first.actions], [2, ["identify"]]);
    // The identify step already ran: the run moved on to the search.
    await withWorkspace(ws, a.workspaceId, (client) => updatePreviewRun(client, 2, { state: "searching", productId: "p-api", actions: ["search"] }));
    assert.deepEqual(await choose(a, "https://relay.example.org/api"), { accepted: true, repeated: true, step: 3, actions: ["search"] });
  });

  await t.test("the first preview job (`start`) resolves the address like identify", async () => {
    const handlers = identifyHandlers({ kb, ops }, { dailyCeiling: 5, budget, lookup: publicDns });
    assert.ok(handlers.start, "no handler for the first action of a preview");
    const result = await handlers.start.run({ run: { workspaceId: "V", previewId: "33333333-3333-4333-8333-333333333333", step: 0, domain: "https://main.example.org/", selectedUrl: null, awaitingJobIds: [], timings: {}, state: "identifying" }, now });
    assert.deepEqual([result.changes.state, result.changes.productId], ["searching", "p-core"]);
  });

  await t.test("a night identify is followed in the background every five seconds", async () => {
    const handlers = identifyHandlers({ kb, ops, ws }, { dailyCeiling: 0, budget, lookup: publicDns });
    const night = new Date("2026-12-25T02:00:00Z");
    const { workspaceId } = await createPreview(ws, { domain: "https://late.example.org/", receivedAt: now.toISOString() });
    const base = await withWorkspace(ws, workspaceId, readPreviewRun);
    const started = await handlers.night_start.run({ run: { ...base, state: "deferred", deferredUntil: night.toISOString() }, now: night, stillOwned: async () => true });
    const following = { ...base, ...started.changes, step: 1 };
    assert.deepEqual(started.actions, ["identify"]);
    const schedule = handlers.identify.schedule(following, night);
    assert.deepEqual([schedule.priority, new Date(schedule.runAfter).getTime() - night.getTime()], ["background", 5_000]);
    // While the job runs, the following step keeps the background pace.
    const next = await handlers.identify.run({ run: following, now: night });
    assert.deepEqual([next.changes.state, handlers.identify.schedule({ ...following, ...next.changes }, night).priority], ["identifying", "background"]);
    // A day identify stays interactive, once a second.
    const day = handlers.identify.schedule({ ...following, stage: "identifying" }, now);
    assert.deepEqual([day.priority, new Date(day.runAfter).getTime() - now.getTime()], ["interactive", 1_000]);
  });

  await t.test("our own job failure is not reported as an unreachable site; a vanished job ends the wait", async () => {
    const started = await resolveSeller({ kb, ops }, { url: "https://flaky.example.org/", taskId: "flaky-1", budget: budget(now) }, { dailyCeiling: 5, now, lookup: publicDns });
    await owner.query("UPDATE ops.job SET status = 'failed', error = 'deadline_exceeded', finished_at = now() WHERE id = $1", [started.jobId]);
    const failed = await afterIdentify({ kb, ops }, { url: "https://flaky.example.org/", jobId: started.jobId });
    assert.equal(failed.state, "failed");
    assert.notEqual(failed.reason, "site_unreachable");
    assert.deepEqual(await afterIdentify({ kb, ops }, { url: "https://gone.example.org/", jobId: "no-such-job" }), { state: "failed", reason: "identify_failed" });
  });
});

test("identify reserves a private random request before enqueue and reuses it across a lost step", async (t) => {
  const { pools } = await startTestPostgres(t);
  const { kb_writer: kb, ops_worker: ops, ws_worker: ws } = pools;
  const domain = "https://opaque.example.org/";
  const handlers = identifyHandlers({ kb, ops, ws }, { dailyCeiling: 5, budget, lookup: publicDns });
  const start = async () => {
    const { workspaceId, previewId } = await createPreview(ws, { domain, receivedAt: now.toISOString() });
    const job = await enqueuePreviewJob(ops, {
      workspaceId, step: 0, action: "start", now, runAfter: now, deadline: new Date(+now + 60_000),
    });
    return { job, workspaceId, previewId, read: () => withWorkspace(ws, workspaceId, readPreviewRun) };
  };
  const first = await start();
  const second = await start();
  const claim = (entry, at = now) => claimJob(ops, { now: at, jobId: entry.job.id, kinds: ["preview"], leaseMs: 500 });
  const initial = await claim(first);
  const observed = {};
  // Observe the request when the enqueue begins, before the step can advance.
  const watchedOps = { connect: async () => {
    const before = await first.read();
    observed.reserved = before.outcome?.identifyRequest?.day;
    return ops.connect();
  } };
  const watched = identifyHandlers({ kb, ws, ops: watchedOps }, { dailyCeiling: 5, budget, lookup: publicDns });
  const interrupted = { ...handlers, start: { ...handlers.start, run: async (input) => {
    const decision = await watched.start.run(input);
    observed.id = decision.changes.awaitingJobIds[0];
    throw new Error("stopped after enqueue");
  } } };
  const advance = (capture, at, steps = handlers) => advancePreview({ ws, ops }, capture, { now: () => at, handlers: steps });
  await assert.rejects(advance(initial, now, interrupted), /stopped after enqueue/);
  const reserved = observed.reserved;
  assert.match(reserved, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(observed.id, reserved);
  assert.notEqual(reserved, first.previewId);
  assert.notEqual(reserved, first.workspaceId);
  assert.equal((await first.read()).step, 0);
  const joined = await advance(await claim(second), now);
  assert.equal(joined.outcome, "advanced");
  const joiningRun = await second.read();
  assert.deepEqual(joiningRun.awaitingJobIds, [reserved]);
  const { request_ids: requests, workspace_id: workspaceId, payload } = await getJob(ops, reserved);
  assert.deepEqual(requests, [reserved, joiningRun.outcome.identifyRequest.day]);
  assert.notEqual(requests[0], requests[1]);
  assert.equal(workspaceId, null);
  assert.deepEqual(payload, { taskId: reserved, mode: "identify", target: { url: domain }, budget: budget(now), priority: "interactive" });

  // The joined job has already finished by the time the first workspace retries.
  const capture = await claimJob(ops, { jobId: reserved, now });
  assert.ok(await finishJob(ops, capture, { status: "done", now }));
  const retryAt = new Date(+now + 40_000);
  const retryHandlers = identifyHandlers({ kb, ops, ws }, { dailyCeiling: 5, budget, lookup: noDns });
  const dnsBeforeRetry = dnsCalls;
  assert.equal((await advance(await claim(first, retryAt), retryAt, retryHandlers)).outcome, "advanced");
  assert.equal(dnsCalls, dnsBeforeRetry);
  const recovered = await first.read();
  assert.deepEqual([recovered.step, recovered.awaitingJobIds, recovered.actions], [1, [reserved], ["identify"]]);
  assert.deepEqual((await ops.query("SELECT id FROM ops.job WHERE kind = 'research'")).rows, [{ id: reserved }]);
});

test("identify classifies only unambiguous reads from the finished job's accepted run and exact target", async (t) => {
  const { pools } = await startTestPostgres(t);
  const { kb_writer: kb, ops_worker: ops } = pools;
  const startedAt = now.toISOString();
  const finishedAt = new Date(+now + 1_000).toISOString();
  const start = async (url, taskId) => resolveSeller({ kb, ops }, { url, taskId, budget: budget(now) }, {
    dailyCeiling: 30, lookup: publicDns, now,
  });
  const deliver = async (jobId, attempts, at = now) => {
    const claim = await claimJob(ops, { jobId, now: at, leaseMs: 100 });
    const run = await beginRun(ops, claim, { collector: "checklist@1", now: at });
    const batch = {
      taskId: run.task.taskId, batchId: run.batch_id, runId: run.id, collector: run.collector,
      pages: [], evidence: [], claims: [], events: [], gaps: [], mentions: [],
      attempts: attempts.map((attempt, index) => ({ key: `read-${index}`, scope: [], startedAt, finishedAt, ...attempt })),
    };
    const received = await acceptBatch(kb, batch, run, { lookup: publicDns });
    assert.deepEqual(received.result.rejected, []);
  };
  const assertReason = async (url, jobId, reason) => {
    assert.deepEqual(await afterIdentify({ kb, ops }, { url, jobId }), { state: "failed", reason });
  };
  const resume = async (jobId, at = new Date(+now + 2_000)) => {
    assert.equal((await processNextJob({ kb, ops, jobId, now: () => at })).state, "recovered");
  };
  const cases = [
    ["blocked", [{ outcome: "blocked" }], "site_blocked"],
    ["offline", [{ outcome: "unreachable" }], "site_unreachable"],
    ["conflicting", [{ outcome: "blocked" }, { outcome: "unreachable" }], "product_not_identified"],
    ["partial", [{ outcome: "blocked" }, { outcome: "partial" }], "product_not_identified"],
    ["policy", [{ outcome: "blocked", error: "url_not_allowed" }], "product_not_identified"],
    ["provider", [{ outcome: "unreachable", error: "unavailable" }], "product_not_identified"],
    ["ambiguous-fetch", [{ outcome: "unreachable", error: "url_not_accessible" }], "product_not_identified"],
  ];
  for (const [label, attempts, reason] of cases) {
    const url = `https://${label}.example.org/Product`;
    const { jobId } = await start(url, label);
    const otherPath = url.replace("/Product", "/Another");
    assert.equal((await start(otherPath, `joined-${label}`)).jobId, jobId);
    await deliver(jobId, attempts.map((attempt) => ({ url, ...attempt })));
    assert.deepEqual(await afterIdentify({ kb, ops }, { url, jobId }), { state: "identifying", jobId });
    await resume(jobId);
    await assertReason(url, jobId, reason);
    await assertReason(otherPath, jobId, "product_not_identified");
  }

  const url = "https://older-run.example.org/Product";
  const { jobId } = await start(url, "older-run");
  await deliver(jobId, [{ url, outcome: "blocked" }]);
  await deliver(jobId, [{ url: `${url}/different`, outcome: "blocked" }], new Date(+now + 500));
  await resume(jobId);
  await assertReason(url, jobId, "product_not_identified");
});
