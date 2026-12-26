import { submitResearchQuestion } from "../intake/bridge.mjs";
import { enqueueJob } from "./jobs.mjs";

export async function queuePublicQuestion({ kb, ops }, question, { budget, now = new Date(), priority = "background" }) {
  const { questionId } = await submitResearchQuestion(kb, question, { createdAt: now });
  const { rows: [row] } = await kb.query(`
    SELECT q.status, COALESCE(max(h.recorded_at) FILTER (WHERE h.status = 'open'), q.created_at) AS opened_at
    FROM kb.question q LEFT JOIN kb.question_history h ON h.question_id = q.id
    WHERE q.id = $1 AND q.product_id = $2 GROUP BY q.id
  `, [questionId, question.productId]);
  if (row.status !== "open") return { questionId, queued: false };
  await enqueueJob(ops, {
    taskId: JSON.stringify(["pair-question", questionId, row.opened_at.toISOString()]),
    mode: "question", productId: question.productId, questionIds: [questionId], budget, priority,
  }, { reason: "question", now });
  return { questionId, queued: true };
}
