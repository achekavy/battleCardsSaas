import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { withWorkspace } from "../db/workspace.mjs";
import { lookupTerm } from "../catalog/catalog.mjs";
import { withTransaction } from "../db/pool.mjs";
import { lockProductFacts } from "../intake/changes.mjs";
import { ComparisonError, withComparisonWorkspace } from "../materials/context.mjs";
import { loadMaterialStage, loadStageFailure, saveMaterialDraft, saveMaterialVerification, saveStageFailure } from "../materials/versions.mjs";
import { readProfileSnapshot } from "../profile/snapshot.mjs";
import { publishRelease } from "../release/publish.mjs";
import { readReleaseRow, releaseMaterials } from "../release/read.mjs";
import { cardSources, loadSourceHistory } from "../release/sources.mjs";
import { addressKey, verifyEvidence } from "../verify/evidence.mjs";
import { beginPairAttempt, finishPairAttempt } from "../ops/pair-attempts.mjs";
import { verifyDraft } from "../verify/verify.mjs";
import { checkCardFormat } from "../verify/format.mjs";
import { buildBrief } from "./brief.mjs";
import { buildPair, documentWithout, preparePair, repairPair } from "./comparison.mjs";
import { factsOf } from "./conditions.mjs";
import { submitPairGaps } from "./gaps.mjs";
import { prepareComparison } from "./request.mjs";
import { buildVerified, failedPlaces, isPairContentError, refusedPlaces, UNPROVEN_REASON } from "./repair.mjs";
import { PairCallError } from "./messages.mjs";
import { pairState } from "./readiness.mjs";

const sorted = (values) => [...new Set(values)].sort();
function canonical(input) {
  if (Array.isArray(input)) return input.map(canonical);
  if (input && typeof input === "object") {
    return Object.fromEntries(Object.keys(input).sort().map((key) => [key, canonical(input[key])]));
  }
  return input;
}
const fingerprint = (input) => createHash("sha256").update(JSON.stringify(canonical(input))).digest("hex");
const fail = (code, cause) => { throw Object.assign(new ComparisonError(code), cause && { cause }); };
// A bad answer costs only its own pair. A "foreign" verdict is about access to data
// and stops the whole operation, like any technical failure.
const PAIR_ONLY_FAILURES = new Set(["refusal", "max_tokens", "schema_error", "invalid_response", "unexpected_stop_reason", "foreign_text", "assumption_unproven"]);

function snapshotKey(snapshot) {
  return fingerprint({
    name: snapshot.name,
    versions: sorted(factsOf(snapshot).map(({ versionId }) => versionId)),
    events: snapshot.events.map(({ eventId, participants }) => [eventId, participants]).sort(),
  });
}

const linkHolds = ({ claim_version_ids: versions, event_ids: events }, known) => [...versions, ...events].every((id) => known.has(id));

function verificationBases({ seller, competitor, brief, evidence, names, context, usage, outside = [], events, eventEvidence, planNames }) {
  const versions = new Map([seller, competitor].filter(Boolean).flatMap((snapshot) =>
    factsOf(snapshot).map((fact) => [fact.versionId, {
      fact, productId: snapshot.productId, status: "active", effectiveFrom: fact.effectiveFrom, effectiveTo: fact.effectiveTo,
    }])));
  return {
    sellerProductId: seller.productId, competitorProductId: competitor?.productId,
    briefVersionIds: new Set(brief?.facts.map(({ versionId }) => versionId)),
    asOf: seller.asOf, names, context, usage, versions, otherNames: outside,
    planNames, plans: new Set(planNames?.values()), eventEvidence,
    events: new Map((events ?? []).map((event) => [event.eventId, { ...event, usable: true }])),
    evidence: new Map(evidence.map(({ materialKey, locator, evidenceIds }) => [addressKey(materialKey, locator), evidenceIds])),
  };
}

function reviewedTexts(artifact) {
  const { draft, rows = [], gaps = [] } = artifact;
  const rowKey = draft.competitorKey ? `doc:${draft.competitorKey}` : "brief";
  const texts = new Map(rows.map(({ locator, text }) => [addressKey(rowKey, locator), text]));
  if (draft.brief) {
    gaps.forEach(({ section, explanation }, index) => texts.set(addressKey(rowKey, `s${section}.row:gap:${index}`), explanation));
  } else {
    // The fixed words the code writes after a refusal claim nothing and need no paid check.
    draft.topicGaps.forEach(({ reason }, index) => reason !== UNPROVEN_REASON && texts.set(addressKey(rowKey, `s7.row:gap:${index}`), reason));
    if (draft.notReadyReason) texts.set(addressKey(rowKey, "s7.row:readiness"), draft.notReadyReason);
    const assumption = draft.theses.find(({ locator }) => locator === "s1.row:assumption");
    if (assumption) texts.set(addressKey(rowKey, assumption.locator), assumption.assumption);
  }
  for (const card of draft.cards ?? []) {
    texts.set(addressKey(card.id, "title"), card.title);
    card.leadSays.forEach((line, index) => texts.set(addressKey(card.id, `leadSays[${index}]`), line));
    texts.set(addressKey(card.id, "say"), card.say);
    card.points.forEach((line, index) => texts.set(addressKey(card.id, `points[${index}]`), line));
    texts.set(addressKey(card.id, "ask"), card.ask);
  }
  return texts;
}

// Store the output before the paid verification, then store its verdict before
// publishing. A resumed stage only calls the model for the missing half.
// without(artifact, draft, droppedRows) assembles the document again without refused rows.
async function checkedStage({ deps, workspaceId, operationKey, rootKey, build, without, basesFor, call, beforeCall, lead, now, lane = "", rememberFailures = false }) {
  const { ws, ops } = deps;
  let sequence = 0;
  let current;
  const load = (key) => withWorkspace(ws, workspaceId, (client) => loadMaterialStage(client, workspaceId, key));
  async function guarded(stageKey, phase, complete, work) {
    const begin = () => beginPairAttempt(deps, workspaceId, operationKey, stageKey, phase, now(), lane);
    let id = await begin();
    let sent = false;
    let clear = true;
    let received = false;
    let recordedFailure = false;
    async function keepFailure(code) {
      clear = false;
      try {
        await saveStageFailure(ws, workspaceId, stageKey, phase, code);
        clear = true;
      } catch (error) {
        // Usage already has its receipt. A late result cannot be retried after expiry.
        if (error.code === "workspace_unavailable") clear = true;
        throw error;
      }
    }
    const invoke = async (args) => {
      // Another part of a long check: the part before it has its receipt, so a stop
      // here leaves nothing unresolved, that part is only asked again.
      clear = true;
      if (lane) await withComparisonWorkspace(ws, workspaceId, () => {}, { repeatableRead: false });
      await beforeCall?.({ stageKey, phase });
      if (sent) {
        // Every part is a call of its own, with its own mark and receipt.
        await finishPairAttempt(ops, workspaceId, id);
        id = await begin();
      }
      sent = true;
      clear = false;
      received = false;
      try {
        const value = await call({ ...args, createCallId: () => id });
        received = true;
        return value;
      } catch (error) {
        clear = error instanceof PairCallError && (!error.callId || Boolean(error.record));
        recordedFailure = error instanceof PairCallError && Boolean(error.record);
        throw error;
      }
    };
    try {
      const saved = await load(stageKey);
      if (complete(saved)) return { saved };
      if (rememberFailures) {
        const code = await withWorkspace(ws, workspaceId, (client) => loadStageFailure(client, workspaceId, stageKey, phase));
        if (code) fail(code);
      }
      const outcome = await work(invoke);
      if (outcome.saved) clear = true;
      if (rememberFailures && outcome.checked?.technical && (received || recordedFailure)) {
        await keepFailure(outcome.checked.technical);
      }
      return outcome;
    } catch (error) {
      if (received && isPairContentError(error)) clear = true;
      if ((received || recordedFailure) && error.code === "workspace_unavailable") {
        clear = true;
      } else if (rememberFailures && (recordedFailure || (received && (isPairContentError(error) || error.code === "foreign_text")))) {
        await keepFailure(error.code ?? "schema_error");
      }
      throw error;
    } finally {
      if (clear) await finishPairAttempt(ops, workspaceId, id);
    }
  }
  const run = await buildVerified({
    async build({ errors, previous, verification, problems }) {
      const stageKey = `${rootKey}:${++sequence}`;
      const cached = await load(stageKey);
      const { saved } = cached ? { saved: cached } : await guarded(stageKey, "build", Boolean, async (invoke) => {
        const correction = errors && { ...errors, places: previous ? refusedPlaces(errors, reviewedTexts(previous), problems) : [] };
        const artifact = await build((args) => invoke({
          ...args, input: errors ? { ...args.input, correction } : args.input,
        }), randomUUID(), previous && { previous, places: failedPlaces(previous, verification, { slips: false }) });
        return { saved: await saveMaterialDraft(ws, workspaceId, stageKey, artifact) };
      });
      current = { stageKey, ...saved };
      return saved.artifact;
    },
    async verify(artifact, first) {
      const stageKey = current.stageKey;
      const { saved, checked } = current.verification ? { saved: current } : await guarded(
        stageKey, "verify", (stage) => Boolean(stage?.verification), async (invoke) => {
          const result = await verifyDraft({
            draft: artifact.draft, texts: reviewedTexts(artifact), bases: basesFor(artifact), call: invoke, lead,
            ...(first && { earlier: {
              draft: first.candidate.draft, texts: reviewedTexts(first.candidate), bases: basesFor(first.candidate), result: first.result,
            } }),
          });
          if (result.technical) return { checked: result };
          return { checked: result, saved: await saveMaterialVerification(ws, workspaceId, stageKey, result.result) };
        },
      );
      if (saved) current = { stageKey, ...saved };
      return checked ?? {
        result: current.verification,
        ...(current.verification.theses.some(({ verdict }) => verdict === "foreign") && { stopped: "foreign" }),
      };
    },
    async recheck(stripped, { droppedRows }) {
      const kept = droppedRows.length || !isDeepStrictEqual(stripped.topicGaps, current.artifact.draft.topicGaps)
        ? stripped.document && without?.(current.artifact, stripped, droppedRows) : null;
      const remainder = kept ? { ...stripped, document: kept.document } : stripped;
      const keep = new Set(remainder.theses.map(({ materialKey, locator }) => addressKey(materialKey, locator)));
      const artifact = {
        ...current.artifact, draft: remainder,
        rows: kept?.rows ?? (remainder.document ? current.artifact.rows : []),
        evidence: current.artifact.evidence.filter(({ materialKey, locator }) => keep.has(addressKey(materialKey, locator))),
      };
      const theses = verifyEvidence(remainder, { ...basesFor(artifact), texts: reviewedTexts(artifact) });
      const { formatErrors } = checkCardFormat(remainder.competitorKey, remainder.cards ?? []);
      const result = { draftId: remainder.draftId, theses, formatErrors, pass: !formatErrors.length && theses.every(({ verdict }) => verdict === "supported") };
      const stageKey = `${rootKey}:remainder`;
      await saveMaterialDraft(ws, workspaceId, stageKey, artifact);
      current = { stageKey, ...await saveMaterialVerification(ws, workspaceId, stageKey, result) };
      return { result };
    },
  });
  if (run.ok) return current;
  // Two content failures: there is no text to release, but the operation goes on.
  if (run.failure === "unproven") return { unproven: true };
  return fail(run.code ?? run.failure, run.cause);
}

// The pair knows only what the brief's text rests on: its facts and its stories.
function asBrief(versionId, seller, artifact) {
  const supported = new Set(artifact.draft.theses.flatMap(({ claimVersionIds }) => claimVersionIds));
  const told = new Set(artifact.draft.theses.flatMap(({ eventIds = [] }) => eventIds));
  return {
    versionId, asOf: seller.asOf, facts: factsOf(seller).filter(({ versionId: id }) => supported.has(id)),
    events: seller.events.filter(({ eventId }) => told.has(eventId)),
  };
}

// The comparison row a situation is about: [profile section, row key].
function rowOfSituation(situation) {
  const at = situation?.indexOf(":") ?? -1;
  const topic = situation?.slice(0, at);
  const subject = situation?.slice(at + 1);
  if (topic === "feature") return [3, subject];
  if (topic === "integrations") return [4, subject];
  if (topic === "security") return [5, subject.replace(/^document=/, "")];
  if (topic === "implementation") return [6, subject];
  if (topic === "support") return [7, subject.startsWith("channel=") ? `support.channel:${subject.slice(8)}` : subject];
  return null;
}

// Omission by the model never removes a card. A verified gap can retire one
// if the matched facts prove the same action and conditions on both sides.
function confirmedRemovals(old, artifact, prepared, situations) {
  const gaps = artifact.draft.topicGaps.filter((_, index) => artifact.gapDetails?.[index]?.code === "no_difference");
  const replaceIds = new Set((artifact.draft.cards ?? []).map(({ id }) => id));
  const used = new Set(artifact.draft.theses.filter(({ materialKey }) => materialKey.startsWith("doc:"))
    .flatMap(({ claimVersionIds }) => claimVersionIds));
  const meaning = ({ predicate, subject, conditions, value }) => canonical({ predicate, subject, conditions, value });
  return (old?.cards ?? []).filter(({ id }) => {
    if (replaceIds.has(id)) return false;
    const [section, key] = rowOfSituation(situations.get(id)) ?? [];
    const topic = id.split(".")[1];
    if (!gaps.some((gap) => gap.topic === topic && (topic !== "feature" || gap.feature === key))) return false;
    const row = prepared.rows.find((entry) => entry.section === section && entry.key === key);
    return row?.seller.length === 1 && row.competitor.length === 1
      && [...row.seller, ...row.competitor].every((fact) => fact.kind === "rule" && used.has(fact.versionId))
      && isDeepStrictEqual(meaning(row.seller[0]), meaning(row.competitor[0]));
  }).map(({ id }) => id);
}

// Products a text about this pair must never name: other participants of the
// stories and the other competitors of the workspace, with their former names.
// A CRM named as an integration is not a rival.
async function namesOutsidePair(client, workspaceId, pair, participants) {
  const { rows } = await client.query(`
    SELECT p.id, p.name, n.name AS other FROM kb.product p LEFT JOIN kb.product_name n ON n.product_id = p.id
    WHERE p.id = ANY($2::text[])
      OR p.id IN (SELECT product_id FROM ws.competitor WHERE workspace_id = $1 AND product_id IS NOT NULL)
  `, [workspaceId, [...pair, ...participants]]);
  const own = new Set(rows.filter(({ id }) => pair.includes(id)).flatMap(({ name, other }) => [name, other]));
  return sorted(rows.filter(({ id }) => !pair.includes(id)).flatMap(({ name, other }) => [name, other]))
    .filter((name) => name && !own.has(name) && !lookupTerm("system", name));
}

async function loadPairEvidence(ws, workspaceId, seller, competitor) {
  const versionIds = [...factsOf(seller), ...factsOf(competitor)].map(({ versionId }) => versionId);
  const eventIds = sorted([...seller.events, ...competitor.events].map(({ eventId }) => eventId));
  return withWorkspace(ws, workspaceId, async (client) => {
    const history = await loadSourceHistory(client, { versionIds, eventIds });
    const { rows } = await client.query("SELECT id,quote,origin_key FROM kb.evidence WHERE id = ANY($1::text[])",
      [sorted(history.map(({ evidenceId }) => evidenceId))]);
    const pair = [seller.productId, competitor.productId];
    const participants = [...seller.events, ...competitor.events].flatMap((event) => event.participants.map(({ productId }) => productId)).filter(Boolean);
    return { otherNames: await namesOutsidePair(client, workspaceId, pair, participants), history, evidence: new Map(rows.map(({ id, quote, origin_key: originKey }) => [id, { quote, originKey }])) };
  }, { repeatableRead: true });
}

async function loadEventQuotes(ws, workspaceId, events) {
  const ids = sorted(events.flatMap(({ evidenceIds }) => evidenceIds));
  if (!ids.length) return new Map();
  return withWorkspace(ws, workspaceId, async (client) => {
    const { rows } = await client.query("SELECT id, quote FROM kb.evidence WHERE id = ANY($1::text[])", [ids]);
    return new Map(rows.map(({ id, quote }) => [id, quote]));
  });
}

async function deliverQuestions(deps, workspaceId, stageKeys, budget, now) {
  const pending = [];
  if (!budget) return pending;
  for (const stageKey of sorted(stageKeys)) {
    try {
      await submitPairGaps(deps, workspaceId, stageKey, { budget, now });
    } catch {
      pending.push(stageKey);
    }
  }
  return pending;
}

async function writeBrief({
  deps, workspaceId, seller, sellerKey, planNames, operationKey, now, beforeCall, call, preview, first, rememberFailures = first,
}, previous, required = []) {
  const { ws } = deps;
  const names = { seller: seller.name };
  const eventEvidence = await loadEventQuotes(ws, workspaceId, seller.events);
  const stage = await checkedStage({
    deps, workspaceId, operationKey, now,
    rootKey: fingerprint(first
      ? ["preview-first-brief", seller.productId, sellerKey, previous?.id, required]
      : [operationKey, "brief", sellerKey, ...required]), beforeCall,
    lane: preview ? "brief" : "", rememberFailures,
    call: (args) => call({ ...args, productId: seller.productId }),
    async build(invoke, draftId) {
      const request = { snapshot: seller, sellerProductId: seller.productId, call: invoke, draftId, workspaceId, planNames };
      let result = await buildBrief({ ...request, current: previous?.artifact, required });
      if (result.unchanged) result = await buildBrief(request);
      if (previous) {
        const sections = new Map(previous.artifact.draft.brief.sections.map((section) => [section.n, section]));
        for (const section of result.draft.brief.sections) sections.set(section.n, section);
        result.draft.brief.sections = [...sections.values()].sort((a, b) => a.n - b.n);
        result.draft.theses = result.rows.flatMap(({ links }) => links);
      }
      return {
        ...result, inputKey: sellerKey, sellerName: seller.name, offered: sorted([...(previous?.artifact.offered ?? []), ...required]),
        evidence: result.rows.flatMap(({ evidence }) => evidence),
      };
    },
    basesFor: (artifact) => verificationBases({ seller, names, evidence: artifact.evidence, events: seller.events, eventEvidence, planNames }),
  });
  if (stage.unproven) fail("brief_unproven");
  return { id: stage.versions.find(({ key }) => key === "brief").id, artifact: stage.artifact };
}

const briefWork = new WeakMap();

export async function runPreviewBrief(deps, workspaceId, { seller, planNames }, { operationKey, call, now, beforeCall }) {
  const sellerKey = snapshotKey(seller);
  const published = await withWorkspace(deps.ws, workspaceId, async (client) => {
    const release = await readReleaseRow(client, workspaceId);
    const id = release?.content.brief?.versionId;
    return id && (await releaseMaterials(client, workspaceId, [id])).get(id);
  }, { repeatableRead: true });
  if (published) {
    const artifact = published.basis.artifact;
    if (artifact?.inputKey !== sellerKey || published.basis.sellerProductId !== seller.productId) fail("inputs_changed");
    return { id: published.id, artifact, sellerProductId: seller.productId };
  }
  if (!briefWork.has(deps.ws)) briefWork.set(deps.ws, new Map());
  const pending = briefWork.get(deps.ws);
  const key = fingerprint([workspaceId, seller.productId, sellerKey]);
  if (pending.has(key)) return pending.get(key);
  const work = writeBrief({
    deps, workspaceId, seller, sellerKey, planNames, operationKey, now, beforeCall, call, preview: true, first: true,
  }).then((brief) => ({ ...brief, sellerProductId: seller.productId }));
  pending.set(key, work);
  try {
    return await work;
  } finally {
    pending.delete(key);
  }
}

export async function runComparisons(deps, workspaceId, inputs, {
  operationKey, call, changeIds = [], questionBudget, now = () => new Date(), beforeCall, publish = (work) => work(), firstBrief,
  rememberPreviewFailures = false,
} = {}) {
  if (!operationKey || typeof call !== "function" || !inputs.length) fail("invalid_comparison_operation");
  const { ws } = deps;
  const withPublished = firstBrief ? withComparisonWorkspace : withWorkspace;
  const published = await withPublished(ws, workspaceId, async (client) => {
    const completed = await readReleaseRow(client, workspaceId, { operationKey });
    const current = await readReleaseRow(client, workspaceId);
    return {
      completed, current, materials: current ? await releaseMaterials(client, workspaceId, current.material_version_ids) : new Map(),
    };
  }, { repeatableRead: Boolean(firstBrief) });
  if (published.completed) {
    const stillCurrent = new Set(published.completed.material_version_ids);
    const stages = [...published.materials.values()].filter(({ id, basis }) => stillCurrent.has(id)
      && basis.artifact?.draft.competitorKey && basis.artifact.draft.topicGaps.length)
      .map(({ basis }) => basis.stageKey);
    const pending = await deliverQuestions(deps, workspaceId, stages, questionBudget, now());
    return { release: published.completed.content, changed: false, repeated: true, ...(pending.length && { questionsPending: pending.length }) };
  }
  const asOf = now().toISOString().slice(0, 10);
  const requests = [];
  for (const { rebuild, ...input } of inputs) {
    requests.push({ ...await prepareComparison(ws, workspaceId, { ...input, asOf }, { previewFirst: Boolean(firstBrief) }), rebuild });
  }
  const { sellerSnapshot: seller, preview } = requests[0];
  const rememberFailures = preview && Boolean(firstBrief || rememberPreviewFailures);
  const sellerKey = snapshotKey(seller);
  const oldBrief = published.materials.get(published.current?.content.brief?.versionId);
  if (firstBrief && (!preview || requests.length !== 1 || firstBrief.sellerProductId !== seller.productId
    || firstBrief.artifact.inputKey !== sellerKey || (oldBrief && oldBrief.basis.artifact?.inputKey !== sellerKey))) fail("inputs_changed");
  if (!firstBrief && oldBrief?.basis.artifact?.inputKey !== sellerKey) {
    const requested = new Set(requests.map(({ request }) => request.competitor.key));
    for (const pair of published.current?.content.competitors ?? []) {
      if (pair.productId && !requested.has(pair.key)) {
        requests.push(await prepareComparison(ws, workspaceId, {
          competitor: { key: pair.key, kind: "product", productId: pair.productId }, asOf,
        }));
      }
    }
  }
  if (requests.some(({ sellerSnapshot }) => snapshotKey(sellerSnapshot) !== sellerKey)) fail("inputs_changed");
  const planNames = new Map(requests.flatMap(({ planNames: names }) => [...names]));

  const saveBrief = (previous, required) => writeBrief({
    deps, workspaceId, seller, sellerKey, planNames, operationKey, now, beforeCall, call, preview, first: Boolean(firstBrief), rememberFailures,
  }, previous, required);
  let written = oldBrief && { id: oldBrief.id, artifact: oldBrief.basis.artifact };
  if (written?.artifact?.inputKey !== sellerKey) written = firstBrief ?? await saveBrief(written);
  let brief = asBrief(written.id, seller, written.artifact);

  // A fact the profile has and some pair needs goes into the brief first, once
  // for all pairs. If the model leaves it out again, the pair does without it.
  const required = sorted(requests.flatMap(({ request, competitorSnapshot: competitor, context }) =>
    preparePair({ request, brief, competitor, sellerName: seller.name, sellerSnapshot: seller, applicable: context }).needsBriefUpdate ?? []));
  const offeredBefore = new Set(written.artifact.offered ?? []);
  if (required.some((id) => !offeredBefore.has(id))) {
    written = await saveBrief(written, required);
    brief = asBrief(written.id, seller, written.artifact);
  }
  const briefId = written.id;
  const briefKey = fingerprint([sorted(brief.facts.map(({ versionId }) => versionId)), sorted(brief.events.map(({ eventId }) => eventId))]);

  const successors = [];
  const gapStages = [];
  const unproven = [];
  for (const { request: asked, competitorSnapshot: competitor, context, volume, rebuild } of requests) {
    const pairKey = asked.competitor.key;
    const old = published.current?.content.competitors.find(({ key }) => key === pairKey);
    const oldDocument = published.materials.get(old?.documentVersionId);
    const rivalKey = snapshotKey(competitor);
    const inputKey = fingerprint([briefKey, rivalKey, asked.context, asked.scope.document, asked.scope.topics, asked.scope.firstCardOnly]);
    if (!asked.targets && oldDocument?.basis.artifact?.inputKey === inputKey) {
      if (oldDocument.basis.artifact.draft.topicGaps.length) gapStages.push(oldDocument.basis.stageKey);
      continue;
    }
    const source = await loadPairEvidence(ws, workspaceId, seller, competitor);
    const names = { seller: seller.name, competitor: competitor.name };
    // A change rebuilds only its own places. Without a previous document there is nothing to keep.
    const previous = oldDocument?.basis.artifact;
    const partial = rebuild && previous?.draft.document && isDeepStrictEqual(previous.context, asked.context);
    const request = partial ? { ...asked, targets: rebuild.targets } : asked;
    const historicalSituations = await withWorkspace(ws, workspaceId, async (client) => {
      const { rows } = await client.query(`
        SELECT v.basis->'artifact'->'situations' AS situations FROM ws.material_version v JOIN ws.material m
          ON (m.workspace_id,m.id) = (v.workspace_id,v.material_id)
        WHERE v.workspace_id = $1 AND m.competitor_key = $2 AND v.basis ? 'artifact' AND v.status = 'published' ORDER BY v.created_at, v.n
      `, [workspaceId, pairKey]);
      return [...new Map(rows.flatMap(({ situations }) => situations ?? []).map((entry) => [entry.key, entry])).values()];
    });
    const prepared = preparePair({
      request, brief, competitor, sellerName: seller.name, sellerSnapshot: seller, briefFinal: true, applicable: context,
      history: historicalSituations, evidence: source.evidence, planNames, otherNames: source.otherNames,
      ...(partial && { reconsider: rebuild.reconsider, previousLocators: new Set(previous.rows.flatMap(({ locator, key }) => [locator, key])) }),
    });
    const stage = await checkedStage({
      deps, workspaceId, operationKey, now,
      lead: { task: request.context.leadTask, market: request.context.market, segment: request.context.segment, volume: request.context.volume, assumed: request.context.assumed },
      rootKey: fingerprint([firstBrief ? "preview-first-pair" : operationKey, pairKey, inputKey, request.targets ?? null, partial ? rebuild.reconsider : null]),
      beforeCall, lane: preview ? `pair:${pairKey}` : "", rememberFailures,
      call: (args) => call({ ...args, productId: competitor.productId }),
      without: (artifact, draft, droppedRows) => documentWithout({ prepared, artifact, draft, droppedRows }),
      async build(invoke, draftId, repair) {
        if (firstBrief && context.assumed && context.leadTask && !prepared.jobs.candidates.length) fail("assumption_unproven");
        const args = {
          prepared, call: invoke, draftId, workspaceId,
          sourcesOf: (links, chosen) => cardSources({ links, chosen, history: source.history, asOf: now().toISOString() }),
        };
        // A refusal that names its places is repaired there; otherwise the pair is written anew.
        const result = repair?.places ? await repairPair({ ...args, ...repair })
          : await buildPair({ ...args, current: partial ? previous : undefined });
        const assumption = result.draft.theses.find(({ locator }) => locator === "s1.row:assumption");
        if (assumption && !result.evidence.some(({ locator }) => locator === assumption.locator)) {
          result.evidence.push({
            materialKey: assumption.materialKey, locator: assumption.locator,
            evidenceIds: sorted(source.history.filter(({ basis }) => assumption.claimVersionIds.includes(basis)).map(({ evidenceId }) => evidenceId)),
          });
        }
        return { ...result, inputKey, sellerName: seller.name, context: request.context };
      },
      basesFor: (artifact) => verificationBases({
        seller, competitor, brief, names, context, usage: volume, evidence: artifact.evidence,
        planNames, outside: prepared.outsideNames, eventEvidence: new Map([...source.evidence].map(([id, { quote }]) => [id, quote])),
        events: [...seller.events, ...competitor.events]
          .filter(({ eventId }) => prepared.events.some((event) => event.eventId === eventId)),
      }),
    }).catch((error) => {
      if (!PAIR_ONLY_FAILURES.has(error.code) && !(firstBrief && error.code === "foreign")) throw error;
      return { unproven: true };
    });
    if (stage.unproven) {
      // Nothing of this pair could be proven. A new pair says so; a released one
      // keeps its last edition, and reading hides whatever lost its basis.
      unproven.push(pairKey);
      if (!old) {
        successors.push({
          key: pairKey, name: competitor.name, productId: competitor.productId, cards: [],
          state: "not_ready", reason: "No comparison could be proven against the current sources.",
        });
      }
      continue;
    }
    const { draft, gapDetails } = stage.artifact;
    const doc = stage.versions.find(({ key }) => key === `doc:${pairKey}`);
    const cards = stage.versions.filter(({ key }) => key.startsWith(`${pairKey}.`)).map(({ key, id }) => ({ id: key, versionId: id }));
    // A card not written again stays, unless one of its bases is no longer in force.
    const known = new Set([...brief.facts, ...factsOf(competitor)].map(({ versionId }) => versionId)
      .concat([...brief.events, ...competitor.events].map(({ eventId }) => eventId)));
    const outdated = (old?.cards ?? []).filter(({ versionId }) =>
      !published.materials.get(versionId)?.links.every((link) => linkHolds(link, known))).map(({ id }) => id);
    const situations = new Map([...historicalSituations, ...stage.artifact.situations].map(({ id, key }) => [id, key]));
    const state = pairState({
      current: (old?.cards ?? []).map((entry) => ({ ...entry, topic: entry.id.split(".")[1] })),
      changes: {
        cards: cards.map((entry) => ({ ...entry, topic: entry.id.split(".")[1] })),
        removed: [...outdated, ...confirmedRemovals(old, stage.artifact, prepared, situations)],
      },
      gaps: draft.topicGaps.map((gap, index) => ({ ...gap, explanation: gap.reason, code: gapDetails?.[index]?.code ?? "unproven" })),
    });
    const keptDocument = oldDocument?.links.every((link) => linkHolds(link, known)) && old.documentVersionId;
    successors.push({
      key: pairKey, name: competitor.name, productId: competitor.productId,
      ...((doc || keptDocument) && { documentVersionId: doc?.id ?? keptDocument }),
      cards: state.cards.map(({ id, versionId }) => ({ id, versionId })),
      state: state.state, ...(state.state === "not_ready" && { reason: draft.notReadyReason ?? state.reason }),
    });
    if (draft.topicGaps.length) gapStages.push(stage.stageKey);
  }

  const standingGaps = [];
  for (const stageKey of gapStages) {
    standingGaps.push(...(await submitPairGaps(deps, workspaceId, stageKey, { now: now() })).gapIds);
  }
  const result = await publish(() => withTransaction(deps.kb, async (client) => {
    await lockProductFacts(client, [
      seller.productId, ...requests.map(({ competitorSnapshot }) => competitorSnapshot.productId),
      ...(published.current?.content.competitors.map(({ productId }) => productId) ?? []),
    ]);
    const publishedAt = now();
    const releaseDay = publishedAt.toISOString().slice(0, 10);
    return publishRelease(ws, workspaceId, {
      operationKey, expectedReleaseN: published.current?.n ?? 0, briefVersionId: briefId,
      competitors: successors, standingGaps, reason: changeIds.length ? "fact_change" : "initial", changeIds, now: publishedAt,
      rebase: firstBrief && { key: requests[0].request.competitor.key, previous: published.current?.content },
      async checkInputs(client) {
        const latestSeller = await readProfileSnapshot(client, seller.productId, releaseDay);
        if (snapshotKey(latestSeller) !== sellerKey) fail("inputs_changed");
        for (const { request, competitorId, competitorSnapshot } of requests) {
          const latest = await readProfileSnapshot(client, competitorSnapshot.productId, releaseDay);
          if (snapshotKey(latest) !== snapshotKey(competitorSnapshot)) fail("inputs_changed");
          const { rows: [current] } = await client.query(`
            SELECT c.context, s.seller_product_id, s.assumed, s.lead_task, s.segment, s.market
            FROM ws.comparison c JOIN ws.sales_context s USING (workspace_id)
            WHERE c.workspace_id = $1 AND c.competitor_id = $2
          `, [workspaceId, competitorId]);
          if (!isDeepStrictEqual(current?.context, request.context)) fail("inputs_changed");
          if (firstBrief && (!current.assumed || current.seller_product_id !== seller.productId
            || (current.lead_task ?? undefined) !== request.context.leadTask
            || (current.segment ?? undefined) !== request.context.segment
            || (current.market ?? undefined) !== request.context.market)) fail("inputs_changed");
        }
      },
    });
  }));
  const pending = await deliverQuestions(deps, workspaceId, gapStages, questionBudget, now());
  return { ...result, ...(pending.length && { questionsPending: pending.length }), ...(unproven.length && { unproven }) };
}
