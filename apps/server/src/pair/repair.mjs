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
const UNPROVEN_REASON = "The claim could not be proven against the current sources.";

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

// Errors handed to the repair build: addresses and codes only.
export function repairErrors(verification) {
  return {
    theses: verification.theses.filter(({ verdict }) => verdict !== "supported").map(({ materialKey, locator, verdict, note }) => ({ materialKey, locator, verdict, ...(note ? { problem: note } : {}) })),
    formatErrors: [...verification.formatErrors],
  };
}

// Remove every card that failed and, if the document failed, the document with
// every card that rests on it. Removed cards become explained gaps. The
// remainder is a separate draft (new draftId) and is never "ready": a removed
// situation leaves an unproven answer. `failing` lists keys that stay unresolved
// (a failed brief cannot be cut into parts).
export function stripUnproven(draft, verification) {
  const failing = failingMaterials(draft, verification);
  const documentKey = draft.competitorKey ? `doc:${draft.competitorKey}` : null;
  const documentFailed = Boolean(documentKey && failing.has(documentKey));
  const removed = (draft.cards ?? []).filter((card) => failing.has(card.id) || documentFailed);
  const removedIds = new Set(removed.map(({ id }) => id));
  const gone = (materialKey) => removedIds.has(materialKey) || (documentFailed && materialKey === documentKey);
  const remainder = {
    ...draft,
    draftId: `${draft.draftId}-remainder`,
    ...(draft.cards ? { cards: draft.cards.filter(({ id }) => !removedIds.has(id)) } : {}),
    theses: draft.theses.filter(({ materialKey }) => !gone(materialKey)),
    topicGaps: [
      ...draft.topicGaps,
      ...removed.map((card) => ({ topic: card.topic, ...(card.feature ? { feature: card.feature } : {}), reason: UNPROVEN_REASON, questionKeys: [] })),
    ],
  };
  if (documentFailed) delete remainder.document;
  if (removedIds.size > 0 || documentFailed) {
    delete remainder.notReadyReason;
    if ((remainder.cards ?? []).length === 0) Object.assign(remainder, { state: "not_ready", notReadyReason: UNPROVEN_REASON });
    else if (remainder.state === "ready") remainder.state = "partial";
  }
  const unresolved = [...failing].filter((key) => !gone(key));
  return { remainder, removed: [...removedIds], documentRemoved: documentFailed, unresolved };
}

// build({ errors, previous }) → { draft, ... }; verify(candidate) → { result, technical?, stopped? };
// recheck(remainder) → { result } runs the code checks again on the stripped draft
// (unchanged fragments keep their positive verdicts, new wording would need verify).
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

  // The only repair.
  built = await attempt(() => build({ errors: repairErrors(first), previous: built.value }));
  if (built.failure) return { ok: false, failure: built.failure, code: built.code, verification: first };
  checked = await attempt(() => verify(built.value));
  if (checked.failure) return { ok: false, failure: checked.failure, code: checked.code };
  if (stop(checked.value)) return stop(checked.value);
  const last = checked.value.result;
  if (passed(last, built.value.draft)) return { ok: true, candidate: built.value, verification: last, repairs: 1 };

  // Second content failure: keep only what was proven. Rechecking the same text
  // that failed could only pass by skipping the failed meaning check.
  const { remainder, removed, documentRemoved, unresolved } = stripUnproven(built.value.draft, last);
  if (unresolved.length > 0 || (removed.length === 0 && !documentRemoved)) return { ok: false, failure: "unproven", removed, verification: last };
  if ((remainder.cards ?? []).length === 0 && !remainder.document) return { ok: false, failure: "unproven", removed, verification: last };
  const again = await attempt(() => recheck(remainder));
  if (again.failure) return { ok: false, failure: again.failure, code: again.code };
  if (stop(again.value)) return stop(again.value);
  if (!passed(again.value.result, remainder)) return { ok: false, failure: "unproven", removed, verification: again.value.result };
  return { ok: true, candidate: { ...built.value, draft: remainder }, verification: again.value.result, repairs: 1, removed, documentRemoved };
}
