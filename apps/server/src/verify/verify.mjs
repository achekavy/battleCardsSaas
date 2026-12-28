import { isDeepStrictEqual } from "node:util";
import { validatePairContract } from "../contracts/pair.mjs";
import { validateModelResponse } from "../pair/model-schemas.mjs";
import { addressKey, verifyEvidence } from "./evidence.mjs";
import { checkCardFormat } from "./format.mjs";
import { keepWorse, mergeVerdicts, verificationParts, verifyInput } from "./meaning.mjs";

// MaterialDraft → VerificationResult: format of the whole card set, code
// verdicts per address, then an independent check of all new text, in parts
// small enough for one answer each. Every part must come back.
// A foreign verdict stops the operation before any text reaches the model.
// A failed or invalid verify call is a technical failure, never a pass.

const cardFields = (card) => [
  ["title", card.title],
  ...card.leadSays.map((line, index) => [`leadSays[${index}]`, line]),
  ["say", card.say],
  ...card.points.map((point, index) => [`points[${index}]`, point]),
  ["ask", card.ask],
];

// What an earlier check of the same pair already settled. A verdict holds only for the
// very same words with the same links and evidence. A slip of the verifier itself
// (an address it skipped) settles nothing, so that address is asked about again.
function settledEarlier(earlier, { draft, texts, bases }) {
  const settled = new Map();
  if (!earlier) return settled;
  const linksAt = (theses, evidence) => {
    const found = new Map();
    for (const link of theses) {
      const key = addressKey(link.materialKey, link.locator.split("@")[0]);
      found.set(key, [...(found.get(key) ?? []), { ...link, evidenceIds: evidence?.get(addressKey(link.materialKey, link.locator)) ?? [] }]);
    }
    return found;
  };
  const before = linksAt(earlier.draft.theses, earlier.bases.evidence);
  const after = linksAt(draft.theses, bases.evidence);
  for (const [address, text] of texts) {
    if (earlier.texts.get(address) !== text || !isDeepStrictEqual(before.get(address), after.get(address))) continue;
    const [materialKey, locator] = address.split("|");
    if (earlier.result.formatErrors.some((error) => error.startsWith(`${address}: `))) continue;
    const editorial = `${materialKey} ${locator}: editorial`;
    settled.set(address, {
      failed: earlier.result.theses.filter((entry) => entry.materialKey === materialKey && entry.locator.split("@")[0] === locator && entry.verdict !== "supported"),
      formatErrors: earlier.result.formatErrors.includes(editorial) ? [editorial] : [],
    });
  }
  return settled;
}

// texts: Map addressKey → field text in reading order, the same map the code check reads.
// otherCards: saved cards of the pair; a draft card with the same id replaces its saved version.
// earlier: { draft, texts, bases, result } of the draft this one repairs; its settled
// addresses keep their verdict and are not sent again.
// problems (Map address → the verifier's remark) stays inside: it only helps the repair.
export async function verifyDraft({ draft, texts, bases, otherCards = [], call, lead, earlier }) {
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

  const settled = settledEarlier(earlier, { draft, texts, bases });
  const open = [...texts].filter(([address]) => !settled.has(address));
  let theses = codeTheses;
  const problems = new Map();
  for (const part of verificationParts(open)) {
    const { input, allowed, supports } = verifyInput({ draft, texts: part, bases, lead });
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
    const merged = mergeVerdicts({ draft, texts: part, reviews: value.reviews, codeTheses: theses, supports });
    theses = merged.theses;
    formatErrors.push(...merged.formatErrors, ...merged.blocks);
    for (const { materialKey, locator, problem } of value.reviews) if (problem.trim()) problems.set(addressKey(materialKey, locator), problem.trim());
    if (theses.some(({ verdict }) => verdict === "foreign")) return finish(theses, { stopped: "foreign" });
  }
  for (const { failed, formatErrors: errors } of settled.values()) {
    formatErrors.push(...errors);
    theses = keepWorse(theses, failed);
  }
  return finish(theses, { problems });
}
