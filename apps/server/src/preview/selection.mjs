import { randomUUID } from "node:crypto";
import { withTransaction } from "../db/pool.mjs";
import { withWorkspace } from "../db/workspace.mjs";
import { PublicUrlError, verifyPublicUrl } from "../intake/public-url.mjs";
import { enqueueJob, getJob, renewClaim } from "../ops/jobs.mjs";
import { previewJobKey } from "../ops/preview-jobs.mjs";
import { canonicalProduct } from "../pair/request.mjs";
import { competitorKey } from "../pair/situations.mjs";
import { readProfileSnapshot } from "../profile/snapshot.mjs";
import { readReleaseRow } from "../release/read.mjs";
import { readPublicCandidates } from "./candidates.mjs";
import { salesContext, saveSalesContext } from "./context.mjs";
import { recordSelection } from "./timings.mjs";
import { buildFitInput, evaluateFit } from "./fit.mjs";
import { planFirstWave, quickQuestionIds } from "./plan.mjs";
import { rankAlternatives } from "./rank.mjs";
import { readPreviewRun } from "./store.mjs";

const pairLimit = 4;
const pending = (job) => job?.status === "queued" || job?.status === "running";
const factsOf = (snapshot) => snapshot.sections.flatMap(({ facts }) => facts);
const sameIdentifyTarget = (job, task) => job?.payload.mode === "identify" && job.payload.target.url === task.target.url;

async function liveRun(client, step, { lock = false, renew = null } = {}) {
  let run;
  if (lock) {
    const root = await client.query(`
      SELECT id FROM ws.workspace WHERE id = ws.current_workspace_id() AND kind = 'preview' FOR UPDATE
    `);
    if (!root.rowCount) return null;
    run = await readPreviewRun(client, { lock: true });
    if (run?.step !== step || !run.productId || !await renew()) return null;
  }
  // This statement must run after any lock wait. The preview time is the database clock.
  const live = await client.query(`
    SELECT 1 FROM ws.workspace WHERE id = ws.current_workspace_id()
      AND kind = 'preview' AND expires_at > clock_timestamp()
  `);
  if (!live.rowCount) return null;
  run ??= await readPreviewRun(client);
  return run?.step === step && run.productId ? run : null;
}

async function publicInputs(ws, sellerId, candidates, asOf) {
  return withTransaction(ws, async (db) => {
    await db.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const seller = await readProfileSnapshot(db, sellerId, asOf);
    const { rows: active } = await db.query("SELECT id FROM kb.product WHERE id = ANY($1) AND status = 'active'", [
      candidates.filter(({ productId, url }) => productId && url).map(({ productId }) => productId),
    ]);
    const snapshots = new Map();
    for (const { id } of active) snapshots.set(id, await readProfileSnapshot(db, id, asOf));
    const { rows: openQuestions } = await db.query(`
      SELECT id AS "questionId", product_id AS "productId", predicate, section, status, checked, last_attempt_at AS "lastAttemptAt"
      FROM kb.question WHERE product_id = ANY($1) AND status = 'open'
    `, [[sellerId, ...snapshots.keys()]]);
    return { seller, snapshots, openQuestions };
  });
}

function positive(fact) {
  return ["rule", "vendor_claim"].includes(fact.kind) && (fact.value.type !== "availability"
    || ["yes", "conditional"].includes(fact.value.state));
}

function hasBuyerAndJob(snapshot) {
  const facts = factsOf(snapshot).filter(positive);
  return facts.some(({ predicate }) => predicate === "product.buyer")
    && facts.some(({ predicate }) => ["product.job", "feature.action", "integration.action"].includes(predicate));
}

function assessRank(candidate, fit, seller, snapshot) {
  if (!fit) return candidate;
  const facts = new Map(factsOf(snapshot).map((fact) => [fact.versionId, fact]));
  const sellerFacts = new Map(factsOf(seller).map((fact) => [fact.versionId, fact]));
  const witnesses = [...(fit.witnesses?.buyer ?? []), ...(fit.witnesses?.job ?? [])]
    .map(({ side, versionId }) => (side === "candidate" ? facts : sellerFacts).get(versionId));
  // A full replacement cannot rely on a conditional action or a narrower buyer
  // scope with no matching constraint in the assumed lead context.
  const unrestricted = (fact) => fact && positive(fact) && Object.keys(fact.conditions).length === 0
    && fact.value.state !== "conditional";
  if (["direct", "indirect"].includes(fit.fit) && !witnesses.every(unrestricted)) {
    return { ...candidate, fit: { fit: "unclear" } };
  }
  const buyerScopes = new Set((fit.witnesses?.buyer ?? []).filter(({ side }) => side === "candidate")
    .map(({ versionId }) => facts.get(versionId)?.value.text).filter(Boolean));
  const limitTexts = Object.fromEntries([...facts.values()].map(({ versionId, vendorWording }) => [versionId, vendorWording]));
  return { ...candidate, fit, coverage: buyerScopes.size, limitTexts };
}

function fitEvidence(refs, snapshot) {
  const versions = new Set(refs.map(({ versionId }) => versionId));
  return factsOf(snapshot).filter(({ versionId }) => versions.has(versionId))
    .flatMap(({ evidence }) => evidence.map(({ evidenceId }) => evidenceId));
}

async function saveCompetitors(client, workspaceId, rank, seller, snapshots, fits) {
  const { rows } = await client.query(`
    SELECT c.id, c.key, c.kind, c.product_id, c.selection, c.status, cmp.state
    FROM ws.competitor c LEFT JOIN ws.comparison cmp
      ON (cmp.workspace_id, cmp.competitor_id) = (c.workspace_id, c.id)
    WHERE c.workspace_id = $1
  `, [workspaceId]);
  const { rows: active } = await client.query("SELECT id FROM kb.product WHERE id = ANY($1) AND status = 'active'", [
    [...snapshots.keys()],
  ]);
  const activeIds = new Set(active.map(({ id }) => id));
  const existing = new Map(rows.map((row) => [row.product_id ?? row.kind, row]));
  const suitable = rank.main.filter(({ productId }) => activeIds.has(productId));
  const eligible = suitable.filter(({ productId }) => existing.get(productId)?.state !== "not_ready");
  const work = eligible.slice(0, pairLimit);
  const desired = new Set(work.map(({ productId }) => productId));
  const release = await readReleaseRow(client, workspaceId);
  const published = new Map((release?.content.competitors ?? []).filter(({ cards }) => cards.length > 0)
    .map(({ key, productId }) => [productId, key]));
  const hasRelease = (id) => published.has(id) && published.get(id) === existing.get(id)?.key;
  // Keep a qualified incumbent until the new product has a first release.
  const main = new Set(work.filter(({ productId }) => hasRelease(productId)).map(({ productId }) => productId));
  for (const { productId } of eligible) {
    const previous = existing.get(productId);
    if (main.size < pairLimit && previous?.selection === "main" && previous.status === "active" && hasRelease(productId)) {
      main.add(productId);
    }
  }
  for (const { productId } of work) {
    if (main.size < pairLimit) main.add(productId);
  }

  const entries = [
    ...suitable.map((entry) => {
      const witnesses = fits.get(entry.productId).witnesses;
      const refs = [...witnesses.buyer, ...witnesses.job, ...witnesses.evidence];
      const evidenceIds = [...new Set([
        ...entry.evidenceIds,
        ...fitEvidence(refs.filter(({ side }) => side === "seller"), seller),
        ...fitEvidence(refs.filter(({ side }) => side === "candidate"), snapshots.get(entry.productId)),
      ])].sort();
      return { ...entry, kind: "product", reason: entry.why, evidenceIds };
    }),
    ...rank.reserve.filter(({ productId }) => activeIds.has(productId)).map((entry) => ({
      ...entry, kind: "product", reason: entry.when,
      evidenceIds: [...new Set(fitEvidence(entry.basis, snapshots.get(entry.productId)))].sort(),
    })),
    ...rank.objections,
  ];
  const taken = rows.map(({ key }) => key);
  const pairs = [];
  const retained = [];
  for (const entry of entries) {
    const row = existing.get(entry.productId ?? entry.kind);
    const id = row?.id ?? randomUUID();
    const key = row?.key ?? competitorKey(entry.key ?? entry.name, taken);
    taken.push(key);
    retained.push(id);
    const selection = entry.kind !== "product" || main.has(entry.productId) ? "main" : "reserve";
    await client.query(`
      INSERT INTO ws.competitor (workspace_id,id,key,kind,product_id,rank,selection,reason,evidence_ids,hypothesis,objection_context)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
      ON CONFLICT (workspace_id,id) DO UPDATE SET rank = EXCLUDED.rank, selection = EXCLUDED.selection,
        reason = EXCLUDED.reason, evidence_ids = EXCLUDED.evidence_ids, hypothesis = EXCLUDED.hypothesis,
        objection_context = EXCLUDED.objection_context, status = 'active'
    `, [workspaceId, id, key, entry.kind, entry.productId ?? null, entry.rank ?? null, selection,
      entry.reason ?? entry.objectionContext, entry.evidenceIds, entry.hypothesis, entry.objectionContext ?? null]);
    if (desired.has(entry.productId)) pairs.push({ key, kind: "product", productId: entry.productId });
  }
  await client.query(`
    UPDATE ws.competitor SET status = 'removed'
    WHERE workspace_id = $1 AND status = 'active' AND NOT id = ANY($2::text[])
  `, [workspaceId, retained]);
  return {
    pairs,
    skipped: suitable.filter(({ productId }) => existing.get(productId)?.state === "not_ready"),
    reserve: [
      ...suitable.filter(({ productId }) => !main.has(productId)).map(({ productId, name, url, why }) => ({
        productId, name, url, when: why, hypothesis: false,
      })),
      ...rank.reserve.filter(({ productId }) => !productId || activeIds.has(productId)),
    ],
  };
}

async function publicWork(ops, plan, { reserveRequest, rememberJob, canWork, rejectRequest, clock, lookup }) {
  const waiting = [];
  for (const { task, work, kind, name } of plan) {
    const exactIdentify = kind === "candidateIdentify";
    const requests = await reserveRequest(work, { kind, task, name });
    if (!requests) return null;
    for (const { taskId, task: reserved, rejected } of requests) {
      if (rejected) continue;
      let job = await getJob(ops, taskId);
      if (!job) {
        if (exactIdentify) {
          if (Date.parse(reserved.budget.deadline) <= +clock()) continue;
          const url = await verifyPublicUrl(reserved.target.url, { lookup }).catch((error) => {
            if (!(error instanceof PublicUrlError)) throw error;
            return null;
          });
          if (url !== reserved.target.url) {
            if (!await rejectRequest(taskId)) return null;
            continue;
          }
        }
        if (!await canWork()) return null;
        const now = clock();
        if (exactIdentify && Date.parse(reserved.budget.deadline) <= +now) continue;
        job = await enqueueJob(ops, { taskId, ...reserved }, { reason: "preview", now, exactIdentify });
      }
      if (exactIdentify && !sameIdentifyTarget(job, reserved)) continue;
      if (!await rememberJob(taskId, job.id)) return null;
      if (pending(job)) waiting.push(job.id);
    }
  }
  return [...new Set(waiting)];
}

export async function readSelectionWork(ops, requests) {
  return Promise.all(Object.entries(requests ?? {}).map(async ([requestId, entry]) => {
    const queued = await getJob(ops, requestId);
    const job = entry.kind === "candidateIdentify" && !sameIdentifyTarget(queued, entry.task) ? null : queued;
    const next = (await Promise.all((job?.result?.next ?? []).map((id) => getJob(ops, id)))).filter(Boolean);
    return { ...entry, requestId, job, next };
  }));
}

async function scheduleResearch(ops, planInput, candidates, request, { admitNew, observed, admittedProducts, followUp }) {
  const waiting = admitNew ? await publicWork(ops, planFirstWave(planInput), request) : [];
  if (!waiting) return null;
  const inFlight = new Set();
  const scheduled = new Set();
  let hasAddressWork = false;
  const initial = observed.filter(({ kind }) => kind === "candidateIdentify").flatMap(({ next }) => next);
  for (const { kind, job, next } of observed) {
    for (const active of [job, ...next].filter(pending)) {
      waiting.push(active.id);
      if (kind === "candidateIdentify") hasAddressWork = true;
      if (kind === "candidateIdentify" || kind === "candidateResearch") inFlight.add(active.id);
    }
  }
  const deadline = Date.parse(followUp?.deadline ?? "");
  const canContinue = !followUp?.finishedAt && !(deadline <= planInput.now);
  for (const candidate of candidates) {
    if (scheduled.size >= pairLimit) break;
    const { productId, identifyUrl, name } = candidate;
    if ((identifyUrl || hasAddressWork) && inFlight.size >= pairLimit) continue;
    if (identifyUrl ? !admitNew && !observed.some(({ kind, task }) =>
      kind === "candidateIdentify" && task.target.url === identifyUrl)
      : !admitNew && (!canContinue || !admittedProducts.has(productId))) continue;
    const underway = initial.filter((job) => job.payload.productId === productId
      && (pending(job) || job.error || job.result?.error));
    const plannedBackground = (followUp?.research ?? []).filter((task) => task.productId === productId);
    const openQuestions = planInput.openQuestions.filter((question) => question.productId === productId
      && !plannedBackground.some(({ questionIds }) => questionIds.includes(question.questionId))
      && !underway.some(({ payload }) => payload.sections?.includes(question.section)
        || payload.questionIds?.includes(question.questionId)));
    const plan = planFirstWave({
      ...planInput, candidates: [identifyUrl ? { url: identifyUrl } : candidate], needAlternatives: false, openQuestions,
    });
    for (const item of plan) {
      if (identifyUrl) item.name = name;
      else if (!admitNew && deadline < Date.parse(item.task.budget.deadline)) {
        item.task.budget.deadline = followUp.deadline;
      }
    }
    const jobs = await publicWork(ops, plan, request);
    if (!jobs) return null;
    waiting.push(...jobs);
    if (identifyUrl && jobs.length) hasAddressWork = true;
    for (const id of jobs) {
      inFlight.add(id);
      scheduled.add(id);
    }
  }
  return [...new Set(waiting)];
}

/**
 * Recompute one preview from public evidence. The caller supplies the trusted
 * workspace and step from the private job, and the guard for its live claim.
 * Call configuration is for the no-web fit stage. Public requests use only the
 * plan's ResearchTask fields, with opaque request IDs stable across retries.
 */
export async function selectPreview({ ws, ops }, { workspaceId, step, now, stillOwned, renew = stillOwned, call }, {
  limits, scheduleFast = true, continueAdmitted = false, lookup, clock = () => now, afterFit,
}) {
  const run = await withWorkspace(ws, workspaceId, (client) => liveRun(client, step));
  if (!run) return null;
  const canWork = async () => await stillOwned()
    && (await withWorkspace(ws, workspaceId, (client) => liveRun(client, step)))?.productId === run.productId;
  const save = async (write) => {
    if (!await stillOwned()) return null;
    return withWorkspace(ws, workspaceId, async (client) => {
      const current = await liveRun(client, step, { lock: true, renew });
      if (!current || current.productId !== run.productId) return null;
      return write(client, current);
    });
  };
  const asOf = now.toISOString().slice(0, 10);
  let sellerId;
  try {
    sellerId = await canonicalProduct(ws, run.productId, asOf);
  } catch (error) {
    if (!["product_closed", "product_unavailable"].includes(error.code)) throw error;
    const reason = error.code === "product_closed" ? "seller_closed" : "seller_unavailable";
    return save(async (client) => {
      await client.query(`
        UPDATE ws.competitor SET status = 'removed' WHERE workspace_id = ws.current_workspace_id() AND status = 'active'
      `);
      await recordSelection(client, workspaceId);
      return { pairs: [], reserve: [], decision: {
        changes: { state: "failed", stage: "selection_complete", reasons: [reason], awaitingJobIds: [] }, actions: [],
      } };
    });
  }
  const observed = await readSelectionWork(ops, run.outcome?.fastResearch);
  const admittedTargets = observed.filter(({ kind, name, job }) => kind === "candidateIdentify" && name && job)
    .map(({ task, name }) => ({ ...task.target, name }));
  const { candidates, events, objections, needAlternatives, admittedProducts = [] } =
    await readPublicCandidates(ws, sellerId, admittedTargets);
  const { seller, snapshots, openQuestions } = await publicInputs(ws, sellerId, candidates, asOf);
  const context = salesContext(seller);
  const fits = new Map();
  const ranked = [];
  const followUp = run.outcome?.followUp;
  const fitDeadline = Date.parse(followUp?.deadline ?? "");

  for (const candidate of candidates) {
    const snapshot = snapshots.get(candidate.productId);
    let fit;
    if (snapshot && context.leadTask && hasBuyerAndJob(seller) && hasBuyerAndJob(snapshot)) {
      const args = { seller, candidate: snapshot, job: context.leadTask };
      const { fingerprint } = buildFitInput(args);
      const previous = Object.hasOwn(run.outcome?.selectionFits ?? {}, candidate.productId)
        ? run.outcome.selectionFits[candidate.productId] : null;
      if (previous?.fingerprint === fingerprint) {
        fit = await evaluateFit({ ...args, previous });
      } else if (call && (scheduleFast || !followUp?.finishedAt) && !(fitDeadline <= +clock())) {
        if (!await canWork()) return null;
        fit = await evaluateFit({ ...args, call: { ...call, workspaceId } });
        // Keep each completed assessment before the next call so polling or a
        // later failed assessment can reuse the already checked response.
        const saved = await save(async (client) => {
          await client.query(`
            UPDATE ws.preview_run SET outcome = coalesce(outcome, '{}') || jsonb_build_object(
              'selectionFits', coalesce(outcome->'selectionFits', '{}') || jsonb_build_object($1::text, $2::jsonb)
            ) WHERE workspace_id = ws.current_workspace_id()
          `, [candidate.productId, JSON.stringify(fit)]);
          return true;
        });
        if (!saved) return null;
        await afterFit?.(fit.callId);
      }
    }
    const assessed = assessRank(candidate, fit, seller, snapshot);
    if (assessed.fit) fits.set(candidate.productId, assessed.fit);
    ranked.push(assessed);
  }
  const rank = rankAlternatives({ seller, candidates: ranked, events, objections });
  const selection = await save(async (client) => {
    await saveSalesContext(client, context);
    // An unresolved mention has no product to reference in ws.competitor.
    const hypotheses = rank.reserve.filter(({ productId }) => !productId);
    await client.query(`
      UPDATE ws.preview_run SET outcome = coalesce(outcome, '{}') || jsonb_build_object('selectionHypotheses', $1::jsonb)
      WHERE workspace_id = ws.current_workspace_id()
    `, [JSON.stringify(hypotheses)]);
    const result = await saveCompetitors(client, workspaceId, rank, seller, snapshots, fits);
    await recordSelection(client, workspaceId);
    return result;
  });
  if (!selection) return null;
  const { skipped, ...selected } = selection;

  const ready = new Set(selected.pairs.map(({ productId }) => productId));
  const researchCandidates = [...skipped, ...selected.pairs, ...ranked.filter(({ productId, fit }) => snapshots.has(productId)
    && !ready.has(productId) && (!fit || fit.fit === "unclear")),
  ...ranked.filter(({ identifyUrl }) => identifyUrl).sort((a, b) => a.identifyUrl < b.identifyUrl ? -1 : 1)];
  const planInput = {
    seller, needAlternatives: needAlternatives || selected.pairs.length < 3,
    openQuestions, startedAt: run.receivedAt.getTime(), now: now.getTime(), limits,
  };
  // Persist the random request ID before enqueueing, so retrying after a crash
  // finds the same public work without a public ID derived from the preview.
  const reserveRequest = (work, original) => save(async (client, current) => {
    const ids = current.outcome?.selectionResearchIds ?? {};
    const prefix = JSON.stringify([work]).slice(0, -1) + ",";
    const requests = Object.entries(ids).filter(([key]) => key.startsWith(prefix))
      .map(([key, taskId]) => {
        const [, questionIds] = JSON.parse(key);
        const task = current.outcome.fastResearch?.[taskId]?.task ?? {
          ...original.task, ...(original.task.questionIds && { questionIds }),
        };
        return { taskId, task, rejected: current.outcome.fastResearch?.[taskId]?.rejected };
      });
    const { task } = original;
    let newTask = task;
    if (requests.length) {
      if (!task.questionIds || !scheduleFast) return requests;
      const covered = new Set(requests.flatMap(({ task }) => task.questionIds ?? []));
      const questionIds = task.questionIds.filter((id) => !covered.has(id));
      if (!questionIds.length) return requests;
      newTask = { ...task, questionIds };
    }
    if (original.kind === "candidateIdentify") {
      if (!scheduleFast || Object.values(current.outcome?.fastResearch ?? {})
        .filter(({ kind }) => kind === "candidateIdentify").length >= pairLimit) return [];
    }
    const scope = JSON.stringify([work, newTask.questionIds ?? []]);
    const id = randomUUID();
    await client.query(`
      UPDATE ws.preview_run SET outcome = coalesce(outcome, '{}') || jsonb_build_object(
        'selectionResearchIds', coalesce(outcome->'selectionResearchIds', '{}') || jsonb_build_object($1::text, $2::text),
        'fastResearch', coalesce(outcome->'fastResearch', '{}') || jsonb_build_object($2::text, $3::jsonb)
      ) WHERE workspace_id = ws.current_workspace_id()
    `, [scope, id, JSON.stringify({ ...original, task: newTask })]);
    return [...requests, { taskId: id, task: newTask }];
  });
  const rememberJob = (requestId, jobId) => save((client) => client.query(`
    UPDATE ws.preview_run SET outcome = jsonb_set(outcome, ARRAY['fastResearch', $1, 'jobId'], to_jsonb($2::text))
    WHERE workspace_id = ws.current_workspace_id() AND outcome->'fastResearch' ? $1
  `, [requestId, jobId]));
  const rejectRequest = (requestId) => save((client) => client.query(`
    UPDATE ws.preview_run SET outcome = jsonb_set(outcome, ARRAY['fastResearch', $1, 'rejected'], 'true')
    WHERE workspace_id = ws.current_workspace_id()
  `, [requestId]));
  const previouslyWaiting = (await Promise.all(run.awaitingJobIds.map((id) => getJob(ops, id)))).filter(pending).map(({ id }) => id);
  const newlyWaiting = scheduleFast || continueAdmitted
    ? await scheduleResearch(ops, planInput, researchCandidates, { reserveRequest, rememberJob, canWork, rejectRequest, clock, lookup }, {
      admitNew: scheduleFast, observed, admittedProducts: new Set(admittedProducts), followUp,
    })
    : [];
  if (!newlyWaiting) return null;
  const awaitingJobIds = [...new Set([...newlyWaiting, ...previouslyWaiting])];

  return { ...selected, admittedProducts, decision: {
    changes: {
      productId: sellerId,
      state: selected.pairs.length ? "building" : awaitingJobIds.length ? "searching" : "partial",
      stage: awaitingJobIds.length ? "selection_research" : "selection_complete",
      awaitingJobIds,
      reasons: !awaitingJobIds.length && selected.pairs.length < 3 ? ["no_candidates"] : [],
    },
    actions: awaitingJobIds.length ? ["search"] : [],
  } };
}

// Task 15 consumes the pair keys from selectPreview. This handler only advances
// search and records the public jobs the preview still needs to follow.
export function selectionHandlers(deps, { limits, fitCall, lookup }) {
  return {
    search: {
      run: async (input) => {
        const empty = { changes: {}, actions: [] };
        if (!await input.stillOwned()) return empty;
        const { rows: [claim] } = await deps.ops.query(
          "SELECT id, attempts FROM ops.job WHERE kind = 'preview' AND idempotency_key = $1 AND status = 'running'",
          [previewJobKey(input.workspaceId, input.run.step, "search")],
        );
        if (!claim || !await input.stillOwned()) return empty;
        const call = fitCall?.(input);
        const renew = () => renewClaim(deps.ops, claim, { now: new Date() });
        const result = await selectPreview(deps, {
          ...input, step: input.run.step, call: call && { ...call, jobId: claim.id }, renew,
        }, { limits, lookup });
        return result?.decision ?? empty;
      },
      schedule: (run, now) => {
        const background = now - run.receivedAt >= limits.fastStageMs;
        return { priority: background ? "background" : "interactive", runAfter: new Date(now.getTime() + (background ? 5_000 : 1_000)) };
      },
    },
  };
}
