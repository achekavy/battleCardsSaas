import { randomUUID } from "node:crypto";
import { withWorkspace } from "../db/workspace.mjs";
import { PublicQuestionError } from "../intake/questions.mjs";
import { ComparisonError } from "../materials/context.mjs";
import { loadMaterialStage } from "../materials/versions.mjs";
import { queuePublicQuestion } from "../ops/questions.mjs";

// Save the private intent first. If starting public work fails, the saved
// stage and gap still carry their local keys for the next delivery.
export async function submitPairGaps({ ws, kb, ops }, workspaceId, stageKey, options) {
  const { budget, now = new Date(), onEarlyAnswer } = options;
  const gaps = await withWorkspace(ws, workspaceId, async (client) => {
    const stage = await loadMaterialStage(client, workspaceId, stageKey);
    if (!stage?.verification?.pass) throw new ComparisonError("version_unavailable");
    const { draft, gapDetails = [] } = stage.artifact;
    if (!draft.competitorKey) throw new ComparisonError("material_unavailable");
    const { rows: [pair] } = await client.query(`
      SELECT c.id, c.product_id, s.seller_product_id FROM ws.competitor c
      JOIN ws.sales_context s ON s.workspace_id = c.workspace_id
      WHERE c.workspace_id = $1 AND c.key = $2 AND c.status = 'active'
    `, [workspaceId, draft.competitorKey]);
    if (!pair) throw new ComparisonError("material_unavailable");
    const questions = new Map(draft.questions.map((question) => [question.key, question]));
    const result = [];
    for (const [index, gap] of draft.topicGaps.entries()) {
      const detail = gapDetails[index];
      const reasonCode = detail?.code ?? (gap.questionKeys.length ? "missing_data" : "unproven");
      const requests = reasonCode === "missing_data" || reasonCode === "conflict"
        ? gap.questionKeys.map((key) => questions.get(key))
        : [];
      if (requests.some((question) => !question || ![pair.seller_product_id, pair.product_id].includes(question.productId))) {
        throw new ComparisonError("foreign_question");
      }
      const situationKey = detail?.situationKey ?? (gap.questionKeys.length ? gap.questionKeys.join(",") : null);
      const { rows: [row] } = await client.query(`
        INSERT INTO ws.topic_gap (workspace_id,id,competitor_id,topic,feature,reason_code,reason,situation_key,question_keys,opened_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
        ON CONFLICT (workspace_id, competitor_id, topic, coalesce(feature, ''), reason_code, coalesce(situation_key, ''))
        WHERE resolved_at IS NULL DO UPDATE SET reason = EXCLUDED.reason, question_keys = EXCLUDED.question_keys
        RETURNING id
      `, [workspaceId, randomUUID(), pair.id, gap.topic, gap.feature ?? null,
        reasonCode, gap.reason, situationKey, requests.map(({ key }) => key), now]);
      result.push({ gapId: row.id, requests });
    }
    return result;
  });
  const attached = [];
  if (!budget) return attached;
  for (const { gapId, requests } of gaps) {
    for (const question of requests) {
      let questionId;
      try {
        ({ questionId } = await queuePublicQuestion({ kb, ops }, question, { budget, now }));
      } catch (error) {
        if (!(error instanceof PublicQuestionError)) throw error;
        attached.push({ gapId, rejected: error.code });
        continue;
      }
      const linked = await withWorkspace(ws, workspaceId, async (client) => {
        const { rowCount } = await client.query(`
          UPDATE ws.topic_gap SET question_ids = array_append(question_ids, $3)
          WHERE workspace_id = $1 AND id = $2 AND resolved_at IS NULL
            AND NOT question_ids @> ARRAY[$3]::text[] RETURNING id
        `, [workspaceId, gapId, questionId]);
        if (!rowCount) return false;
        await client.query(`
          INSERT INTO ws.research_request (workspace_id,question_id,purpose,question_key)
          VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING
        `, [workspaceId, questionId, gapId, question.key]);
        return true;
      });
      const { rows: [status] } = await kb.query("SELECT status FROM kb.question WHERE id = $1", [questionId]);
      if (linked && status?.status === "answered") await onEarlyAnswer?.({ workspaceId, gapId, questionId });
      attached.push({ gapId, questionId });
    }
  }
  return attached;
}
