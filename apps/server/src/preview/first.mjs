import { ComparisonError, withComparisonWorkspace } from "../materials/context.mjs";
import { canonicalProduct } from "../pair/request.mjs";
import { runComparisons, runPreviewBrief } from "../pair/run.mjs";
import { TOPICS } from "../pair/situations.mjs";
import { readProfileSnapshot } from "../profile/snapshot.mjs";
import { salesContext, saveSalesContext } from "./context.mjs";

async function prepareSeller(ws, workspaceId, asOf) {
  async function readSeller(client, kind) {
    if (kind !== "preview") throw new ComparisonError("workspace_unavailable");
    const { rows: [known] } = await client.query(`
      SELECT r.product_id, s.seller_product_id FROM ws.preview_run r
      LEFT JOIN ws.sales_context s USING (workspace_id) WHERE r.workspace_id = $1
    `, [workspaceId]);
    const id = await canonicalProduct(client, known?.seller_product_id ?? known?.product_id, asOf);
    const seller = await readProfileSnapshot(client, id, asOf);
    // The brief can start before selection has found its first ready pair.
    if (known.seller_product_id !== id) await saveSalesContext(client, salesContext(seller));
    const { rows } = await client.query("SELECT id, name FROM kb.plan WHERE product_id = $1", [id]);
    return { seller, planNames: new Map(rows.map(({ id, name }) => [id, name])) };
  }
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await withComparisonWorkspace(ws, workspaceId, readSeller);
    } catch (error) {
      if (error.code !== "40001" || attempt === 2) throw error;
    }
  }
}

// Start as soon as the seller is ready. Dispatch each selected pair as it
// arrives, with the same verified brief and its own completion and release.
export async function preparePreviewFirst(deps, workspaceId, {
  operationKey, call, now = () => new Date(), beforeCall, publish, questionBudget,
} = {}) {
  if (!operationKey || typeof call !== "function") throw new ComparisonError("invalid_comparison_operation");
  const options = { call, now, beforeCall, publish, questionBudget };
  const seller = await prepareSeller(deps.ws, workspaceId, now().toISOString().slice(0, 10));
  const brief = await runPreviewBrief(deps, workspaceId, seller, { ...options, operationKey });
  return {
    briefVersionId: brief.id,
    async publishPair({ key, productId }) {
      if (!key || !productId) throw new ComparisonError("competitor_unavailable");
      const inputs = [{
        sellerProductId: brief.sellerProductId,
        competitor: { key, productId, kind: "product" },
        scope: { brief: false, document: true, topics: [...TOPICS], firstCardOnly: true },
      }];
      for (let attempt = 0; ; attempt += 1) {
        try {
          return await runComparisons(deps, workspaceId, inputs, {
            ...options, operationKey: JSON.stringify([operationKey, key]), firstBrief: brief,
          });
        } catch (error) {
          if (!["40001", "release_changed"].includes(error.code) || attempt === 2) throw error;
        }
      }
    },
  };
}
