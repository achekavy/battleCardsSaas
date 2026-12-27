import { validatePairContract } from "../contracts/pair.mjs";
import { validateModelResponse } from "../pair/model-schemas.mjs";
import { addressKey, verifyEvidence } from "./evidence.mjs";
import { checkCardFormat } from "./format.mjs";
import { mergeVerdicts, verifyInput } from "./meaning.mjs";

// MaterialDraft → VerificationResult: format of the whole card set, code
// verdicts per address, then one independent verify call over all new text.
// A foreign verdict stops the operation before any text reaches the model.
// A failed or invalid verify call is a technical failure, never a pass.

const cardFields = (card) => [
  ["title", card.title],
  ...card.leadSays.map((line, index) => [`leadSays[${index}]`, line]),
  ["say", card.say],
  ...card.points.map((point, index) => [`points[${index}]`, point]),
  ["ask", card.ask],
];

// texts: Map addressKey → field text in reading order, the same map the code check reads.
// otherCards: saved cards of the pair; a draft card with the same id replaces its saved version.
export async function verifyDraft({ draft, texts, bases, otherCards = [], call, lead }) {
  const formatErrors = [];
  if (draft.cards) {
    const replaced = new Set(draft.cards.map(({ id }) => id));
    const { formatErrors: errors } = checkCardFormat(draft.competitorKey, [...otherCards.filter(({ id }) => !replaced.has(id)), ...draft.cards]);
    formatErrors.push(...errors);
    // The verifier must read every card text exactly as it will be released.
    for (const card of draft.cards) {
      for (const [locator, value] of cardFields(card)) {
        if (texts.get(addressKey(card.id, locator)) !== value) formatErrors.push(`${addressKey(card.id, locator)}: text_not_reviewed`);
      }
    }
  }
  const codeTheses = verifyEvidence(draft, { ...bases, texts });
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
  // The adapter checks the answer too; checked again here against the keys of this call,
  // so a duplicate or foreign review can never replace another one.
  try {
    validateModelResponse("verify", value, allowed);
  } catch {
    formatErrors.push("verification_failed");
    return finish(codeTheses, { technical: "invalid_response" });
  }
  const merged = mergeVerdicts({ draft, texts, reviews: value.reviews, codeTheses, supports });
  formatErrors.push(...merged.formatErrors, ...merged.blocks);
  return finish(merged.theses, merged.theses.some(({ verdict }) => verdict === "foreign") ? { stopped: "foreign" } : {});
}
