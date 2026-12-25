// Build, verify, and at most one repair. Nothing with pass=false is ever
// returned as verified. A foreign verdict or a technical failure stops at once;
// after a second content failure the unproven parts are removed, an explicit gap
// takes their place, and the remainder is checked again before it may go out.

const BUDGET_CODES = new Set(["budget_exceeded", "usage_unknown"]);

function failingMaterials(verification) {
  return new Set(verification.theses.filter(({ verdict }) => verdict !== "supported").map(({ materialKey }) => materialKey));
}

// Errors handed to the repair build: addresses and codes only.
export function repairErrors(verification) {
  return {
    theses: verification.theses.filter(({ verdict }) => verdict !== "supported").map(({ materialKey, locator, verdict, note }) => ({ materialKey, locator, verdict, ...(note ? { note } : {}) })),
    formatErrors: [...verification.formatErrors],
  };
}

// Remove every card that failed and, if the document failed, the document with
// the summary card that rests on it. Removed cards become explained gaps.
export function stripUnproven(draft, verification) {
  const failing = failingMaterials(verification);
  const documentFailed = draft.competitorKey && failing.has(`doc:${draft.competitorKey}`);
  const removed = (draft.cards ?? []).filter((card) => failing.has(card.id) || (documentFailed && card.topic === "summary"));
  const removedIds = new Set(removed.map(({ id }) => id));
  const keep = (materialKey) => !removedIds.has(materialKey) && !(documentFailed && materialKey === `doc:${draft.competitorKey}`);
  const remainder = {
    ...draft,
    cards: (draft.cards ?? []).filter(({ id }) => !removedIds.has(id)),
    theses: draft.theses.filter(({ materialKey }) => keep(materialKey)),
    topicGaps: [
      ...draft.topicGaps,
      ...removed.map((card) => ({ topic: card.topic, ...(card.feature ? { feature: card.feature } : {}), reason: "The claim could not be proven against the current sources.", questionKeys: [] })),
    ],
  };
  if (documentFailed) delete remainder.document;
  return { remainder, removed: [...removedIds], documentRemoved: Boolean(documentFailed) };
}

// build({ errors }) → { draft, ... }; verify(candidate) → { result, technical?, stopped? };
// recheck(remainder) → { result } runs the code checks again on the stripped draft
// (unchanged fragments keep their positive verdicts, new wording would need verify).
export async function buildVerified({ build, verify, recheck, maxRepairs = 1 }) {
  const attempt = async (run) => {
    try {
      return { value: await run() };
    } catch (error) {
      if (BUDGET_CODES.has(error.code)) return { failure: "budget", code: error.code };
      return { failure: "technical", code: error.code ?? "call_failed" };
    }
  };

  let built = await attempt(() => build({ errors: null }));
  if (built.failure) return { ok: false, failure: built.failure, code: built.code };
  let checked = await attempt(() => verify(built.value));
  for (let repairs = 0; ; repairs += 1) {
    if (checked.failure) return { ok: false, failure: checked.failure, code: checked.code };
    const { result, technical, stopped } = checked.value;
    if (stopped) return { ok: false, failure: stopped, code: stopped };
    if (technical) return { ok: false, failure: "technical", code: technical };
    if (result.pass) return { ok: true, candidate: built.value, verification: result, repairs };
    if (repairs >= maxRepairs) break;
    const errors = repairErrors(result);
    built = await attempt(() => build({ errors, previous: built.value }));
    if (built.failure) return { ok: false, failure: built.failure, code: built.code, verification: result };
    checked = await attempt(() => verify(built.value));
  }

  // Second content failure: keep only what was proven.
  const last = checked.value.result;
  const { remainder, removed, documentRemoved } = stripUnproven(built.value.draft, last);
  if ((remainder.cards ?? []).length === 0 && !remainder.document) return { ok: false, failure: "unproven", removed, verification: last };
  const again = await attempt(() => recheck(remainder));
  if (again.failure) return { ok: false, failure: again.failure, code: again.code };
  if (!again.value.result.pass) return { ok: false, failure: "unproven", removed, verification: again.value.result };
  return { ok: true, candidate: { ...built.value, draft: remainder }, verification: again.value.result, repairs: maxRepairs, removed, documentRemoved };
}
