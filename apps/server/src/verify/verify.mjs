import { validatePairContract } from "../contracts/pair.mjs";
import { checkCardFormat } from "./format.mjs";
import { mergeVerdicts, verifyInput } from "./meaning.mjs";

// MaterialDraft → VerificationResult: format of the whole card set, code
// verdicts per address, then one independent verify call over all new text.
// A foreign verdict stops the operation before any text reaches the model.
// A failed or invalid verify call is a technical failure, never a pass.

export async function verifyDraft({ draft, texts, bases, codeTheses, otherCards = [], call, lead }) {
  const formatErrors = [];
  if (draft.cards) {
    const { formatErrors: errors } = checkCardFormat(draft.competitorKey, [...otherCards, ...draft.cards]);
    formatErrors.push(...errors);
  }
  const finish = (theses, extra = {}) => {
    const pass = formatErrors.length === 0 && theses.every(({ verdict }) => verdict === "supported") && !extra.technical && !extra.stopped;
    const result = validatePairContract("VerificationResult", { draftId: draft.draftId, pass, formatErrors, theses });
    return { result, ...extra };
  };

  if (codeTheses.some(({ verdict }) => verdict === "foreign")) return finish(codeTheses, { stopped: "foreign" });

  const { input, allowed, supports } = verifyInput({ draft, texts, bases, lead });
  let value;
  try {
    value = await call({ stage: "verify", input, allowed });
  } catch (error) {
    formatErrors.push("verification_failed");
    return finish(codeTheses, { technical: error.code ?? "call_failed" });
  }
  const merged = mergeVerdicts({ draft, texts, reviews: value.reviews, codeTheses, supports });
  formatErrors.push(...merged.formatErrors, ...merged.blocks);
  return finish(merged.theses);
}
