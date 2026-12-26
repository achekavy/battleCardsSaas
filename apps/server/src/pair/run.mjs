import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { withWorkspace } from "../db/workspace.mjs";
import { withTransaction } from "../db/pool.mjs";
import { lockProductFacts } from "../intake/changes.mjs";
import { ComparisonError } from "../materials/context.mjs";
import { loadMaterialStage, saveMaterialDraft, saveMaterialVerification } from "../materials/versions.mjs";
import { readProfileSnapshot } from "../profile/snapshot.mjs";
import { publishRelease } from "../release/publish.mjs";
import { readReleaseRow, releaseMaterials } from "../release/read.mjs";
import { cardSources, loadSourceHistory } from "../release/sources.mjs";
import { addressKey, verifyEvidence } from "../verify/evidence.mjs";
import { verifyDraft } from "../verify/verify.mjs";
import { checkCardFormat } from "../verify/format.mjs";
import { buildBrief } from "./brief.mjs";
import { buildPair, preparePair } from "./comparison.mjs";
import { factsOf } from "./conditions.mjs";
import { submitPairGaps } from "./gaps.mjs";
import { prepareComparison } from "./request.mjs";
import { buildVerified } from "./repair.mjs";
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
const fail = (code) => { throw new ComparisonError(code); };

function snapshotKey(snapshot) {
  return fingerprint({
    name: snapshot.name,
    versions: sorted(factsOf(snapshot).map(({ versionId }) => versionId)),
    events: snapshot.events.map(({ eventId, participants }) => [eventId, participants]).sort(),
  });
}

function verificationBases({ seller, competitor, brief, evidence, names, context, usage, outside = [], events }) {
  const versions = new Map([seller, competitor].filter(Boolean).flatMap((snapshot) =>
    factsOf(snapshot).map((fact) => [fact.versionId, {
      fact, productId: snapshot.productId, status: "active", effectiveFrom: fact.effectiveFrom, effectiveTo: fact.effectiveTo,
    }])));
  return {
    sellerProductId: seller.productId, competitorProductId: competitor?.productId,
    briefVersionIds: new Set(brief?.facts.map(({ versionId }) => versionId)),
    asOf: seller.asOf, names, context, usage, versions, otherNames: outside,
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
    draft.topicGaps.forEach(({ reason }, index) => texts.set(addressKey(rowKey, `s7.row:gap:${index}`), reason));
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
async function checkedStage({ ws, workspaceId, rootKey, build, basesFor, call, beforeCall }) {
  let sequence = 0;
  let current;
  const run = await buildVerified({
    async build({ errors }) {
      const stageKey = `${rootKey}:${++sequence}`;
      const cached = await withWorkspace(ws, workspaceId, (client) => loadMaterialStage(client, workspaceId, stageKey));
      if (cached) {
        current = { stageKey, ...cached };
        return current.artifact;
      }
      await beforeCall?.({ stageKey, phase: "build" });
      const artifact = await build((args) => call({
        ...args, input: errors ? { ...args.input, correction: errors } : args.input,
      }), randomUUID());
      const saved = await saveMaterialDraft(ws, workspaceId, stageKey, artifact);
      current = { stageKey, ...saved };
      return saved.artifact;
    },
    async verify(artifact) {
      if (current.verification) {
        return {
          result: current.verification,
          ...(current.verification.theses.some(({ verdict }) => verdict === "foreign") && { stopped: "foreign" }),
          ...(current.verification.formatErrors.includes("verification_failed") && { technical: "call_failed" }),
        };
      }
      await beforeCall?.({ stageKey: current.stageKey, phase: "verify" });
      const checked = await verifyDraft({ draft: artifact.draft, texts: reviewedTexts(artifact), bases: basesFor(artifact), call });
      current = { stageKey: current.stageKey, ...await saveMaterialVerification(ws, workspaceId, current.stageKey, checked.result) };
      return checked;
    },
    async recheck(remainder) {
      const keep = new Set(remainder.theses.map(({ materialKey, locator }) => addressKey(materialKey, locator)));
      const artifact = {
        ...current.artifact, draft: remainder,
        rows: remainder.document ? current.artifact.rows : [],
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
  if (!run.ok) fail(run.code ?? run.failure);
  return current;
}

function asBrief(material, seller, artifact = material.basis.artifact) {
  const supported = new Set(artifact.draft.theses.flatMap(({ claimVersionIds }) => claimVersionIds));
  return {
    versionId: material.id, asOf: seller.asOf, facts: factsOf(seller).filter(({ versionId }) => supported.has(versionId)), events: seller.events,
  };
}

// Omission by the model never removes a card. An explicit verified gap can
// retire a feature if the matched facts prove the same action and conditions.
function confirmedRemovals(old, materials, artifact, prepared) {
  const gaps = artifact.draft.topicGaps.filter(({ topic }, index) =>
    topic === "feature" && artifact.gapDetails?.[index]?.code === "no_difference");
  const replaceIds = new Set((artifact.draft.cards ?? []).map(({ id }) => id));
  const used = new Set(artifact.draft.theses.filter(({ materialKey }) => materialKey.startsWith("doc:"))
    .flatMap(({ claimVersionIds }) => claimVersionIds));
  const meaning = ({ predicate, subject, conditions, value }) => canonical({ predicate, subject, conditions, value });
  return (old?.cards ?? []).filter(({ id, versionId }) => {
    if (replaceIds.has(id)) return false;
    const { feature } = materials.get(versionId)?.content ?? {};
    if (!feature || !gaps.some((gap) => gap.feature === feature)) return false;
    const row = prepared.rows.find(({ section, key }) => section === 3 && key === feature);
    return row?.seller.length === 1 && row.competitor.length === 1
      && [...row.seller, ...row.competitor].every((fact) => fact.kind === "rule" && used.has(fact.versionId))
      && isDeepStrictEqual(meaning(row.seller[0]), meaning(row.competitor[0]));
  }).map(({ id }) => id);
}

async function loadPairEvidence(ws, workspaceId, seller, competitor) {
  const versionIds = [...factsOf(seller), ...factsOf(competitor)].map(({ versionId }) => versionId);
  const eventIds = sorted([...seller.events, ...competitor.events].map(({ eventId }) => eventId));
  return withWorkspace(ws, workspaceId, async (client) => {
    const history = await loadSourceHistory(client, { versionIds, eventIds });
    const { rows } = await client.query("SELECT id,quote,origin_key FROM kb.evidence WHERE id = ANY($1::text[])",
      [sorted(history.map(({ evidenceId }) => evidenceId))]);
    return { history, evidence: new Map(rows.map(({ id, quote, origin_key: originKey }) => [id, { quote, originKey }])) };
  }, { repeatableRead: true });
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

export async function runComparisons(deps, workspaceId, inputs, {
  operationKey, call, changeIds = [], questionBudget, now = () => new Date(), beforeCall, publish = (work) => work(),
} = {}) {
  if (!operationKey || typeof call !== "function" || !inputs.length) fail("invalid_comparison_operation");
  const { ws } = deps;
  const published = await withWorkspace(ws, workspaceId, async (client) => {
    const completed = await readReleaseRow(client, workspaceId, { operationKey });
    const current = await readReleaseRow(client, workspaceId);
    return {
      completed, current, materials: current ? await releaseMaterials(client, workspaceId, current.material_version_ids) : new Map(),
    };
  });
  if (published.completed) {
    if (published.completed.n !== published.current?.n) return { release: published.completed.content, changed: false, repeated: true };
    const versions = await withWorkspace(ws, workspaceId, (client) =>
      releaseMaterials(client, workspaceId, published.completed.material_version_ids));
    const stages = [...versions.values()].filter(({ basis }) => basis.artifact?.draft.competitorKey && basis.artifact.draft.topicGaps.length)
      .map(({ basis }) => basis.stageKey);
    const pending = await deliverQuestions(deps, workspaceId, stages, questionBudget, now());
    return { release: published.completed.content, changed: false, repeated: true, ...(pending.length && { questionsPending: pending.length }) };
  }
  const asOf = now().toISOString().slice(0, 10);
  const requests = [];
  for (const input of inputs) requests.push(await prepareComparison(ws, workspaceId, { ...input, asOf }));
  const seller = requests[0].sellerSnapshot;
  const sellerKey = snapshotKey(seller);
  const oldBrief = published.materials.get(published.current?.content.brief?.versionId);
  if (oldBrief?.basis.artifact?.inputKey !== sellerKey) {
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
  let brief;
  let briefId;
  if (oldBrief?.basis.artifact?.inputKey === sellerKey) {
    brief = asBrief(oldBrief, seller);
    briefId = oldBrief.id;
  } else {
    const names = { seller: seller.name };
    const stage = await checkedStage({
      ws, workspaceId, rootKey: fingerprint([operationKey, "brief", sellerKey]), call, beforeCall,
      async build(invoke, draftId) {
        const request = { snapshot: seller, sellerProductId: seller.productId, call: invoke, draftId, workspaceId };
        let result = await buildBrief({ ...request, current: oldBrief?.basis.artifact });
        if (result.unchanged) result = await buildBrief(request);
        if (oldBrief) {
          const sections = new Map(oldBrief.content.sections.map((section) => [section.n, section]));
          for (const section of result.draft.brief.sections) sections.set(section.n, section);
          result.draft.brief.sections = [...sections.values()].sort((a, b) => a.n - b.n);
          result.draft.theses = result.rows.flatMap(({ links }) => links);
        }
        return { ...result, inputKey: sellerKey, sellerName: seller.name, evidence: result.rows.flatMap(({ evidence }) => evidence) };
      },
      basesFor: (artifact) => verificationBases({ seller, names, evidence: artifact.evidence, events: seller.events }),
    });
    briefId = stage.versions.find(({ key }) => key === "brief").id;
    brief = asBrief({ id: briefId, basis: { artifact: stage.artifact } }, seller);
  }

  const successors = [];
  const gapStages = [];
  for (const { request, competitorSnapshot: competitor, context, volume } of requests) {
    const pairKey = request.competitor.key;
    const old = published.current?.content.competitors.find(({ key }) => key === pairKey);
    const oldDocument = published.materials.get(old?.documentVersionId);
    const rivalKey = snapshotKey(competitor);
    const inputKey = fingerprint([briefId, rivalKey, request.context, request.scope.document, request.scope.topics, request.scope.firstCardOnly]);
    if (!request.targets && oldDocument?.basis.artifact?.inputKey === inputKey) {
      if (oldDocument.basis.artifact.draft.topicGaps.length) gapStages.push(oldDocument.basis.stageKey);
      continue;
    }
    const source = await loadPairEvidence(ws, workspaceId, seller, competitor);
    const names = { seller: seller.name, competitor: competitor.name };
    const historicalSituations = await withWorkspace(ws, workspaceId, async (client) => {
      const { rows } = await client.query(`
        SELECT v.basis->'artifact'->'situations' AS situations FROM ws.material_version v JOIN ws.material m
          ON (m.workspace_id,m.id) = (v.workspace_id,v.material_id)
        WHERE v.workspace_id = $1 AND m.kind = 'document' AND m.key = $2 AND v.status = 'published' ORDER BY v.n
      `, [workspaceId, pairKey]);
      return [...new Map(rows.flatMap(({ situations }) => situations ?? []).map((entry) => [entry.key, entry])).values()];
    });
    const prepared = preparePair({ request, brief, competitor, sellerName: seller.name, history: historicalSituations, evidence: source.evidence });
    const stage = await checkedStage({
      ws, workspaceId, rootKey: fingerprint([operationKey, pairKey, inputKey, request.targets ?? null]), call, beforeCall,
      async build(invoke, draftId) {
        const result = await buildPair({
          prepared, call: invoke, draftId, workspaceId, current: oldDocument?.basis.artifact,
          sourcesOf: (links, chosen) => cardSources({ links, chosen, history: source.history, asOf: now().toISOString() }),
        });
        const assumption = result.draft.theses.find(({ locator }) => locator === "s1.row:assumption");
        if (assumption) {
          result.evidence.push({
            materialKey: assumption.materialKey, locator: assumption.locator,
            evidenceIds: sorted(source.history.filter(({ basis }) => assumption.claimVersionIds.includes(basis)).map(({ evidenceId }) => evidenceId)),
          });
        }
        return { ...result, inputKey, sellerName: seller.name };
      },
      basesFor: (artifact) => verificationBases({
        seller, competitor, brief, names, context, usage: volume, evidence: artifact.evidence,
        outside: prepared.outsideNames, events: [...seller.events, ...competitor.events]
          .filter(({ eventId }) => prepared.events.some((event) => event.eventId === eventId)),
      }),
    });
    const { draft, gapDetails } = stage.artifact;
    const doc = stage.versions.find(({ key }) => key === `doc:${pairKey}`);
    const cards = stage.versions.filter(({ key }) => key.startsWith(`${pairKey}.`)).map(({ key, id }) => ({ id: key, versionId: id }));
    const state = pairState({
      current: (old?.cards ?? []).map((entry) => ({ ...entry, topic: entry.id.split(".")[1] })),
      changes: {
        cards: cards.map((entry) => ({ ...entry, topic: entry.id.split(".")[1] })),
        removed: confirmedRemovals(old, published.materials, stage.artifact, prepared),
      },
      gaps: draft.topicGaps.map((gap, index) => ({ ...gap, explanation: gap.reason, code: gapDetails?.[index]?.code ?? "unproven" })),
    });
    successors.push({
      key: pairKey, name: competitor.name, productId: competitor.productId,
      ...((doc || old?.documentVersionId) && { documentVersionId: doc?.id ?? old.documentVersionId }),
      cards: state.cards.map(({ id, versionId }) => ({ id, versionId })),
      state: state.state, ...(state.state === "not_ready" && { reason: draft.notReadyReason ?? state.reason }),
    });
    if (draft.topicGaps.length) gapStages.push(stage.stageKey);
  }

  for (const stageKey of gapStages) {
    await submitPairGaps(deps, workspaceId, stageKey, { now: now() });
  }
  const result = await publish(() => withTransaction(deps.kb, async (client) => {
    await lockProductFacts(client, [
      seller.productId, ...requests.map(({ competitorSnapshot }) => competitorSnapshot.productId),
      ...(published.current?.content.competitors.map(({ productId }) => productId) ?? []),
    ]);
    return publishRelease(ws, workspaceId, {
      operationKey, expectedReleaseN: published.current?.n ?? 0, briefVersionId: briefId,
      competitors: successors, reason: changeIds.length ? "fact_change" : "initial", changeIds, now: now(),
      async checkInputs(client) {
        const latestSeller = await readProfileSnapshot(client, seller.productId, asOf);
        if (snapshotKey(latestSeller) !== sellerKey) fail("inputs_changed");
        for (const { request, competitorId, competitorSnapshot } of requests) {
          const latest = await readProfileSnapshot(client, competitorSnapshot.productId, asOf);
          if (snapshotKey(latest) !== snapshotKey(competitorSnapshot)) fail("inputs_changed");
          const { rows: [current] } = await client.query(
            "SELECT context FROM ws.comparison WHERE workspace_id = $1 AND competitor_id = $2", [workspaceId, competitorId],
          );
          if (!isDeepStrictEqual(current?.context, request.context)) fail("inputs_changed");
        }
      },
    });
  }));
  const pending = await deliverQuestions(deps, workspaceId, gapStages, questionBudget, now());
  return { ...result, ...(pending.length && { questionsPending: pending.length }) };
}
