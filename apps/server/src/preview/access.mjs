import { createHash, randomBytes, randomUUID } from "node:crypto";
import { withWorkspace } from "../db/workspace.mjs";
import { insertPreviewRows } from "./store.mjs";

const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
const previewIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const workspaceLabel = Buffer.from("preview/workspace/v1\u0000", "utf8");
const createAttempts = 3;

/** The one answer for a wrong, empty, foreign, revoked or expired link. */
export class PreviewNotFound extends Error {
  constructor() {
    super("not_found");
    this.name = "PreviewNotFound";
    this.code = "not_found";
  }
}

/** Strict base64url decoding of the 32-byte secret; null for anything non-canonical. */
export function decodeAccessToken(token) {
  if (typeof token !== "string" || !tokenPattern.test(token)) return null;
  const bytes = Buffer.from(token, "base64url");
  return bytes.length === 32 && bytes.toString("base64url") === token ? bytes : null;
}

export function tokenHash(secret) {
  return createHash("sha256").update(secret).digest();
}

/** Stable row address derived from the secret, so the link is found inside RLS without a global search. */
export function workspaceIdForSecret(secret) {
  const hex = createHash("sha256").update(workspaceLabel).update(secret).digest().subarray(0, 16).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function newAccessSecret({ random = randomBytes, uuid = randomUUID } = {}) {
  const secret = random(32);
  if (!Buffer.isBuffer(secret) || secret.length !== 32) throw new TypeError("Expected 32 random bytes");
  return {
    previewId: uuid(),
    accessToken: secret.toString("base64url"),
    tokenHash: tokenHash(secret),
    workspaceId: workspaceIdForSecret(secret),
  };
}

function isCollision(error) {
  return error?.code === "23505";
}

/**
 * Creates the preview root, link and run. A collision on any unique key rolls back and retries
 * with a fresh random set; nothing ever attaches to existing rows. The token is returned once.
 */
export async function createPreview(pool, { domain, receivedAt }, generate = newAccessSecret, { creationDeadline = null } = {}) {
  function remainingCreationMs() {
    const remaining = Math.floor(creationDeadline - performance.now());
    if (remaining < 1) throw new Error("Preview creation window expired");
    return remaining;
  }
  for (let attempt = 1; ; attempt += 1) {
    const access = generate();
    try {
      await withWorkspace(pool, access.workspaceId, async (client) => {
        // Pool and admission waits consume the same window as the transaction.
        if (creationDeadline !== null) await client.query(`SET LOCAL transaction_timeout = ${remainingCreationMs()}`);
        await client.query(`
          INSERT INTO ws.workspace (id, workspace_id, kind, name, expires_at)
          VALUES ($1, $1, 'preview', 'preview', now() + interval '720 hours')
        `, [access.workspaceId]);
        await insertPreviewRows(client, { previewId: access.previewId, tokenHash: access.tokenHash, domain, receivedAt });
        if (creationDeadline !== null) remainingCreationMs();
      });
      return access;
    } catch (error) {
      if (!isCollision(error) || attempt >= createAttempts) throw error;
    }
  }
}

/**
 * Opens a transaction in the preview's context only after the link checks out, then runs `callback`.
 * - `open: true` (page entry) locks root then link, re-checks the expiry after the wait and extends both
 *   to database time plus 30 × 24 hours.
 * - Otherwise (polling, choice) nothing is extended.
 * `repeatableRead` keeps all callback reads on the same snapshot as the link check.
 * `now` replaces the database clock in tests only.
 */
export async function withPreviewAccess(pool, { previewId, accessToken }, {
  open = false, lock = false, now = null, repeatableRead = false,
} = {}, callback) {
  const secret = decodeAccessToken(accessToken);
  if (!secret || typeof previewId !== "string" || !previewIdPattern.test(previewId)) throw new PreviewNotFound();
  const workspaceId = workspaceIdForSecret(secret);
  const at = now === null ? null : new Date(now).toISOString();

  return withWorkspace(pool, workspaceId, async (client) => {
    if (open || lock) {
      // Fixed lock order: root, then link. The check below runs after any wait.
      await client.query("SELECT 1 FROM ws.workspace WHERE id = ws.current_workspace_id() FOR UPDATE");
      await client.query("SELECT 1 FROM ws.access_link WHERE workspace_id = ws.current_workspace_id() FOR UPDATE");
    }
    // One clock reading serves both the expiry check and the extension.
    const { rows: [granted] } = await client.query(`
      WITH clock AS MATERIALIZED (SELECT coalesce($3::timestamptz, clock_timestamp()) AS at)
      SELECT clock.at AS checked_at
      FROM clock, ws.workspace AS w
      JOIN ws.access_link AS l ON l.workspace_id = w.id
      JOIN ws.preview_run AS r ON r.workspace_id = w.id
      WHERE w.id = ws.current_workspace_id()
        AND w.kind = 'preview'
        AND r.preview_id = $1::uuid
        AND l.token_hash = $2
        AND l.revoked_at IS NULL
        AND l.expires_at > clock.at
        AND w.expires_at > clock.at
    `, [previewId, tokenHash(secret), at]);
    if (!granted) throw new PreviewNotFound();

    if (open) {
      const { rows: [link] } = await client.query(`
        UPDATE ws.access_link
        SET last_used_at = $1, expires_at = $1::timestamptz + interval '720 hours'
        WHERE workspace_id = ws.current_workspace_id()
        RETURNING expires_at
      `, [granted.checked_at]);
      await client.query(
        "UPDATE ws.workspace SET expires_at = $1 WHERE id = ws.current_workspace_id()",
        [link.expires_at],
      );
    }
    return callback(client, { workspaceId, previewId }, granted.checked_at);
  }, { repeatableRead });
}
