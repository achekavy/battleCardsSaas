// Build, verify, and exactly one repair. Nothing with pass=false is ever
// returned as verified. A foreign verdict or a technical failure stops at once;
// after a second content failure the unproven parts are removed, an explicit gap
// takes their place, and the remainder is checked again as a separate draft.

const BUDGET_CODES = new Set(["budget_exceeded", "usage_unknown"]);
// Slips of the answer itself: the one repair may fix them. A broken connection,
// a refusal or foreign text is not among them.
const CONTENT_CODES = new Set([
  "schema_error", "invalid_json", "wrong_section", "wrong_side", "support_outside_rows", "too_many_cards",
  "card_without_sources", "unknown_situation", "no_sources", "ambiguous_evidence", "version_without_evidence",
  "empty_field", "empty_part", "card_format",
]);
export const UNPROVEN_REASON = "The claim could not be proven against the current sources.";

export const isPairContentError = (error) => CONTENT_CODES.has(error.code) || error.name === "ModelResponseError";

// A pass is trusted only when it agrees with its own parts and names this draft.
export function passed(result, draft) {
  return result?.pass === true && result.draftId === draft?.draftId && result.formatErrors.length === 0
    && result.theses.every(({ verdict }) => verdict === "supported");
}

const materialKeys = (draft) => [
  ...(draft.brief ? ["brief"] : []),
  ...(draft.document && draft.competitorKey ? [`doc:${draft.competitorKey}`] : []),
  ...(draft.cards ?? []).map(({ id }) => id),
];

// Materials that failed: a thesis verdict other than supported, or a verify
// finding filed under formatErrors with the material address ("<key>|<locator>: …"
// or "<key> <locator>: editorial"). Card schema errors carry only an index; the
// code recheck of the remainder finds them again.
function failingMaterials(draft, verification) {
  const failing = new Set(verification.theses.filter(({ verdict }) => verdict !== "supported").map(({ materialKey }) => materialKey));
  for (const error of verification.formatErrors) {
    for (const key of materialKeys(draft)) if (error.startsWith(`${key}|`) || error.startsWith(`${key} `)) failing.add(key);
  }
  return failing;
}

// Findings about the answer of the verifier, not about the text: such an address is
// asked about once more, the text itself is not written again.
const VERIFIER_SLIPS = new Set(["missing_review", "fragment_not_in_text", "uncovered_link"]);

// Exact places a verification refused, and the cards that rest on a refused row.
// rows and situations come from the stored artifact. null — a finding names no
// place of the text (a card format error, a header written by code), so the pair
// can only be written or dropped as a whole.
export function failedPlaces(artifact, verification, { slips = true } = {}) {
  const { draft, rows, situations } = artifact;
  if (!draft.competitorKey || !rows || !situations) return null;
  const documentKey = `doc:${draft.competitorKey}`;
  const cardIds = new Set((draft.cards ?? []).map(({ id }) => id));
  const rowOf = new Map(rows.map(({ locator, key }) => [locator, key]));
  const locators = new Set();
  const rowKeys = new Set();
  const gaps = new Set();
  const cards = new Set();
  const places = [
    ...verification.theses.filter(({ verdict }) => verdict !== "supported").map(({ materialKey, locator }) => [materialKey, locator.split("@")[0]]),
  ];
  for (const error of verification.formatErrors) {
    const [, materialKey, locator, code] = /^([^\s|]+)[|\s](\S+): ([a-z_]+)$/.exec(error) ?? [];
    if (materialKey !== documentKey && !cardIds.has(materialKey)) return null;
    if (slips || !VERIFIER_SLIPS.has(code)) places.push([materialKey, locator]);
  }
  for (const [materialKey, locator] of places) {
    const gap = /^s7\.row:gap:(\d+)$/.exec(locator);
    if (cardIds.has(materialKey)) cards.add(materialKey);
    else if (materialKey === documentKey && rowOf.has(locator)) {
      locators.add(locator);
      rowKeys.add(rowOf.get(locator));
    } else if (materialKey === documentKey && gap && draft.topicGaps[gap[1]]) gaps.add(Number(gap[1]));
    else return null;
  }
  for (const { id, rowKeys: restsOn = [] } of situations) if (cardIds.has(id) && restsOn.some((key) => rowKeys.has(key))) cards.add(id);
  return { locators, rowKeys, gaps, cards };
}

// Errors handed to the repair build: addresses and codes only.
export function repairErrors(verification) {
  return {
    theses: verification.theses.filter(({ verdict }) => verdict !== "supported").map(({ materialKey, locator, verdict, note }) => ({ materialKey, locator, verdict, ...(note ? { problem: note } : {}) })),
    formatErrors: [...verification.formatErrors],
  };
}

// The refused words with the remark of the verifier: without them the repair is blind.
// The remark lives only in memory; after a restart the repair gets the words alone.
export function refusedPlaces(errors, texts, problems = new Map()) {
  const addresses = new Set([
    ...errors.theses.map(({ materialKey, locator }) => `${materialKey}|${locator.split("@")[0]}`),
    ...errors.formatErrors.map((error) => /^([^\s|]+)[|\s](\S+): /.exec(error)).filter(Boolean).map(([, materialKey, locator]) => `${materialKey}|${locator}`),
  ]);
  return [...texts].filter(([address]) => addresses.has(address)).map(([address, text]) => {
    const [materialKey, locator] = address.split("|");
    return { materialKey, locator, text, ...(problems.has(address) ? { remark: problems.get(address) } : {}) };
  });
}

// Remove what was refused: a card as a whole, a row of the document with every card
// that rests on it, the words of a gap. When the exact place is unknown, a failed
// document goes with every card. Removed cards become explained gaps. The remainder
// is a separate draft (new draftId) and is never "ready": a removed situation leaves
// an unproven answer. `droppedRows` lists the locators the caller takes out of the
// document; `failing` keys that stay unresolved (a failed brief cannot be cut into parts).
export function stripUnproven(draft, verification, artifact = {}) {
  const failing = failingMaterials(draft, verification);
  const documentKey = draft.competitorKey ? `doc:${draft.competitorKey}` : null;
  const exact = failedPlaces({ ...artifact, draft }, verification);
  const documentFailed = Boolean(documentKey && failing.has(documentKey) && !exact);
  const removed = (draft.cards ?? []).filter((card) => failing.has(card.id) || documentFailed || exact?.cards.has(card.id));
  const removedIds = new Set(removed.map(({ id }) => id));
  const droppedRows = [...(exact?.locators ?? [])];
  const gone = (materialKey) => removedIds.has(materialKey) || (documentFailed && materialKey === documentKey);
  const cutOut = ({ materialKey, locator }) => gone(materialKey) || (materialKey === documentKey && droppedRows.includes(locator.split("@")[0]));
  const remainder = {
    ...draft,
    draftId: `${draft.draftId}-remainder`,
    ...(draft.cards ? { cards: draft.cards.filter(({ id }) => !removedIds.has(id)) } : {}),
    theses: draft.theses.filter((link) => !cutOut(link)),
    topicGaps: [
      ...draft.topicGaps.map((gap, index) => (exact?.gaps.has(index) ? { ...gap, reason: UNPROVEN_REASON } : gap)),
      ...removed.map((card) => ({ topic: card.topic, ...(card.feature ? { feature: card.feature } : {}), reason: UNPROVEN_REASON, questionKeys: [] })),
    ],
  };
  if (documentFailed) delete remainder.document;
  const changed = removedIds.size > 0 || documentFailed || droppedRows.length > 0 || Boolean(exact?.gaps.size);
  if (changed) {
    delete remainder.notReadyReason;
    if ((remainder.cards ?? []).length === 0) Object.assign(remainder, { state: "not_ready", notReadyReason: UNPROVEN_REASON });
    else if (remainder.state === "ready") remainder.state = "partial";
  }
  const unresolved = [...failing].filter((key) => !gone(key) && !(exact && key === documentKey));
  return { remainder, removed: [...removedIds], documentRemoved: documentFailed, droppedRows, changed, unresolved };
}

// build({ errors, previous, verification, problems }) → { draft, ... };
// verify(candidate, earlier) → { result, problems?, technical?, stopped? }, where earlier is
// the first candidate with its verification: its settled places are not asked about again.
// recheck(remainder, { droppedRows }) → { result } runs the code checks again on the stripped
// draft (unchanged fragments keep their positive verdicts, new wording would need verify).
export async function buildVerified({ build, verify, recheck }) {
  const attempt = async (run) => {
    try {
      return { value: await run() };
    } catch (error) {
      if (BUDGET_CODES.has(error.code)) return { failure: "budget", code: error.code };
      if (error.code === "foreign_text") return { failure: "foreign", code: error.code };
      if (isPairContentError(error)) return { failure: "unproven", code: error.code ?? "schema_error", where: error.key ?? error.where ?? error.card ?? error.path };
      return { failure: "technical", code: error.code ?? "call_failed", cause: error };
    }
  };
  // verify reports a failed call (budget included) as `technical` instead of throwing.
  const stop = ({ stopped, technical }) => {
    if (stopped) return { ok: false, failure: stopped, code: stopped };
    if (technical) return { ok: false, failure: BUDGET_CODES.has(technical) ? "budget" : "technical", code: technical };
    return null;
  };

  let built = await attempt(() => build({ errors: null }));
  if (built.failure && built.failure !== "unproven") return { ok: false, failure: built.failure, code: built.code, ...(built.cause && { cause: built.cause }) };
  let checked;
  let first;
  if (built.failure) {
    // The answer could not even be assembled: name the slip, there is no draft yet.
    first = { theses: [], formatErrors: [`${built.code}${built.where ? ` ${built.where}` : ""}`] };
    built = {};
  } else {
    checked = await attempt(() => verify(built.value));
    if (checked.failure) return { ok: false, failure: checked.failure, code: checked.code };
    if (stop(checked.value)) return stop(checked.value);
    if (passed(checked.value.result, built.value.draft)) return { ok: true, candidate: built.value, verification: checked.value.result, repairs: 0 };
    first = checked.value.result;
  }
  const problems = checked?.value.problems;
  const original = built.value;

  // The only repair.
  let last;
  built = await attempt(() => build({ errors: repairErrors(first), previous: original, verification: first, problems }));
  if (built.failure && !(built.failure === "unproven" && original)) return { ok: false, failure: built.failure, code: built.code, verification: first };
  if (built.failure) {
    // The repair could not be assembled. The first text is still here with its verdicts.
    built = { value: original };
    last = first;
  } else {
    checked = await attempt(() => verify(built.value, original && { candidate: original, result: first }));
    if (checked.failure) return { ok: false, failure: checked.failure, code: checked.code };
    if (stop(checked.value)) return stop(checked.value);
    last = checked.value.result;
    if (passed(last, built.value.draft)) return { ok: true, candidate: built.value, verification: last, repairs: 1 };
  }

  // Second content failure: keep only what was proven. Rechecking the same text
  // that failed could only pass by skipping the failed meaning check.
  const { remainder, removed, documentRemoved, droppedRows, changed, unresolved } = stripUnproven(built.value.draft, last, built.value);
  if (unresolved.length > 0 || !changed) return { ok: false, failure: "unproven", removed, verification: last };
  if ((remainder.cards ?? []).length === 0 && !remainder.document) return { ok: false, failure: "unproven", removed, verification: last };
  const again = await attempt(() => recheck(remainder, { droppedRows }));
  if (again.failure) return { ok: false, failure: again.failure, code: again.code };
  if (stop(again.value)) return stop(again.value);
  if (!passed(again.value.result, remainder)) return { ok: false, failure: "unproven", removed, verification: again.value.result };
  return { ok: true, candidate: { ...built.value, draft: remainder }, verification: again.value.result, repairs: 1, removed, documentRemoved };
}
