import { createHash, randomUUID } from "node:crypto";
import { ComparisonError, withComparisonWorkspace } from "../materials/context.mjs";
import { enqueueJob, getJob } from "../ops/jobs.mjs";
import { canonicalProduct } from "../pair/request.mjs";
import { runComparisons } from "../pair/run.mjs";
import { TOPICS } from "../pair/situations.mjs";
import { readProfileSnapshot } from "../profile/snapshot.mjs";
import { readReleaseRow, releaseMaterials } from "../release/read.mjs";
import { budgetFor, checkLimits } from "./budgets.mjs";
import { salesContext, saveSalesContext } from "./context.mjs";
import { checklistComplete, markComplete, recordAttempt } from "./outcome.mjs";
import { planContinuation } from "./plan.mjs";
import { readPreviewRun } from "./store.mjs";

const pending = (job) => job?.status === "queued" || job?.status === "running";
const stopsForBudget = new Set(["budget_exceeded", "budget_exhausted"]);
const pairFailures = new Set([
  "foreign", "usage_unknown", "usage_unavailable", "intake_unconfirmed",
  "transport_error", "request_aborted", "tool_use", "invalid_json",
]);
const unavailable = new Set(["product_closed", "product_unavailable"]);
const pairRaces = new Set(["40001", "inputs_changed", "release_changed"]);
const expired = () => new ComparisonError("follow_up_inactive");

async function saveFollowUp(client, followUp, extra = {}) {
  await client.query(`
    UPDATE ws.preview_run SET updated_at = clock_timestamp(),
      outcome = coalesce(outcome, '{}') || $1::jsonb || jsonb_build_object('followUp', $2::jsonb)
    WHERE workspace_id = ws.current_workspace_id()
  `, [JSON.stringify(extra), JSON.stringify(followUp)]);
}

async function readScope(client, workspaceId, run, asOf, admittedProducts = []) {
  const { rows } = await client.query(`
    SELECT c.key, c.product_id, c.selection
    FROM ws.competitor c JOIN kb.product p ON p.id = c.product_id
    WHERE c.workspace_id = $1 AND c.kind = 'product' AND c.status = 'active' AND p.status <> 'closed'
    ORDER BY c.selection = 'main' DESC NULLS LAST, c.rank NULLS LAST, c.key
  `, [workspaceId]);
  const seller = await canonicalProduct(client, run.productId, asOf);
  const products = new Map();
  for (const id of [seller, ...rows.map(({ product_id }) => product_id), ...admittedProducts]) {
    const canonical = await canonicalProduct(client, id, asOf).catch((error) => {
      if (!unavailable.has(error.code)) throw error;
    });
    if (canonical && !products.has(canonical)) {
      products.set(canonical, await readProfileSnapshot(client, canonical, asOf));
    }
  }
  return {
    products,
    pairs: rows.filter(({ selection }) => selection === "main")
      .map(({ key, product_id: productId }) => ({ key, kind: "product", productId })),
  };
}

function planResearch(products, continuations, fastJobs, now, limits, previous, admittedProducts) {
  const plan = [];
  const continuedScopes = new Set(previous?.continuedScopes);
  const productIds = new Set(previous?.productIds ?? previous?.research.map(({ productId }) => productId));
  const added = new Set(admittedProducts);
  const shared = new Map(continuations.filter(({ existing }) => existing)
    .map(({ taskId, existing }) => [taskId, existing.payload]));
  for (const { productId, sections } of products.values()) {
    const questions = sections.filter(({ n }) => n < 9).flatMap(({ n, gaps }) => gaps
      .filter(({ kind, checked }) => kind !== "not_applicable" && !checked.length)
      .map(({ questionId, kind }) => ({ section: n, productId, questionId, kind, status: "open" })));
    const scope = (task) => questions.filter(({ questionId, section }) =>
      task.questionIds?.includes(questionId) || task.sections?.includes(section));
    const fast = fastJobs.filter(({ payload }) => payload.productId === productId);
    // Even a terminal job can have an unknown charge. Its scope only gets a
    // continuation when the caller supplies reconciled, cumulative usage.
    const blocked = new Set(fast.flatMap(({ payload }) => scope(payload).map(({ questionId }) => questionId)));
    const inFlight = new Set(fast.filter(pending).flatMap(({ payload }) => scope(payload).map(({ questionId }) => questionId)));
    const carried = new Set(previous?.research.filter((task) => task.productId === productId)
      .flatMap((task) => (shared.get(task.taskId) ?? task).questionIds));
    for (const { kind, task, outcome, used, taskId, existing } of continuations) {
      if (task.productId !== productId || !["research", "question"].includes(task.mode)) continue;
      const questionIds = scope(task).map(({ questionId }) => questionId);
      if (!questionIds.length) continue;
      for (const id of questionIds) blocked.add(id);
      const scopeKey = JSON.stringify([kind, task.mode, productId, [...(task.sections ?? [])].sort(),
        [...(task.questionIds ?? [])].sort()]);
      const key = taskId ?? scopeKey;
      if (continuedScopes.has(key) || continuedScopes.has(scopeKey)) continue;
      const result = existing ? { action: "continue", task: existing.payload } : planContinuation({
        kind, task: { mode: task.mode, productId, questionIds, budget: task.budget },
        used, outcome, openQuestions: questions.filter(({ questionId }) => !inFlight.has(questionId) && !carried.has(questionId)),
        now, limits,
      });
      if (result.action === "continue") {
        continuedScopes.add(key);
        plan.push({ ...result.task, taskId });
        for (const id of result.task.questionIds) carried.add(id);
      }
    }
    const questionIds = questions.filter(({ kind, questionId }) => kind === "unchecked" && !blocked.has(questionId))
      .map(({ questionId }) => questionId);
    const budget = budgetFor(limits, "background", { now });
    if ((!previous || (added.has(productId) && !productIds.has(productId)))
        && questionIds.length && (budget.maxSearches || budget.maxFetches)) {
      plan.push({ mode: "research", productId, questionIds, budget, priority: "background" });
    }
    if (!previous || added.has(productId)) productIds.add(productId);
  }
  const research = plan.map((task) => {
    const deadline = previous ? new Date(Math.min(Date.parse(previous.deadline), Date.parse(task.budget.deadline))).toISOString()
      : task.budget.deadline;
    return { ...task, budget: { ...task.budget, deadline }, taskId: task.taskId ?? randomUUID() };
  });
  return { research: [...(previous?.research ?? []), ...research], continuedScopes: [...continuedScopes], productIds: [...productIds] };
}

async function linkedQuestions(client, workspaceId) {
  const { rows } = await client.query(`
    SELECT DISTINCT r.question_id FROM ws.research_request r JOIN ws.topic_gap g
      ON (g.workspace_id, g.id) = (r.workspace_id, r.purpose)
    JOIN ws.competitor c ON (c.workspace_id, c.id) = (g.workspace_id, g.competitor_id)
    WHERE r.workspace_id = $1 AND g.resolved_at IS NULL AND c.status = 'active' AND c.selection = 'main'
  `, [workspaceId]);
  return rows.map(({ question_id }) => question_id);
}

async function remainingChecklist(client, workspaceId, { products, pairs }) {
  const release = await readReleaseRow(client, workspaceId);
  const versions = await releaseMaterials(client, workspaceId, release?.material_version_ids ?? []);
  return {
    products: [...products.values()].map(({ productId, sections }) => ({
      productId,
      unchecked: sections.reduce((sum, { status }) => sum + status.unchecked, 0),
      gapsWithoutAttempt: sections.flatMap(({ gaps }) => gaps)
        .filter(({ kind, checked }) => !["unchecked", "not_applicable"].includes(kind) && !checked.length).length,
      gaps: sections.flatMap(({ n, gaps, conflicts }) => [
        ...gaps.filter(({ kind }) => kind !== "not_applicable")
          .map(({ questionId, kind }) => ({ section: n, questionId, kind })),
        ...conflicts.map(({ claimId }) => ({ section: n, claimId, kind: "conflict" })),
      ]),
      section9Checked: sections[8].status.unchecked === 0,
    })),
    pairs: pairs.map(({ key }) => {
      const pair = release?.content.competitors.find((entry) => entry.key === key);
      const draft = versions.get(pair?.documentVersionId)?.basis.artifact?.draft;
      const covered = new Set([
        ...(pair?.cards ?? []).map(({ id }) => id.split(".")[1]),
        ...(draft?.topicGaps ?? []).map(({ topic }) => topic),
      ]);
      const pendingTopics = TOPICS.filter((topic) => !covered.has(topic));
      return { key, pendingTopics, topicsPending: pendingTopics.length,
        released: Boolean(pair?.cards.length), skippedWithReason: Boolean(pair?.reason && draft) };
    }),
  };
}

async function expandPair(deps, { workspaceId, competitor, followUp, call, now, limits, live, publish }) {
  const deadline = Date.parse(followUp.deadline);
  const beforeCall = async () => {
    await live(() => {});
    if (+now() >= deadline) throw new ComparisonError("follow_up_deadline");
  };
  for (let attempt = 0; ; attempt += 1) {
    try {
      await beforeCall();
      const result = await runComparisons(deps, workspaceId, [{
        competitor, scope: { brief: false, document: true, topics: [...TOPICS], firstCardOnly: false },
      }], {
        operationKey: JSON.stringify([followUp.key, competitor.key]), call, now,
        rememberPreviewFailures: true,
        questionBudget: budgetFor(limits, "gapQuestion", { now: +now(), stageDeadline: deadline }),
        beforeCall,
        publish: async (work) => {
          await live(() => {});
          return publish(work);
        },
      });
      if (result.questionsPending) return "waiting";
      return result.unproven?.length ? "failed" : "done";
    } catch (error) {
      if (["follow_up_deadline", "deadline_exceeded"].includes(error.code)) return "deadline";
      if (stopsForBudget.has(error.code)) return "budget_spent";
      if (pairFailures.has(error.code)) return "failed";
      if (!pairRaces.has(error.code)) throw error;
      if (attempt === 2) return "failed";
    }
  }
}

// Called by the preview worker independently of the link. The caller supplies the
// trusted step/lease and, if available, proven cumulative usage for distinct fast
// scopes. The profile worker owns intake, and the existing dispatcher owns all
// rebuilds caused by facts (including answers to pair questions).
export async function advancePreviewFollowUp(deps, { workspaceId, step, stillOwned }, {
  limits, call, now = () => new Date(), continuations = [], fast: observedFast = [], hasVisibleCard, publish = (work) => work(),
  admittedProducts = [], awaitingSelection = false,
}) {
  checkLimits(limits);
  const { ws, kb, ops } = deps;
  const asOf = () => now().toISOString().slice(0, 10);
  async function live(work, { repeatableRead = false } = {}) {
    for (let attempt = 0; ; attempt += 1) {
      if (!await stillOwned()) throw expired();
      try {
        return await withComparisonWorkspace(ws, workspaceId, async (client, kind) => {
          const run = kind === "preview" && await readPreviewRun(client);
          if (!run?.productId || run.step !== step || !await stillOwned()) throw expired();
          const result = await work(client, run);
          if (!await stillOwned()) throw expired();
          return result;
        }, { repeatableRead });
      } catch (error) {
        if (error.code !== "40001" || attempt === 2) throw error;
      }
    }
  }
  try {
    const waitingOn = await live((_client, run) => run.awaitingJobIds);
    // All previews share one request ID for the proven remainder of the same
    // public job. The queue resolves it even after the continuation finishes.
    const sharedContinuations = await Promise.all(continuations.map(async (continuation) => {
      if (!continuation.sourceJobId) return continuation;
      const taskId = `preview-remainder:${createHash("sha256").update(continuation.sourceJobId).digest("hex")}`;
      return { ...continuation, taskId, existing: await getJob(ops, taskId) };
    }));
    const fastJobs = [...new Map([...(await Promise.all(waitingOn.map((id) => getJob(ops, id)))).filter(Boolean), ...observedFast]
      .map((job) => [job.id, job])).values()];
    const followUp = await live(async (client, run) => {
      const previous = run.outcome?.followUp;
      const at = now();
      if (previous) {
        if (previous.finishedAt || (!continuations.length && !admittedProducts.length) || +at >= Date.parse(previous.deadline)) return previous;
        const { products } = await readScope(client, workspaceId, run, asOf(), admittedProducts);
        const next = planResearch(products, sharedContinuations, fastJobs, +at, limits, previous, admittedProducts);
        if (next.research.length === previous.research.length && next.productIds.length === previous.productIds?.length) return previous;
        const plan = { ...previous, ...next };
        await saveFollowUp(client, plan);
        return plan;
      }
      if (at - run.receivedAt < limits.fastStageMs) {
        const hasCard = hasVisibleCard ? await hasVisibleCard(client, run)
          : (await readReleaseRow(client, workspaceId))?.content.competitors.some(({ cards }) => cards.length);
        if (!hasCard) return null;
      }
      const { products } = await readScope(client, workspaceId, run, asOf(), admittedProducts);
      const { rowCount } = await client.query("SELECT 1 FROM ws.sales_context WHERE workspace_id = $1", [workspaceId]);
      if (!rowCount) await saveSalesContext(client, salesContext(products.values().next().value));
      const plan = {
        key: randomUUID(), startedAt: at.toISOString(), expansion: {},
        deadline: budgetFor(limits, "background", { now: +at }).deadline,
        ...planResearch(products, sharedContinuations, fastJobs, +at, limits, undefined, admittedProducts),
      };
      await saveFollowUp(client, plan);
      return plan;
    }, { repeatableRead: true });
    if (!followUp) return { state: "fast_stage" };
    if (followUp.finishedAt) return { state: "finished", reason: followUp.reason };

    const pairs = await live(async (client, run) => {
      const { rows } = await client.query(`
        SELECT key, product_id AS "productId" FROM ws.competitor
        WHERE workspace_id = $1 AND kind = 'product' AND status = 'active' AND selection = 'main' ORDER BY key
      `, [workspaceId]);
      const release = await readReleaseRow(client, workspaceId);
      return rows.filter(({ key }) => !Object.hasOwn(followUp.expansion, key)).map((pair) => ({
        competitor: { ...pair, kind: "product" },
        ready: +now() >= +run.receivedAt + limits.fastStageMs
          || release?.content.competitors.some(({ key, cards }) => key === pair.key && cards.length),
      }));
    });
    let waitingForPair = false;
    for (const { competitor, ready } of pairs) {
      const state = ready || +now() >= Date.parse(followUp.deadline)
        ? await expandPair(deps, { workspaceId, competitor, followUp, call, now, limits, live, publish })
        : "waiting";
      if (state === "waiting") waitingForPair = true;
      else await live((client, run) => {
        const current = run.outcome.followUp;
        return saveFollowUp(client, { ...current, expansion: { ...current.expansion, [competitor.key]: state } });
      });
    }

    const linked = await live((client) => linkedQuestions(client, workspaceId));
    const jobs = [];
    let missedDeadline = false;
    for (const task of followUp.research) {
      let job = await getJob(ops, task.taskId);
      if (!job) {
        // The fast run or a pair question may have covered this in the meantime.
        const { rows } = await kb.query(`
          SELECT q.id FROM kb.question q JOIN kb.product p ON p.id = q.product_id
          WHERE q.product_id = $1 AND q.id = ANY($2) AND q.status = 'open'
            AND cardinality(q.checked) = 0 AND p.status = 'active'
          ORDER BY q.id
        `, [task.productId, task.questionIds.filter((id) => !linked.includes(id))]);
        if (rows.length) {
          await live(() => {});
          const at = now();
          if (Date.parse(task.budget.deadline) <= +at) missedDeadline = true;
          else job = await enqueueJob(ops, { ...task, questionIds: rows.map(({ id }) => id) }, { reason: "preview", now: at });
        }
      }
      if (job) jobs.push(job);
    }
    const { rows: gapJobs } = await ops.query(`
      SELECT DISTINCT ON (payload->'questionIds') * FROM ops.job
      WHERE kind = 'research' AND payload->>'mode' = 'question' AND payload->'questionIds' ?| $1
      ORDER BY payload->'questionIds', created_at DESC
    `, [linked]);
    jobs.push(...gapJobs.filter((job) => !jobs.some(({ id }) => id === job.id)));
    const watchedJobs = [...jobs, ...fastJobs];
    const at = +now();
    if (waitingForPair || (at < Date.parse(followUp.deadline)
        && (awaitingSelection || watchedJobs.some((job) => pending(job) && Date.parse(job.deadline) > at)))) {
      return { state: "waiting" };
    }

    return await live(async (client, run) => {
      const current = run.outcome.followUp;
      if (current.finishedAt) return { state: "finished", reason: current.reason };
      const remaining = await remainingChecklist(client, workspaceId, await readScope(client, workspaceId, run, asOf(), admittedProducts));
      const finishedAt = now().toISOString();
      const errors = watchedJobs.map((job) => job.error ?? job.result?.error).filter(Boolean);
      const expansions = Object.values(current.expansion);
      let reason = "done";
      if (missedDeadline || expansions.includes("deadline") || errors.includes("deadline_exceeded") || watchedJobs.some(pending)) reason = "deadline";
      else if (expansions.includes("budget_spent") || errors.some((code) => stopsForBudget.has(code))) reason = "budget_spent";
      else if (expansions.includes("failed") || watchedJobs.some((job) => job.status === "failed") || errors.length) reason = "failed";
      else if (!checklistComplete(remaining)) reason = "incomplete";
      const attempt = Math.max(0, ...(run.outcome.attempts ?? []).map(({ attempt }) => attempt)) + 1;
      const { attempts, completedAt } = markComplete(recordAttempt(run.outcome, {
        attempt, startedAt: current.startedAt, finishedAt, reason,
      }), { at: finishedAt, checklist: remaining });
      await saveFollowUp(client, { ...current, finishedAt, reason, remaining }, { attempts, completedAt });
      return { state: "finished", reason };
    }, { repeatableRead: true });
  } catch (error) {
    if (["follow_up_inactive", "workspace_unavailable"].includes(error.code)) return { state: "inactive" };
    throw error;
  }
}
