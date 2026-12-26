// Storage of a preview's private rows. Every function runs on a client inside withWorkspace():
// the workspace comes from the transaction context, never from arguments.

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const keyPattern = /^[a-z][a-z0-9_]*$/;
const states = new Set(["identifying", "needs_choice", "searching", "building", "partial", "done", "failed", "deferred"]);
const runColumns = `
  workspace_id, preview_id, domain, state, stage, step, selected_url, product_id, choices,
  awaiting_product_ids, awaiting_job_ids, actions, timings, reasons, deferred_until, outcome, received_at, updated_at
`;

function text(value, name, max = 2048) {
  if (typeof value !== "string" || value.length === 0 || value.length > max || /\s/.test(value)) {
    throw new TypeError(`Invalid ${name}`);
  }
  return value;
}

function time(value, name) {
  if (!(typeof value === "string" || value instanceof Date)) throw new TypeError(`Invalid ${name}`);
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new TypeError(`Invalid ${name}`);
  return date.toISOString();
}

function ids(value, name) {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || item.length === 0)) {
    throw new TypeError(`Invalid ${name}`);
  }
  if (new Set(value).size !== value.length) throw new TypeError(`Duplicate ${name}`);
  return value;
}

function plainObject(value, name) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new TypeError(`Invalid ${name}`);
  return value;
}

function choiceList(value) {
  if (!Array.isArray(value)) throw new TypeError("Invalid choices");
  for (const choice of value) {
    plainObject(choice, "choice");
    if (Object.keys(choice).sort().join(",") !== "name,url" || typeof choice.name !== "string" || !choice.name.trim()) {
      throw new TypeError("Invalid choice");
    }
    text(choice.url, "choice URL");
  }
  return value;
}

const updaters = {
  state: (value) => {
    if (!states.has(value)) throw new TypeError("Invalid state");
    return ["state", value];
  },
  stage: (value) => {
    if (typeof value !== "string" || !keyPattern.test(value)) throw new TypeError("Invalid stage");
    return ["stage", value];
  },
  selectedUrl: (value) => ["selected_url", value === null ? null : text(value, "selected URL")],
  productId: (value) => ["product_id", value === null ? null : text(value, "product ID", 200)],
  choices: (value) => ["choices", JSON.stringify(choiceList(value))],
  awaitingProductIds: (value) => ["awaiting_product_ids", ids(value, "product IDs")],
  awaitingJobIds: (value) => ["awaiting_job_ids", ids(value, "job IDs")],
  actions: (value) => {
    if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !keyPattern.test(item))) {
      throw new TypeError("Invalid actions");
    }
    return ["actions", ids(value, "actions")];
  },
  timings: (value) => ["timings", JSON.stringify(plainObject(value, "timings"))],
  reasons: (value) => {
    if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !item.trim())) {
      throw new TypeError("Invalid reasons");
    }
    return ["reasons", value];
  },
  deferredUntil: (value) => ["deferred_until", value === null ? null : time(value, "deferred time")],
  outcome: (value) => ["outcome", value === null ? null : JSON.stringify(plainObject(value, "outcome"))],
};

function mapRun(row) {
  return {
    workspaceId: row.workspace_id,
    previewId: row.preview_id,
    domain: row.domain,
    state: row.state,
    stage: row.stage,
    step: row.step,
    selectedUrl: row.selected_url,
    productId: row.product_id,
    choices: row.choices,
    awaitingProductIds: row.awaiting_product_ids,
    awaitingJobIds: row.awaiting_job_ids,
    actions: row.actions,
    timings: row.timings,
    reasons: row.reasons,
    deferredUntil: row.deferred_until,
    outcome: row.outcome,
    receivedAt: row.received_at,
    updatedAt: row.updated_at,
  };
}

async function requireContext(client) {
  const { rows: [{ id }] } = await client.query("SELECT ws.current_workspace_id() AS id");
  if (!id) throw new Error("A workspace context is required");
  return id;
}

/**
 * Adds the link hash and the run to the preview root of the current context.
 * Link and root get the same expiry: database time plus 30 × 24 hours.
 */
export async function insertPreviewRows(client, { previewId, tokenHash, domain, receivedAt }) {
  if (typeof previewId !== "string" || !uuidPattern.test(previewId)) throw new TypeError("Invalid preview ID");
  if (!Buffer.isBuffer(tokenHash) || tokenHash.length !== 32) throw new TypeError("Invalid token hash");
  text(domain, "domain");
  const received = time(receivedAt, "receipt time");
  const workspaceId = await requireContext(client);

  const { rows: [link] } = await client.query(`
    INSERT INTO ws.access_link (workspace_id, token_hash, created_at, last_used_at, expires_at)
    SELECT id, $2, now(), now(), now() + interval '720 hours'
    FROM ws.workspace
    WHERE id = $1 AND kind = 'preview'
    RETURNING expires_at
  `, [workspaceId, tokenHash]);
  if (!link) throw new Error("The preview root is missing");

  const { rowCount } = await client.query(
    "UPDATE ws.workspace SET expires_at = $2 WHERE id = $1 AND kind = 'preview'",
    [workspaceId, link.expires_at],
  );
  if (rowCount !== 1) throw new Error("The preview root is missing");

  await client.query(`
    INSERT INTO ws.preview_run (workspace_id, preview_id, domain, received_at, updated_at)
    VALUES ($1, $2, $3, $4, now())
  `, [workspaceId, previewId, domain, received]);
  return { workspaceId, previewId, expiresAt: link.expires_at };
}

/** Reads the run of the current context; `lock` takes FOR UPDATE for a step change. */
export async function readPreviewRun(client, { lock = false } = {}) {
  await requireContext(client);
  const { rows: [row] } = await client.query(
    `SELECT ${runColumns} FROM ws.preview_run WHERE workspace_id = ws.current_workspace_id()${lock ? " FOR UPDATE" : ""}`,
  );
  return row ? mapRun(row) : null;
}

/**
 * Applies `changes` only if the stored step still equals `expectedStep`, then increments the step.
 * `actions` belong to the new step: omitted, they reset to none, so a step never repeats old actions.
 * Returns the new run, or null when another writer advanced the step first or the run is gone.
 */
export async function updatePreviewRun(client, expectedStep, changes) {
  if (!Number.isSafeInteger(expectedStep) || expectedStep < 0) throw new TypeError("Invalid expected step");
  plainObject(changes, "changes");
  const assignments = [];
  const values = [expectedStep];
  for (const [key, value] of Object.entries({ actions: [], ...changes })) {
    const update = updaters[key];
    if (!update) throw new TypeError(`Unknown run field: ${key}`);
    const [column, stored] = update(value);
    values.push(stored);
    assignments.push(`${column} = $${values.length}`);
  }
  await requireContext(client);
  const { rows: [row] } = await client.query(`
    UPDATE ws.preview_run
    SET ${[...assignments, "step = step + 1", "updated_at = now()"].join(", ")}
    WHERE workspace_id = ws.current_workspace_id() AND step = $1
    RETURNING ${runColumns}
  `, values);
  return row ? mapRun(row) : null;
}
