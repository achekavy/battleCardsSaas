import { randomUUID } from "node:crypto";
import { buildFindingBatch } from "../collector/batch.mjs";
import { runCollectorMessages } from "../collector/messages.mjs";
import { buildCollectorPrompt } from "../collector/prompt.mjs";
import { acceptBatch } from "../intake/accept.mjs";
import { PublicUrlError, verifyPublicUrl } from "../intake/public-url.mjs";
import { lookupUrl } from "../registry/lookup.mjs";
import { claimJob, enqueueJob, finishJob, renewClaim, retryJob } from "./jobs.mjs";
import { beginRun, findAcceptedRun, finishRun, listRuns } from "./runs.mjs";
import { markUnknownUsage, saveUsage, validateTariff } from "./usage.mjs";

const collector = "checklist@1";
const researchSections = [1, 2, 3, 4, 5, 6, 7, 8];

// A paid call needs an explicit live switch, a model, an output limit and a dated tariff.
export function paidCallsAllowed(config, now = new Date()) {
  if (config?.live !== true || typeof config.model !== "string" || !config.model.trim()) return false;
  if (!Number.isSafeInteger(config.maxTokens) || config.maxTokens < 1) return false;
  try {
    validateTariff(config.tariff);
    return config.tariff.effectiveOn <= now.toISOString().slice(0, 10);
  } catch {
    return false;
  }
}

async function receiptOf(kb, batchId) {
  const { rows } = await kb.query("SELECT result FROM kb.batch_receipt WHERE batch_id = $1 AND result IS NOT NULL", [batchId]);
  return rows[0]?.result ?? null;
}

// Only verified public fields of one product go to the collector.
export async function publicData(kb, task) {
  if (task.mode === "identify") return {};
  const { rows: [product] } = await kb.query("SELECT name FROM kb.product WHERE id = $1", [task.productId]);
  if (!product) throw new TypeError("Unknown product");
  const { rows: urls } = await kb.query(`
    SELECT url FROM kb.product_domain WHERE product_id = $1 AND valid_to IS NULL ORDER BY is_main DESC, url
  `, [task.productId]);
  const { rows: plans } = await kb.query("SELECT name FROM kb.plan WHERE product_id = $1 ORDER BY name", [task.productId]);
  const { rows: questions } = await kb.query(`
    SELECT id AS "questionId", text, section, predicate, subject, conditions FROM kb.question
    WHERE product_id = $1 AND id = ANY($2) ORDER BY id
  `, [task.productId, task.questionIds ?? []]);
  let claims = [];
  if (task.mode === "recheck") {
    const sourceIds = task.sources.map(({ sourceId }) => sourceId);
    const { rows: sources } = await kb.query(`
      SELECT s.id, s.url FROM kb.source s
      WHERE s.id = ANY($2) AND (
        EXISTS (SELECT 1 FROM kb.check_attempt a WHERE a.source_id = s.id AND a.product_id = $1)
        OR EXISTS (SELECT 1 FROM kb.product_domain d WHERE d.url = s.url AND d.product_id = $1)
      )
    `, [task.productId, sourceIds]);
    const urlsById = new Map(sources.map(({ id, url }) => [id, url]));
    if (task.sources.some(({ sourceId, url }) => urlsById.get(sourceId) !== url)) {
      throw new TypeError("Source and URL must belong to the selected product");
    }
    const { rows } = await kb.query(`
      SELECT c.id AS "claimId", c.section, c.predicate, c.subject, c.conditions, v.value, v.vendor_wording AS "vendorWording",
        v.kind, to_char(v.effective_from, 'YYYY-MM-DD') AS "effectiveFrom", to_char(v.effective_to, 'YYYY-MM-DD') AS "effectiveTo",
        json_agg(DISTINCT jsonb_build_object('url', s.url, 'quote', e.quote)) AS evidence
      FROM kb.claim c JOIN kb.claim_version v ON v.claim_id = c.id AND v.status IN ('active', 'scheduled')
      JOIN kb.observation o ON o.version_id = v.id JOIN kb.evidence e ON e.id = o.evidence_id JOIN kb.source s ON s.id = e.source_id
      WHERE c.product_id = $1 AND s.id = ANY($2)
      GROUP BY c.id, v.id ORDER BY c.id
    `, [task.productId, sourceIds]);
    claims = rows.map((row) => Object.fromEntries(Object.entries(row).filter(([, value]) => value !== null)));
  }
  return { product: { name: product.name, urls: urls.map(({ url }) => url) }, plans: plans.map(({ name }) => name), questions, claims };
}

async function preparePrompt(kb, task, lookup) {
  const data = await publicData(kb, task);
  if (task.mode === "identify") {
    const url = await verifyPublicUrl(task.target.url, { lookup });
    return buildCollectorPrompt({ ...task, target: { url } });
  }
  if (task.mode === "recheck") {
    await Promise.all(task.sources.map(({ url }) => verifyPublicUrl(url, { external: false, lookup })));
  }
  return buildCollectorPrompt(task, data);
}

async function finishAccepted({ ops, kb, claim, run, receipt, checkpoint, registry, now, recovered }) {
  const task = run.task;
  const { remainingBudget, error } = checkpoint?.runId === run.id ? checkpoint : {};
  const next = [];
  if (task.mode === "identify" && remainingBudget?.maxFetches > 0 && Date.parse(remainingBudget.deadline) > +now()) {
    const found = await lookupUrl(kb, task.target.url);
    if (found.state === "found") {
      const { rowCount } = await kb.query(`
        SELECT 1 FROM kb.identity_decision WHERE run_id = $1 AND kind = 'register' AND $2 = ANY(product_ids)
      `, [run.id, found.productId]);
      if (rowCount) {
        const job = await enqueueJob(ops, {
          taskId: `initial:${run.id}`, mode: "research", productId: found.productId,
          sections: researchSections, budget: remainingBudget, priority: claim.payload.priority,
        }, { reason: claim.reason, now: now() });
        next.push(job.id);
      }
    }
  }
  await finishRun(ops, run.id, { status: error ? "failed" : "done", error, now: now() });
  const result = { intake: receipt, ...(remainingBudget && { remainingBudget }), ...(error && { error }), ...(next.length && { next }) };
  if (!await finishJob(ops, claim, { status: "done", result, now: now() })) {
    return { state: "lost_claim", jobId: claim.id };
  }
  return {
    state: recovered ? "recovered" : "done", jobId: claim.id, intake: receipt, error, next,
    registry: registry && { state: registry.state, products: registry.products.map(({ productId }) => productId) },
  };
}

// One queued job: recover a committed result, or call the collector once, accept, and finish.
export async function processNextJob({
  ops, kb, client, config = {}, lookup, now = () => new Date(), createId = randomUUID, afterIntake = async () => {}, jobId,
}) {
  const claim = await claimJob(ops, { jobId, now: now() });
  if (!claim) return { state: "idle" };
  const task = claim.payload;
  const fail = async (state, error = state) => {
    const finished = await finishJob(ops, claim, { status: "failed", error, now: now() });
    return { state: finished ? state : "lost_claim", jobId: claim.id, error };
  };

  // A crash after the intake commit: the receipt already holds the result, so no new API call.
  const recovered = await findAcceptedRun(ops, claim.id, (batchId) => receiptOf(kb, batchId));
  if (recovered) {
    return finishAccepted({ ops, kb, claim, ...recovered, checkpoint: claim.result, now, recovered: true });
  }
  // A call with unknown cost is not repeated blindly; the run stays incomplete for reconciliation.
  const runs = await listRuns(ops, claim.id);
  const unknown = runs.find(({ status, unknown_usage_attempts }) => status === "incomplete" || unknown_usage_attempts.length);
  if (unknown) {
    await finishRun(ops, unknown.id, { status: "incomplete", error: "usage_unknown", now: now() });
    return fail("usage_unknown");
  }
  if (runs.length) {
    const { rowCount } = await ops.query("SELECT 1 FROM ops.usage WHERE job_id = $1 LIMIT 1", [claim.id]);
    // Paid responses alone cannot reconstruct the original batch or the pending tool calls.
    if (rowCount) return fail("intake_unconfirmed");
  }
  const at = now();
  if (Date.parse(task.budget.deadline) <= +at) return fail("deadline_exceeded");
  if (!paidCallsAllowed(config, at) || typeof client?.messages?.create !== "function") {
    const retried = await retryJob(ops, claim, { now: at, runAfter: at, error: "live_disabled" });
    return { state: retried ? "not_live" : "lost_claim", jobId: claim.id };
  }
  if (task.budget.maxFetches === 0 && (task.budget.maxSearches === 0 || task.mode === "recheck")) {
    return fail("budget_exhausted");
  }

  let prompt;
  try {
    prompt = await preparePrompt(kb, task, lookup);
  } catch (error) {
    if (!(error instanceof TypeError || error instanceof PublicUrlError)) throw error;
    return fail("invalid_task", error.code ?? error.message);
  }
  const run = await beginRun(ops, claim, { collector, now: now(), generateId: createId });
  if (!run) {
    if (Date.parse(task.budget.deadline) <= +now()) return fail("deadline_exceeded");
    return { state: "lost_claim", jobId: claim.id };
  }
  const verifyUrl = (url) => verifyPublicUrl(url, { external: false, lookup });
  const lease = new AbortController();
  const keepLease = setInterval(async () => {
    try {
      if (!await renewClaim(ops, claim, { now: now() })) lease.abort();
    } catch (error) {
      lease.abort(error);
    }
  }, 10_000);
  try {
    const collected = await runCollectorMessages({
      client, task, prompt, model: config.model, maxTokens: config.maxTokens, tariff: config.tariff, verifyUrl,
      runId: run.id, jobId: claim.id, now, createCallId: createId, signal: lease.signal,
      onCallStart: async ({ callId, at }) => {
        // Fence dispatch against reclamation. A response clears this marker in saveUsage.
        const { rowCount } = await ops.query(`
          WITH owned AS (
            SELECT id FROM ops.job WHERE id = $1 AND attempts = $2 AND status = 'running' AND lease_until > $3
            FOR UPDATE
          )
          UPDATE ops.collector_run SET unknown_usage_attempts = array_append(unknown_usage_attempts, $4)
          FROM owned WHERE collector_run.id = $5 AND collector_run.job_id = owned.id
        `, [claim.id, claim.attempts, at, callId, run.id]);
        if (!rowCount) lease.abort();
      },
      onUsage: ({ callId, record }) => saveUsage(ops, callId, record),
      onUnknownUsage: ({ callId }) => markUnknownUsage(ops, run.id, callId),
    });
    if (collected.usageUnknown) {
      await finishRun(ops, run.id, { status: "incomplete", error: collected.error, now: now() });
      return fail("usage_unknown", collected.error);
    }
    const built = await buildFindingBatch({
      task, batchId: run.batch_id, runId: run.id, message: collected.message, log: collected.log, error: collected.error, verifyUrl,
    });
    // Save the proven budget before committing intake. Never infer it from token charges on recovery.
    const checkpoint = { runId: run.id, remainingBudget: collected.remainingBudget, error: built.error };
    const { rowCount } = await ops.query(`
      UPDATE ops.job SET result = $4 WHERE id = $1 AND attempts = $2 AND status = 'running' AND lease_until > $3
    `, [claim.id, claim.attempts, now(), checkpoint]);
    if (!rowCount) return { state: "lost_claim", jobId: claim.id };
    const intake = await acceptBatch(kb, built.batch, run, { lookup, now, createId });
    await afterIntake();
    return await finishAccepted({
      ops, kb, claim, run, receipt: intake.result, checkpoint, registry: intake.registry, now,
    });
  } finally {
    clearInterval(keepLease);
  }
}
