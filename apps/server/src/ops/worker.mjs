import { randomUUID } from "node:crypto";
import { buildFindingBatch } from "../collector/batch.mjs";
import { runCollectorMessages } from "../collector/messages.mjs";
import { buildCollectorPrompt } from "../collector/prompt.mjs";
import { acceptBatch } from "../intake/accept.mjs";
import { verifyPublicUrl } from "../intake/public-url.mjs";
import { claimJob, enqueueJob, finishJob, retryJob } from "./jobs.mjs";
import { beginRun, findAcceptedRun, finishRun, listRuns } from "./runs.mjs";
import { markUnknownUsage, saveUsage, validateTariff } from "./usage.mjs";

const collector = "checklist@1";
const researchSections = [1, 2, 3, 4, 5, 6, 7, 8];

// A paid call needs an explicit live switch, a model, an output limit and a dated tariff.
export function paidCallsAllowed(config) {
  if (!config?.live || typeof config.model !== "string" || !config.model.trim()) return false;
  if (!Number.isSafeInteger(config.maxTokens) || config.maxTokens < 1) return false;
  try {
    validateTariff(config.tariff);
    return true;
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
  if (!product) throw new Error("Unknown product");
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
    const { rows } = await kb.query(`
      SELECT c.id AS "claimId", c.section, c.predicate, c.subject, c.conditions, v.value, v.vendor_wording AS "vendorWording",
        v.kind, to_char(v.effective_from, 'YYYY-MM-DD') AS "effectiveFrom", to_char(v.effective_to, 'YYYY-MM-DD') AS "effectiveTo",
        json_agg(DISTINCT jsonb_build_object('url', s.url, 'quote', e.quote)) AS evidence
      FROM kb.claim c JOIN kb.claim_version v ON v.claim_id = c.id AND v.status IN ('active', 'scheduled')
      JOIN kb.observation o ON o.version_id = v.id JOIN kb.evidence e ON e.id = o.evidence_id JOIN kb.source s ON s.id = e.source_id
      WHERE c.product_id = $1 AND s.id = ANY($2)
      GROUP BY c.id, v.id ORDER BY c.id
    `, [task.productId, task.sources.map(({ sourceId }) => sourceId)]);
    claims = rows.map((row) => Object.fromEntries(Object.entries(row).filter(([, value]) => value !== null)));
  }
  return { product: { name: product.name, urls: urls.map(({ url }) => url) }, plans: plans.map(({ name }) => name), questions, claims };
}

// One queued job: recover a committed result, or call the collector once, accept, and finish.
export async function processNextJob({
  ops, kb, client, config = {}, lookup, now = () => new Date(), createId = randomUUID, afterIntake = async () => {},
}) {
  const claim = await claimJob(ops, { now: now() });
  if (!claim) return { state: "idle" };
  const task = claim.payload;

  // A crash after the intake commit: the receipt already holds the result, so no new API call.
  const recovered = await findAcceptedRun(ops, claim.id, (batchId) => receiptOf(kb, batchId));
  if (recovered) {
    await finishRun(ops, recovered.run.id, { status: "done", now: now() });
    await finishJob(ops, claim, { status: "done", result: { intake: recovered.receipt }, now: now() });
    return { state: "recovered", jobId: claim.id, intake: recovered.receipt };
  }
  // A call with unknown cost is not repeated blindly; the run stays incomplete for reconciliation.
  if ((await listRuns(ops, claim.id)).some(({ status, unknown_usage_attempts: unknown }) => status === "incomplete" || unknown.length)) {
    await finishJob(ops, claim, { status: "failed", error: "usage_unknown", now: now() });
    return { state: "usage_unknown", jobId: claim.id };
  }
  if (!paidCallsAllowed(config)) {
    await retryJob(ops, claim, { now: now(), runAfter: now(), error: "live_disabled" });
    return { state: "not_live", jobId: claim.id, task };
  }

  const run = await beginRun(ops, claim, { collector, now: now(), generateId: createId });
  if (!run) return { state: "lost_claim", jobId: claim.id };
  const verifyUrl = (url) => verifyPublicUrl(url, { external: false, lookup });
  const prompt = buildCollectorPrompt(task, await publicData(kb, task));
  const collected = await runCollectorMessages({
    client, task, prompt, model: config.model, maxTokens: config.maxTokens, tariff: config.tariff, verifyUrl,
    runId: run.id, jobId: claim.id, now, createCallId: createId,
    onUsage: ({ callId, record }) => saveUsage(ops, callId, record),
    onUnknownUsage: ({ callId }) => markUnknownUsage(ops, run.id, callId),
  });
  if (collected.usageUnknown) {
    await finishRun(ops, run.id, { status: "incomplete", error: collected.error, now: now() });
    await finishJob(ops, claim, { status: "failed", error: collected.error ?? "usage_unknown", now: now() });
    return { state: "usage_unknown", jobId: claim.id, error: collected.error };
  }
  const built = await buildFindingBatch({
    task, batchId: run.batch_id, runId: run.id, message: collected.message, log: collected.log, error: collected.error, verifyUrl,
  });
  const intake = await acceptBatch(kb, built.batch, run, { lookup, now, createId });
  await afterIntake();
  await finishRun(ops, run.id, { status: built.error ? "failed" : "done", error: built.error, now: now() });

  // A new product gets one initial research with the proven remainder of the identify budget.
  const next = [];
  const remaining = collected.remainingBudget;
  if (task.mode === "identify" && intake.registry?.state === "registered" && remaining.maxFetches > 0) {
    for (const product of intake.registry.products.filter(({ created }) => created)) {
      const job = await enqueueJob(ops, {
        taskId: createId(), mode: "research", productId: product.productId, sections: researchSections,
        budget: { maxSearches: remaining.maxSearches, maxFetches: remaining.maxFetches, deadline: remaining.deadline },
        priority: task.priority,
      }, { reason: claim.reason, now: now() });
      next.push(job.id);
    }
  }
  const result = { intake: intake.result, ...(built.error && { error: built.error }), ...(next.length && { next }) };
  await finishJob(ops, claim, { status: "done", result, now: now() });
  return {
    state: "done", jobId: claim.id, intake: intake.result, error: built.error, next,
    registry: intake.registry ? { state: intake.registry.state, products: intake.registry.products.map(({ productId }) => productId) } : undefined,
  };
}
