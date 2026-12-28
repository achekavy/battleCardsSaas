import assert from "node:assert/strict";
import test from "node:test";
import { claimJob, enqueueJob, finishJob, getJob, renewClaim, retryJob } from "../src/ops/jobs.mjs";
import { beginRun, findAcceptedRun, finishRun, listRuns } from "../src/ops/runs.mjs";
import { startTestPostgres } from "./helpers/postgres.mjs";

const time = (minute) => `2026-03-01T12:${String(minute).padStart(2, "0")}:00Z`;

function research(taskId, productId, options = {}) {
  return {
    taskId, mode: "research", productId, priority: "background", sections: [2, 4],
    budget: { maxSearches: 4, maxFetches: 8, deadline: time(30) },
    ...options,
  };
}

test("public jobs and runs keep leases, requests and receipts independent", async (t) => {
  const { pools } = await startTestPostgres(t);
  const ops = pools.ops_worker;
  const create = { reason: "initial", now: time(0) };

  await t.test("exact identify shares matching legacy work and keeps other paths separate", async () => {
    const url = "https://shared.example.com/Platform";
    const other = "https://shared.example.com/Api";
    const identify = (taskId, url) => ({
      taskId, mode: "identify", target: { url }, priority: "interactive",
      budget: { maxSearches: 1, maxFetches: 2, deadline: time(10) },
    });
    const exact = { ...create, exactIdentify: true };
    const first = await enqueueJob(ops, identify("legacy-first", url), create);
    const [joined, distinct] = await Promise.all([
      enqueueJob(ops, identify("exact-matching", url), exact),
      enqueueJob(ops, identify("exact-other", other), exact),
    ]);
    assert.equal(joined.id, first.id);
    assert.notEqual(distinct.id, first.id);
    assert.equal(distinct.payload.target.url, other);
    const capture = await claimJob(ops, { jobId: distinct.id, now: time(1), leaseMs: 1 });
    const reclaimed = await claimJob(ops, { jobId: distinct.id, now: time(2) });
    assert.equal(reclaimed.attempts, 2);
    assert.deepEqual(reclaimed.payload, capture.payload);
    assert.equal(await finishJob(ops, capture, { status: "done", now: time(2) }), false);
    await finishJob(ops, await claimJob(ops, { jobId: first.id, now: time(2) }), { status: "done", now: time(2) });
    assert.equal((await enqueueJob(ops, identify("legacy-second", other), create)).id, distinct.id);
    await finishJob(ops, reclaimed, { status: "done", now: time(2) });
    assert.equal((await enqueueJob(ops, identify("exact-other", other), exact)).id, distinct.id);
  });

  await t.test("identical research requests coalesce and only one worker gets the lease", async () => {
    const tasks = [
      research("request-a", "p1"),
      research("request-b", "p1", { sections: [4, 2], priority: "interactive" }),
    ];
    const [first, second] = await Promise.all(tasks.map((task) => enqueueJob(ops, task, create)));
    assert.equal(first.id, second.id);
    const row = await getJob(ops, "request-b");
    assert.equal(row.priority, "interactive");
    assert.equal(row.payload.priority, "interactive");
    assert.equal(row.workspace_id, null);
    assert.deepEqual([...row.request_ids].sort(), ["request-a", "request-b"]);

    const leases = await Promise.all([
      claimJob(ops, { now: time(1), jobId: row.id }),
      claimJob(ops, { now: time(1), jobId: row.id }),
    ]);
    const [lease] = leases.filter(Boolean);
    assert.equal(leases.filter(Boolean).length, 1);
    assert.equal(lease.attempts, 1);
    assert.equal(await finishJob(ops, lease, { status: "done", now: time(1) }), true);
    assert.equal((await enqueueJob(ops, tasks[1], { ...create, now: time(2) })).status, "done");
    const fresh = await enqueueJob(ops, research("request-c", "p1"), { ...create, now: time(2) });
    assert.notEqual(fresh.id, lease.id);
    assert.equal(fresh.status, "queued");
    await finishJob(ops, await claimJob(ops, { now: time(2), jobId: fresh.id }), { status: "done", now: time(2) });
  });

  await t.test("interactive first, scheduled work waits, and expired work stops", async () => {
    await enqueueJob(ops, research("background", "p2"), create);
    await enqueueJob(ops, research("ready-first", "p3", { priority: "interactive" }), create);
    await enqueueJob(ops, research("delayed", "p4", { priority: "interactive" }), { ...create, runAfter: time(3) });
    await enqueueJob(ops, research("expired", "p5", { budget: { maxSearches: 1, maxFetches: 1, deadline: time(1) } }), create);

    const first = await claimJob(ops, { now: time(1) });
    assert.equal(first.id, "ready-first");
    assert.equal((await getJob(ops, "expired")).error, "deadline_exceeded");
    assert.equal((await getJob(ops, "delayed")).attempts, 0);
    await finishJob(ops, first, { status: "done", now: time(1) });

    const second = await claimJob(ops, { now: time(1) });
    assert.equal(second.id, "background");
    assert.equal(await retryJob(ops, second, { now: time(1), runAfter: time(30) }), false);
    assert.equal(await retryJob(ops, second, { now: time(1), runAfter: time(5), error: "temporary" }), true);
    assert.equal(await claimJob(ops, { now: time(2) }), null);
    const delayed = await claimJob(ops, { now: time(3) });
    assert.equal(delayed.id, "delayed");
    await finishJob(ops, delayed, { status: "done", now: time(3) });
    const retried = await claimJob(ops, { now: time(5) });
    assert.equal(retried.id, "background");
    assert.equal(retried.attempts, 2);
    await finishJob(ops, retried, { status: "done", now: time(5) });
  });

  await t.test("a fresh request does not join an expired queued job", async () => {
    await enqueueJob(ops, research("expired-original", "p-expired", {
      budget: { maxSearches: 4, maxFetches: 8, deadline: time(1) },
    }), create);
    await enqueueJob(ops, research("fresh-request", "p-expired"), { ...create, now: time(1) });

    const { rows } = await ops.query(
      "SELECT id, status, request_ids, error FROM ops.job WHERE id = ANY($1) ORDER BY id",
      [["expired-original", "fresh-request"]],
    );
    assert.deepEqual(rows, [
      { id: "expired-original", status: "failed", request_ids: ["expired-original"], error: "deadline_exceeded" },
      { id: "fresh-request", status: "queued", request_ids: ["fresh-request"], error: null },
    ]);
    const fresh = await claimJob(ops, { now: time(1) });
    assert.equal(fresh.id, "fresh-request");
    await finishJob(ops, fresh, { status: "done", now: time(1) });
  });

  await t.test("a locked expired row does not hold up ready work", async () => {
    await enqueueJob(ops, research("locked-expired", "p-locked", {
      budget: { maxSearches: 4, maxFetches: 8, deadline: time(1) },
    }), create);
    await enqueueJob(ops, research("ready-while-locked", "p-ready"), create);

    const lock = await ops.connect();
    const worker = await ops.connect();
    // Use the second session so lock_timeout applies to the worker's transaction.
    const workerPool = { connect: async () => ({ query: worker.query.bind(worker), release() {} }) };
    try {
      await worker.query("SET lock_timeout = '1s'");
      await lock.query("BEGIN");
      await lock.query("SELECT id FROM ops.job WHERE id = 'locked-expired' FOR UPDATE");
      const claim = await claimJob(workerPool, { now: time(1) });
      assert.equal(claim.id, "ready-while-locked");
      await finishJob(ops, claim, { status: "done", now: time(1) });
    } finally {
      try {
        await lock.query("ROLLBACK");
        await worker.query("RESET lock_timeout");
      } finally {
        worker.release();
        lock.release();
      }
    }
    assert.equal(await claimJob(ops, { now: time(1) }), null);
    assert.equal((await getJob(ops, "locked-expired")).status, "failed");
  });

  await t.test("an expired worker cannot finish a replacement claim and its receipt is available", async () => {
    const { id } = await enqueueJob(ops, research("receipt", "p6"), create);
    const first = await claimJob(ops, { jobId: id, now: time(1), leaseMs: 1_000 });
    const options = { collector: "checklist@1", now: time(1) };
    const increasedBudget = { ...first.payload, budget: { ...first.payload.budget, maxSearches: 5 } };
    assert.equal(await beginRun(ops, first, { ...options, task: increasedBudget }), null);
    const run = await beginRun(ops, first, options);
    assert.notEqual(run.id, run.batch_id);
    assert.equal(run.claim_number, 1);
    assert.equal(run.reason, "initial");
    assert.equal(await beginRun(ops, first, options), null);
    assert.equal(await renewClaim(ops, first, { now: time(1), leaseMs: 70_000 }), true);
    assert.equal(await claimJob(ops, { jobId: id, now: time(2) }), null);
    const second = await claimJob(ops, { jobId: id, now: time(3) });
    assert.equal(second.attempts, 2);
    assert.equal(await renewClaim(ops, first, { now: time(3) }), false);
    assert.equal(await finishJob(ops, first, { status: "done", now: time(3) }), false);
    assert.equal(await beginRun(ops, first, { ...options, now: time(3) }), null);

    const receipt = { batchId: run.batch_id };
    const recovered = await findAcceptedRun(ops, id, (batchId, runId) => (
      batchId === run.batch_id && runId === run.id ? receipt : null
    ));
    assert.deepEqual(recovered.receipt, receipt);
    assert.equal(await finishRun(ops, run.id, { status: "done", now: time(3) }), true);
    assert.equal(await finishJob(ops, second, { status: "done", result: receipt, now: time(3) }), true);
    assert.equal((await listRuns(ops, id)).length, 1);
    assert.deepEqual((await getJob(ops, id)).result, receipt);
  });

  await t.test("identify coalesces by host and public jobs have no workspace fields", async () => {
    const identify = (taskId, url) => ({
      taskId, target: { url }, mode: "identify", priority: "interactive",
      budget: { maxSearches: 2, maxFetches: 2, deadline: time(30) },
    });
    const [left, right] = await Promise.all([
      enqueueJob(ops, identify("identify-a", "https://EXAMPLE.com/api"), create),
      enqueueJob(ops, identify("identify-b", "example.com/app"), create),
    ]);
    assert.equal(left.id, right.id);
    assert.equal(left.workspace_id, null);
    assert.equal("workspaceId" in left.payload, false);
    await assert.rejects(
      enqueueJob(ops, { ...research("private", "p8"), workspaceId: "W_A" }, create),
      /workspaceId/,
    );
    await assert.rejects(pools.kb_writer.query("SELECT * FROM ops.job"), { code: "42501" });
  });

  await t.test("late receipt recovery and job expiry preserve run and usage history", async () => {
    const task = research("late-receipt", "p-late", {
      budget: { maxSearches: 1, maxFetches: 1, deadline: time(2) },
    });
    await enqueueJob(ops, task, create);
    const first = await claimJob(ops, { jobId: "late-receipt", now: time(1) });
    const ids = ["run-late", "batch-late"].values();
    await beginRun(ops, first, {
      collector: "checklist@1", now: time(1), generateId: () => ids.next().value,
    });

    const recoveredClaim = await claimJob(ops, { jobId: "late-receipt", now: time(2) });
    assert.equal(recoveredClaim.attempts, 2);
    assert.equal(await beginRun(ops, recoveredClaim, { collector: "checklist@1", now: time(2) }), null);
    const result = { accepted: true };
    const { run, receipt } = await findAcceptedRun(ops, "late-receipt", async (batchId, runId) => {
      assert.equal(batchId, "batch-late");
      assert.equal(runId, "run-late");
      return result;
    });
    assert.equal(await finishRun(ops, run.id, { status: "done", now: time(2) }), true);
    assert.equal(await finishJob(ops, recoveredClaim, { status: "done", result: receipt, now: time(2) }), true);
    assert.deepEqual((await getJob(ops, "late-receipt")).result, result);

    const usage = {
      at: time(1), purpose: "research", model: "fixture", inputTokens: 20, outputTokens: 10,
      cacheReadTokens: 0, cacheWriteTokens: 0, searches: 0, fetches: 1, batch: false, costUsd: 0.01,
      runId: "run-late", jobId: "late-receipt", productId: "p-late",
    };
    await ops.query(
      `INSERT INTO ops.usage (attempt_id, run_id, job_id, at, purpose, product_id, record)
       VALUES ('usage-late', $1, $2, $3, $4, $5, $6)`,
      [usage.runId, usage.jobId, usage.at, usage.purpose, usage.productId, usage],
    );
    await pools.migration.query(
      `DELETE FROM ops.job WHERE id = 'late-receipt'
       AND finished_at <= $1::timestamptz - interval '90 days'`,
      ["2026-05-30T12:02:00Z"],
    );
    assert.equal(await getJob(ops, "late-receipt"), null);
    const { rows } = await ops.query(
      "SELECT id, batch_id, task->>'taskId' AS task_id FROM ops.collector_run WHERE id = 'run-late'",
    );
    assert.deepEqual(rows, [{ id: "run-late", batch_id: "batch-late", task_id: "late-receipt" }]);
    const { rows: [storedUsage] } = await ops.query("SELECT record FROM ops.usage WHERE attempt_id = 'usage-late'");
    assert.deepEqual(storedUsage.record, usage);
  });
});
