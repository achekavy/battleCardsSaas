import { createHash, randomUUID } from "node:crypto";
import { withTransaction } from "../db/pool.mjs";
import { withWorkspace } from "../db/workspace.mjs";
import { PublicQuestionError } from "../intake/questions.mjs";
import { ComparisonError, withComparisonWorkspace } from "../materials/context.mjs";
import { loadMaterialStage } from "../materials/versions.mjs";
import { queuePublicQuestion } from "../ops/questions.mjs";
import { enqueueRebuild, rebuildWorkspaceKind } from "../ops/rebuild.mjs";

// A public change may already have been dispatched before this private gap
// linked the question. Reconsider precisely this pair once for that answer.
async function reconsiderAnsweredQuestion({ ws, kb, ops }, workspaceId, gap, questionId, now) {
  const { rows: [change] } = await kb.query(`
    SELECT f.id FROM kb.question q
    JOIN kb.claim c ON c.product_id = q.product_id AND c.section = q.section
      AND (q.predicate IS NULL OR c.predicate = q.predicate)
      AND c.subject @> q.subject AND c.conditions @> q.conditions
    JOIN kb.claim_version v ON v.claim_id = c.id AND v.status = 'active'
    JOIN kb.fact_change f ON f.claim_id = c.id AND f.new_version_id = v.id
    WHERE q.id = $1 AND q.status = 'answered'
    ORDER BY f.detected_at DESC, f.id LIMIT 1
  `, [questionId]);
  if (!change) return;
  const workspaceKind = await rebuildWorkspaceKind(ws, workspaceId);
  if (!workspaceKind) return;
  const requestKey = createHash("sha256").update(JSON.stringify([gap.gapId, questionId, change.id])).digest("hex");
  await withTransaction(ops, (client) => enqueueRebuild(client, {
    workspaceId, changeIds: [change.id], targets: [], unsafe: [],
    reconsider: [{ competitorKey: gap.competitorKey, topic: gap.topic, ...(gap.feature && { feature: gap.feature }) }],
  }, { now, requestKey, workspaceKind }));
}

// Save the private intent first. If starting public work fails, the saved
// stage and gap still carry their local keys for the next delivery.
export async function submitPairGaps({ ws, kb, ops }, workspaceId, stageKey, options) {
  const { budget, now = new Date() } = options;
  const gaps = await withComparisonWorkspace(ws, workspaceId, async (client) => {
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
      result.push({ gapId: row.id, requests, competitorKey: draft.competitorKey, topic: gap.topic, feature: gap.feature });
    }
    return result;
  }, { repeatableRead: false });
  const attached = [];
  const gapIds = gaps.map(({ gapId }) => gapId);
  if (!budget) return { gapIds, attached };
  for (const gap of gaps) {
    const { gapId, requests } = gap;
    for (const question of requests) {
      let questionId;
      try {
        ({ questionId } = await queuePublicQuestion({ kb, ops }, question, { budget, now }));
      } catch (error) {
        if (!(error instanceof PublicQuestionError)) throw error;
        attached.push({ gapId, rejected: error.code });
        continue;
      }
      const open = await withComparisonWorkspace(ws, workspaceId, async (client) => {
        const { rowCount } = await client.query(`
          UPDATE ws.topic_gap SET question_ids = CASE WHEN question_ids @> ARRAY[$3]::text[]
            THEN question_ids ELSE array_append(question_ids, $3) END
          WHERE workspace_id = $1 AND id = $2 AND resolved_at IS NULL
          RETURNING id
        `, [workspaceId, gapId, questionId]);
        if (!rowCount) return false;
        await client.query(`
          INSERT INTO ws.research_request (workspace_id,question_id,purpose,question_key)
          VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING
        `, [workspaceId, questionId, gapId, question.key]);
        return true;
      }, { repeatableRead: false });
      if (open) await reconsiderAnsweredQuestion({ ws, kb, ops }, workspaceId, gap, questionId, now);
      attached.push({ gapId, questionId });
    }
  }
  return { gapIds, attached };
}
