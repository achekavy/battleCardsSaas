import { withTransaction } from "../db/pool.mjs";
import { checkQuestionShape, PublicQuestionError, prepareResearchQuestion, saveQuestion } from "./questions.mjs";

// Public lookups for a ResearchQuestion. Only canonical keys and IDs are accepted.
function publicLookups(tx) {
  return {
    async getTerm(kind, key) {
      const { rows } = await tx.query("SELECT key, label FROM kb.term WHERE kind = $1 AND key = $2", [kind, key]);
      return rows[0];
    },
    async getPlan(productId, planId) {
      const { rows } = await tx.query(
        "SELECT id, name FROM kb.plan WHERE id = $1 AND product_id = $2",
        [planId, productId],
      );
      return rows[0];
    },
    async hasPublicVolume(productId, meter, volume) {
      const { rows } = await tx.query(`
        SELECT EXISTS (
          SELECT 1 FROM kb.claim
          WHERE product_id = $1 AND subject ->> 'meter' = $2 AND conditions ->> 'volume' = $3
        ) AS known
      `, [productId, meter, volume]);
      return rows[0].known;
    },
  };
}

// ResearchQuestion from the pair side -> ID of the public question. The workspace's local
// key and anything else from the request never leave this function.
export async function submitResearchQuestion(kbWriter, request, options) {
  return withTransaction(kbWriter, async (tx) => {
    checkQuestionShape(request);
    const product = await tx.query("SELECT 1 FROM kb.product WHERE id = $1", [request.productId]);
    if (!product.rowCount) throw new PublicQuestionError("unknown_product", "productId");
    const question = await prepareResearchQuestion(request, publicLookups(tx));
    return { questionId: await saveQuestion(tx, question, options) };
  });
}
