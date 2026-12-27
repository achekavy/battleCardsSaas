import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import test from "node:test";
import { withWorkspace } from "../src/db/workspace.mjs";
import { acceptBatch } from "../src/intake/accept.mjs";
import { claimJob, finishJob } from "../src/ops/jobs.mjs";
import { admissionConfig } from "../src/ops/preview-admission.mjs";
import { claimPreviewJob, enqueuePreviewJob } from "../src/ops/preview-jobs.mjs";
import { beginRun } from "../src/ops/runs.mjs";
import { newAccessSecret, withPreviewAccess } from "../src/preview/access.mjs";
import { advancePreview } from "../src/preview/advance.mjs";
import { createPreviewRequest } from "../src/preview/create.mjs";
import { identifyHandlers } from "../src/preview/identify.mjs";
import { readPreviewRun, updatePreviewRun } from "../src/preview/store.mjs";
import { buildBatch } from "./helpers/intake.mjs";
import { startTestPostgres } from "./helpers/postgres.mjs";

const t0 = Date.parse("2026-12-24T10:00:00Z");
const at = (ms) => new Date(t0 + ms);
const admission = admissionConfig({ addressKeys: [randomBytes(32)], dailyAddressLimit: 50 });
let counter = 0;
const confirmation = () => ({ ok: true, fingerprint: createHash("sha256").update(`token-${(counter += 1)}`).digest("hex"), expiresAt: at(300_000).toISOString() });

test("a preview is created with a resumable first job and advances step by step", async (t) => {
  const { pools } = await startTestPostgres(t, { maxConnections: 3 });
  const { migration: owner, ws_worker: ws, ops_worker: ops, kb_writer: kb, impact_reader: impact } = pools;
  const calls = [];
  const handlers = {
    start: { run: async ({ run }) => { calls.push(["start", run.step]); return { changes: { state: "searching", stage: "search" }, actions: ["search"] }; } },
    search: {
      run: async ({ run }) => { calls.push(["search", run.step]); return { changes: { stage: "wait" }, actions: [] }; },
      schedule: (_run, now) => ({ runAfter: new Date(now.getTime() + 5_000), priority: "background" }),
    },
  };
  const request = (secret, now = at(0)) => createPreviewRequest({ ws, ops }, {
    domain: "a.example.org", receivedAt: now.toISOString(), address: `198.51.100.${(counter % 200) + 1}`, confirmation: confirmation(),
  }, { admission, now, databaseNow: now, secret, creationWindowMs: 10_000 });
  const jobsOf = async (workspaceId) => (await owner.query(
    "SELECT id, kind, status, payload, run_after FROM ops.job WHERE workspace_id = $1 ORDER BY id", [workspaceId],
  )).rows;
  const stepOf = (workspaceId) => withWorkspace(ws, workspaceId, (client) => readPreviewRun(client));
  const claimStart = (secret, now) => claimJob(ops, { now, jobId: `preview:${secret.workspaceId}:0:start`, kinds: ["preview"] });

  await t.test("creation returns the link once and makes the first job available at once", async () => {
    const secret = newAccessSecret();
    const created = await request(secret);
    assert.deepEqual(created, { status: "admitted", previewId: secret.previewId, accessToken: secret.accessToken });
    const [job] = await jobsOf(secret.workspaceId);
    assert.deepEqual([job.kind, job.status, job.payload], ["preview", "queued", { step: 0, action: "start" }]);
    assert.equal(job.run_after.getTime(), t0);
    await withPreviewAccess(ws, created, {}, async () => {});
  });

  await t.test("a research worker never claims preview jobs", async () => {
    assert.equal(await claimJob(ops, { now: at(1_000) }), null);
  });

  await t.test("one step: handler outside transactions, versioned change, continuation before finishing", async () => {
    const claim = await claimPreviewJob(ops, { now: at(1_000) });
    assert.equal(claim.payload.action, "start");
    const result = await advancePreview({ ws, ops }, claim, { handlers, now: () => at(1_000) });
    assert.equal(result.outcome, "advanced");
    const run = await stepOf(claim.workspace_id);
    assert.deepEqual([run.step, run.state, run.stage, run.actions], [1, "searching", "search", ["search"]]);
    const jobs = await jobsOf(claim.workspace_id);
    assert.deepEqual(jobs.map((job) => [job.kind, job.payload.action, job.payload.step, job.status]).sort(), [
      ["preview", "search", 1, "queued"], ["preview", "start", 0, "done"], ["preview_cleanup", "cleanup", 0, "queued"],
    ]);
    // The schedule of the enqueued action decides: "search" is background work five seconds later.
    const search = jobs.find((job) => job.payload.action === "search");
    assert.equal(search.run_after.getTime(), t0 + 6_000);
    assert.equal(await claimPreviewJob(ops, { now: at(5_999) }), null);

    const next = await claimPreviewJob(ops, { now: at(6_000) });
    assert.equal((await advancePreview({ ws, ops }, next, { handlers, now: () => at(6_000) })).outcome, "advanced");
    assert.deepEqual(calls, [["start", 0], ["search", 1]]);
    assert.equal((await stepOf(claim.workspace_id)).step, 2);
  });

  await t.test("a stop after the process died before the rows were written ends without work", async () => {
    const secret = newAccessSecret();
    // The admission and its delayed job are committed, the preview rows never are.
    const brokenWs = { connect: async () => { throw new Error("database gone"); } };
    await assert.rejects(createPreviewRequest({ ws: brokenWs, ops }, {
      domain: "b.example.org", receivedAt: at(0).toISOString(), address: "198.51.100.250", confirmation: confirmation(),
    }, { admission, now: at(0), databaseNow: at(0), secret, creationWindowMs: 10_000 }), /database gone/);
    const [job] = await jobsOf(secret.workspaceId);
    assert.equal(job.run_after.getTime(), t0 + 10_000, "the first job stays delayed");
    const claim = await claimJob(ops, { now: at(10_000), jobId: job.id, kinds: ["preview"] });
    const before = calls.length;
    assert.equal((await advancePreview({ ws, ops }, claim, { handlers, now: () => at(10_000) })).outcome, "no_preview");
    assert.equal(calls.length, before);
    assert.equal((await jobsOf(secret.workspaceId))[0].status, "done");
  });

  await t.test("within the creation window a missing root is read again later", async () => {
    const secret = newAccessSecret();
    const job = await enqueuePreviewJob(ops, { workspaceId: secret.workspaceId, step: 0, action: "start", runAfter: at(0), deadline: at(86_400_000), now: at(0) });
    const claim = await claimJob(ops, { now: at(3_000), jobId: job.id, kinds: ["preview"] });
    assert.equal((await advancePreview({ ws, ops }, claim, { handlers, now: () => at(3_000) })).outcome, "waiting_root");
    const [row] = await jobsOf(secret.workspaceId);
    assert.deepEqual([row.status, row.run_after.getTime()], ["queued", t0 + 4_000]);
  });

  await t.test("rows written but the job never released: the delayed capture continues normally", async () => {
    const secret = newAccessSecret();
    const brokenRelease = {
      connect: () => ops.connect(),
      query: async () => { throw new Error("release unavailable"); },
    };
    await assert.rejects(createPreviewRequest({ ws, ops: brokenRelease }, {
      domain: "a.example.org", receivedAt: at(0).toISOString(), address: "198.51.100.251", confirmation: confirmation(),
    }, { admission, now: at(0), databaseNow: at(0), secret }), /release unavailable/);
    assert.equal((await stepOf(secret.workspaceId)).step, 0);
    assert.equal(await claimJob(ops, { now: at(9_999), kinds: ["preview"], jobId: `preview:${secret.workspaceId}:0:start` }), null);
    const claim = await claimJob(ops, { now: at(10_000), kinds: ["preview"], jobId: `preview:${secret.workspaceId}:0:start` });
    assert.equal((await advancePreview({ ws, ops }, claim, { handlers, now: () => at(10_000) })).outcome, "advanced");
  });

  await t.test("the creation window includes waiting for a workspace connection", async () => {
    const secret = newAccessSecret();
    const delayedWs = {
      connect: async () => {
        await new Promise((resolve) => setTimeout(resolve, 100));
        const claim = await claimStart(secret, at(80));
        assert.equal((await advancePreview({ ws, ops }, claim, {
          handlers, now: () => at(80), creationWindowMs: 80,
        })).outcome, "no_preview");
        return ws.connect();
      },
    };
    await assert.rejects(createPreviewRequest({ ws: delayedWs, ops }, {
      domain: "a.example.org", receivedAt: at(0).toISOString(), address: "198.51.100.252", confirmation: confirmation(),
    }, { admission, now: at(0), databaseNow: at(0), secret, creationWindowMs: 80 }), /creation window/i);
    assert.equal(await stepOf(secret.workspaceId), null);
  });

  await t.test("a step fixed before a crash is only completed: no second handler call, no duplicate job", async () => {
    const secret = newAccessSecret();
    await request(secret);
    const claim = await claimPreviewJob(ops, { now: at(1_000) });
    assert.equal(claim.workspace_id, secret.workspaceId);
    // The earlier claim fixed step 1 and died before enqueuing its continuation.
    await withWorkspace(ws, secret.workspaceId, (client) => updatePreviewRun(client, 0, { stage: "search", actions: ["search"] }));
    const before = calls.length;
    assert.equal((await advancePreview({ ws, ops }, claim, { handlers, now: () => at(1_000) })).outcome, "recovered");
    assert.equal(calls.length, before);
    const pending = (await jobsOf(secret.workspaceId)).filter((job) => job.payload.action === "search");
    assert.equal(pending.length, 1);
    // A second recovery of the same step adds nothing.
    await enqueuePreviewJob(ops, { workspaceId: secret.workspaceId, step: 1, action: "search", runAfter: at(5_000), deadline: at(86_400_000), now: at(1_000) });
    assert.equal((await jobsOf(secret.workspaceId)).filter((job) => job.payload.action === "search").length, 1);
  });

  await t.test("after enqueue but before finishing, a new claim recovers without replaying the handler", async () => {
    const secret = newAccessSecret();
    await request(secret);
    const before = calls.length;
    const claim = await claimStart(secret, at(1_000));
    const interruptedOps = {
      query: (sql, args) => {
        if (sql.includes("finished_at")) throw new Error("worker stopped before finishing");
        return ops.query(sql, args);
      },
    };
    await assert.rejects(advancePreview({ ws, ops: interruptedOps }, claim, { handlers, now: () => at(1_000) }), /before finishing/);
    const fresh = await claimStart(secret, at(32_000));
    assert.equal(fresh.attempts, claim.attempts + 1);
    assert.equal((await advancePreview({ ws, ops }, fresh, { handlers, now: () => at(32_000) })).outcome, "recovered");
    const pending = (await jobsOf(secret.workspaceId)).filter((job) => job.payload.action === "search");
    assert.equal(pending.length, 1);
    assert.equal(pending[0].run_after.getTime(), t0 + 6_000);
    assert.equal(calls.length, before + 1);
  });

  await t.test("an old claim of a superseded step does nothing", async () => {
    const secret = newAccessSecret();
    await request(secret);
    const claim = await claimPreviewJob(ops, { now: at(1_000) });
    await withWorkspace(ws, secret.workspaceId, async (client) => {
      await updatePreviewRun(client, 0, { stage: "x" });
      await updatePreviewRun(client, 1, { stage: "y" });
    });
    const before = calls.length;
    assert.equal((await advancePreview({ ws, ops }, claim, { handlers, now: () => at(1_000) })).outcome, "superseded");
    assert.equal(calls.length, before);
  });

  await t.test("a claim lost to another worker never calls the handler", async () => {
    const secret = newAccessSecret();
    await request(secret);
    const stale = await claimPreviewJob(ops, { now: at(1_000), leaseMs: 1_000 });
    // The lease expired and another worker took the job.
    const fresh = await claimJob(ops, { now: at(3_000), kinds: ["preview"], jobId: stale.id });
    assert.equal(fresh.attempts, stale.attempts + 1);
    const before = calls.length;
    assert.equal((await advancePreview({ ws, ops }, stale, { handlers, now: () => at(3_000) })).outcome, "lost_claim");
    assert.equal(calls.length, before);
    assert.equal((await stepOf(secret.workspaceId)).step, 0);
    await finishJob(ops, fresh, { status: "done", now: at(3_000) });
  });

  await t.test("a handler that outlives its lease cannot commit its decision", async () => {
    const secret = newAccessSecret();
    await request(secret);
    const claim = await claimStart(secret, at(1_000));
    let now = at(1_000);
    const result = await advancePreview({ ws, ops }, claim, {
      handlers: {
        start: { run: async () => {
          now = at(32_000);
          return { changes: { stage: "search" }, actions: ["search"] };
        } },
      },
      now: () => now,
    });
    assert.equal(result.outcome, "lost_claim");
    assert.equal((await stepOf(secret.workspaceId)).step, 0);
    const fresh = await claimStart(secret, now);
    assert.equal(fresh.attempts, claim.attempts + 1);
    assert.equal((await advancePreview({ ws, ops }, fresh, { handlers, now: () => now })).outcome, "advanced");
  });

  await t.test("a concurrently saved step keeps its continuation if its enqueue was lost", async () => {
    const secret = newAccessSecret();
    await request(secret);
    const claim = await claimStart(secret, at(1_000));
    const result = await advancePreview({ ws, ops }, claim, {
      handlers: {
        start: { run: async () => {
          await withWorkspace(ws, secret.workspaceId, (client) => updatePreviewRun(client, 0, { stage: "search", actions: ["search"] }));
          return { changes: { stage: "ignored" }, actions: [] };
        } },
      },
      now: () => at(1_000),
    });
    assert.equal(result.outcome, "recovered");
    assert.equal((await stepOf(secret.workspaceId)).stage, "search");
    assert.equal((await jobsOf(secret.workspaceId)).find((job) => job.payload.action === "search")?.status, "queued");
  });

  await t.test("only the trusted workspace context sees each private run and link", async () => {
    const a = newAccessSecret();
    const b = newAccessSecret();
    await request(a);
    await request(b);
    const privateRows = "SELECT r.preview_id FROM ws.preview_run r JOIN ws.access_link l USING (workspace_id)";
    for (const role of [ops, kb, impact]) await assert.rejects(role.query(privateRows), { code: "42501" });
    assert.deepEqual((await ws.query(privateRows)).rows, []);
    await assert.rejects(ws.query("SELECT id FROM ops.job"), { code: "42501" });
    await withWorkspace(ws, a.workspaceId, async (client) => {
      assert.deepEqual((await client.query(privateRows)).rows, [{ preview_id: a.previewId }]);
      assert.equal((await client.query("UPDATE ws.preview_run SET stage = 'changed' WHERE workspace_id = $1", [b.workspaceId])).rowCount, 0);
    });
    await assert.rejects(withPreviewAccess(ws, { previewId: b.previewId, accessToken: a.accessToken }, {}, async () => {
      assert.fail("wrong link reached private work");
    }), { code: "not_found" });
  });

  await t.test("an expired preview ends its jobs without any work", async () => {
    const secret = newAccessSecret();
    await request(secret);
    await owner.query("UPDATE ws.workspace SET expires_at = $2 WHERE id = $1", [secret.workspaceId, at(500)]);
    const claim = await claimJob(ops, { now: at(1_000), kinds: ["preview"], jobId: `preview:${secret.workspaceId}:0:start` });
    const before = calls.length;
    assert.equal((await advancePreview({ ws, ops }, claim, { handlers, now: () => at(1_000) })).outcome, "expired");
    assert.equal(calls.length, before);
  });

  await t.test("the preview advances from a committed public batch while the research claim still runs", async () => {
    const secret = newAccessSecret();
    const name = "Test Relay";
    const url = "https://a.example.org/";
    const copy = "Test Relay routes inbound leads.";
    let dnsCalls = 0;
    await request(secret);
    const identify = identifyHandlers({ kb, ops, ws }, {
      dailyCeiling: 5,
      budget: () => ({ deadline: at(60_000).toISOString(), maxFetches: 1, maxSearches: 1 }),
      lookup: async () => {
        dnsCalls += 1;
        return [{ address: "93.184.216.34", family: 4 }];
      },
    });
    const start = await claimStart(secret, at(1_000));
    await advancePreview({ ws, ops }, start, { handlers: identify, now: () => at(1_000) });
    const { awaitingJobIds: [jobId] } = await stepOf(secret.workspaceId);
    const publicClaim = await claimJob(ops, { now: at(1_000), jobId });
    assert.equal(publicClaim.workspace_id, null);
    const run = await beginRun(ops, publicClaim, { collector: "checklist@1", now: at(1_000) });
    const { batch } = buildBatch({
      pages: [{ url, readAt: at(1_500).toISOString(), text: copy }],
      quotes: [{ key: "about", page: 0, quote: copy, materialType: "about" }],
    });
    delete batch.productId;
    Object.assign(batch, {
      batchId: run.batch_id, taskId: run.task.taskId, runId: run.id,
      identity: {
        vendor: { name, domain: "a.example.org" }, verdict: "one_product", evidenceKeys: ["about"],
        products: [{ name, formerNames: [], urls: [url], buyer: "", job: "", isMain: true }],
      },
    });
    await acceptBatch(kb, batch, run, {
      lookup: async () => [{ address: "93.184.216.34", family: 4 }], now: () => at(1_800),
    });
    const follow = await claimJob(ops, {
      now: at(2_000), jobId: `preview:${secret.workspaceId}:1:identify`, kinds: ["preview"],
    });
    const before = dnsCalls;
    assert.equal((await advancePreview({ ws, ops }, follow, { handlers: identify, now: () => at(2_000) })).outcome, "advanced");
    const preview = await stepOf(secret.workspaceId);
    assert.equal(preview.state, "searching");
    assert.ok(preview.productId);
    assert.deepEqual(preview.awaitingJobIds, []);
    assert.equal(dnsCalls, before);
    const { rows: [counts] } = await owner.query(`
      SELECT (SELECT count(*)::int FROM kb.batch_receipt WHERE batch_id = $1) AS receipts,
             (SELECT count(*)::int FROM ops.job WHERE kind = 'research') AS jobs
    `, [batch.batchId]);
    assert.deepEqual(counts, { receipts: 1, jobs: 1 });
  });

  await t.test("the queue holds no free text and keeps private and public jobs apart", async () => {
    const { rows } = await owner.query("SELECT payload FROM ops.job WHERE kind <> 'research'");
    assert.ok(rows.length > 0);
    for (const { payload } of rows) assert.deepEqual(Object.keys(payload).sort(), ["action", "step"]);
    const insert = (kind, workspaceId, payload) => owner.query(`
      INSERT INTO ops.job (id, kind, payload, workspace_id, priority, run_after, deadline, idempotency_key, request_ids, work_key, reason, created_at)
      VALUES ($1, $2, $3, $4, 'interactive', now(), now() + interval '1 day', $1, ARRAY[$1], $1, 'preview', now())
    `, [`bad-${(counter += 1)}`, kind, payload, workspaceId]);
    const violates = { code: "23514" };
    await assert.rejects(insert("preview", "w1", { step: 0, action: "start", domain: "a.example.org" }), violates);
    await assert.rejects(insert("preview", "w1", { step: 0, action: "start", note: "free text" }), violates);
    await assert.rejects(insert("preview", "w1", { step: 0, action: "private marker" }), violates);
    await assert.rejects(insert("preview", "w1", { step: 0, action: "private_marker" }), violates);
    await assert.rejects(insert("preview", null, { step: 0, action: "start" }), violates);
    await assert.rejects(insert("research", "w1", { taskId: "x" }), violates);
    await assert.rejects(insert("rebuild", "w1", { step: 0, action: "start" }), violates);
  });
});
