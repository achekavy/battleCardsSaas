import { AsyncLocalStorage } from "node:async_hooks";
import { withWorkspace } from "../db/workspace.mjs";

const previewClaim = new AsyncLocalStorage();

export function withPreviewClaim(workspaceId, renew, work) {
  return previewClaim.run({ workspaceId, renew }, work);
}

export function hasPreviewClaim(workspaceId) {
  return previewClaim.getStore()?.workspaceId === workspaceId;
}

export class ComparisonError extends Error {
  constructor(code) {
    super(code);
    this.name = "ComparisonError";
    this.code = code;
  }
}

// The workspace comes from the server's operator or queue context. RLS is
// active for the entire transaction, including all reads of current versions.
export function withComparisonWorkspace(pool, workspaceId, work, { repeatableRead = true } = {}) {
  return withWorkspace(pool, workspaceId, async (client) => {
    const { rows: [workspace] } = await client.query(
      "SELECT kind FROM ws.workspace WHERE id = $1 FOR UPDATE", [workspaceId],
    );
    if (!workspace) throw new ComparisonError("workspace_unavailable");
    if (workspace.kind !== "preview") return work(client, workspace.kind);
    async function requireLivePreview() {
      const claim = previewClaim.getStore();
      if (claim?.workspaceId === workspaceId && !await claim.renew()) {
        throw new ComparisonError("preview_claim_lost");
      }
      const live = await client.query("SELECT 1 FROM ws.workspace WHERE id = $1 AND expires_at > clock_timestamp()", [workspaceId]);
      if (!live.rowCount) throw new ComparisonError("workspace_unavailable");
    }
    await requireLivePreview();
    const result = await work(client, workspace.kind);
    await requireLivePreview();
    return result;
  }, { repeatableRead });
}

export async function currentComparison(client, workspaceId, competitorKey) {
  const { rows: [row] } = await client.query(
    "SELECT content FROM ws.release WHERE workspace_id = $1 ORDER BY n DESC LIMIT 1", [workspaceId],
  );
  if (!row) return { cards: [] };
  const pair = row.content.competitors.find(({ key }) => key === competitorKey);
  return {
    ...(row.content.brief && { briefVersionId: row.content.brief.versionId }),
    ...(pair?.documentVersionId && { documentVersionId: pair.documentVersionId }),
    cards: pair?.cards ?? [],
  };
}
