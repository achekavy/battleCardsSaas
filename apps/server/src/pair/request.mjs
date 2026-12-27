import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { lookupTerm } from "../catalog/catalog.mjs";
import { validateComparisonRequest } from "../contracts/pair.mjs";
import { ComparisonError, currentComparison, withComparisonWorkspace } from "../materials/context.mjs";
import { readProfileSnapshot } from "../profile/snapshot.mjs";
import { parseVolume } from "./pricing.mjs";
import { competitorKey, TOPICS } from "./situations.mjs";

export async function canonicalProduct(client, id, asOf) {
  const seen = new Set();
  while (id && !seen.has(id)) {
    seen.add(id);
    const { rows: [product] } = await client.query(
      "SELECT id, status, merged_into_id, closed_at FROM kb.product WHERE id = $1", [id],
    );
    if (!product) break;
    if (product.status === "merged") {
      id = product.merged_into_id;
      continue;
    }
    if (product.status === "closed" && (!product.closed_at || product.closed_at <= asOf)) {
      throw new ComparisonError("product_closed");
    }
    return id;
  }
  throw new ComparisonError("product_unavailable");
}

function normalizeContext(input, assumed) {
  for (const key of Object.keys(input)) {
    if (!["leadTask", "market", "segment", "volume", "plans", "assumed"].includes(key)) {
      throw new ComparisonError("invalid_context");
    }
  }
  const context = { ...input };
  for (const field of ["leadTask", "market", "segment", "volume"]) {
    if (typeof context[field] === "string") {
      context[field] = context[field].trim();
      if (!context[field]) delete context[field];
    }
  }
  context.assumed = assumed || !context.leadTask;
  return context;
}

function applicableContext(context) {
  const region = context.market && lookupTerm("region", context.market);
  const customerType = context.segment && lookupTerm("customerType", context.segment);
  return {
    ...context, ...(region && { region }), ...(customerType && { customerType }),
    ...(context.market && !region && { marketUnresolved: true }),
  };
}

function matchesCurrent(expected, current) {
  const comparable = (value) => ({
    ...value, cards: [...value.cards].sort((left, right) => left.id.localeCompare(right.id)),
  });
  return isDeepStrictEqual(comparable(expected), comparable(current));
}

async function buildRequest(client, workspaceId, input, kind, previewFirst) {
  const { workspaceId: claimedSpace, sellerProductId, competitor, context = {}, scope,
    current: expected, targets, asOf = new Date().toISOString().slice(0, 10) } = input;
  if (claimedSpace !== undefined && claimedSpace !== workspaceId) throw new ComparisonError("workspace_mismatch");
  if (competitor?.kind !== "product" || !competitor.productId) throw new ComparisonError("product_pair_required");
  const { rows: [sales] } = await client.query("SELECT * FROM ws.sales_context WHERE workspace_id = $1", [workspaceId]);
  if (!sales) throw new ComparisonError("seller_unavailable");
  const seller = await canonicalProduct(client, sales.seller_product_id, asOf);
  if (sellerProductId !== undefined && sellerProductId !== sales.seller_product_id && sellerProductId !== seller) {
    throw new ComparisonError("seller_unavailable");
  }
  const rival = await canonicalProduct(client, competitor.productId, asOf);
  if (seller === rival) throw new ComparisonError("same_product");
  const sellerSnapshot = await readProfileSnapshot(client, seller, asOf);
  const competitorSnapshot = await readProfileSnapshot(client, rival, asOf);

  const { rows: known } = await client.query("SELECT id, key, product_id, status, objection_context FROM ws.competitor WHERE workspace_id = $1", [workspaceId]);
  const existing = known.filter(({ product_id: id }) => id === rival || id === competitor.productId);
  if (existing.length > 1 || existing[0]?.status === "removed") throw new ComparisonError("competitor_unavailable");
  const row = existing[0];
  if (previewFirst && (kind !== "preview" || row?.status !== "active" || row.product_id !== rival || row.key !== competitor.key)) {
    throw new ComparisonError("competitor_unavailable");
  }
  const key = row?.key ?? competitorKey(competitorSnapshot.name, known.map(({ key }) => key));
  if (competitor.key !== undefined && competitor.key !== key) throw new ComparisonError("competitor_unavailable");
  const { rows: [stored] } = await client.query(
    "SELECT context FROM ws.comparison WHERE workspace_id = $1 AND competitor_id = $2", [workspaceId, row?.id ?? null],
  );
  const defaults = Object.fromEntries([["leadTask", sales.lead_task], ["market", sales.market], ["segment", sales.segment]]
    .filter(([, value]) => value !== null));
  const preview = kind === "preview";
  // The selected lead context of a preview comes from the server's seller row.
  const normalized = preview && sales.assumed ? normalizeContext(defaults, true)
    : normalizeContext({ ...defaults, ...stored?.context, ...context }, false);
  const current = await currentComparison(client, workspaceId, key);
  const allowedTargets = new Set(["brief", `doc:${key}`, ...current.cards.map(({ id }) => id)]);
  if (Array.isArray(targets) && targets.some((target) => !allowedTargets.has(target?.materialKey))) {
    throw new ComparisonError("material_unavailable");
  }
  const request = validateComparisonRequest({
    workspaceId, sellerProductId: seller,
    competitor: { key, kind: "product", productId: rival, ...(row?.objection_context && { objectionContext: row.objection_context }) },
    context: normalized, scope: scope ?? { brief: !current.briefVersionId, document: true, topics: [...TOPICS] },
    current: expected ?? current, ...(targets && { targets }), asOf,
  });
  if (expected && !matchesCurrent(expected, current)) throw new ComparisonError("version_unavailable");
  if (normalized.plans?.length) {
    const { rowCount } = await client.query(
      "SELECT id FROM kb.plan WHERE id = ANY($1::text[]) AND product_id = ANY($2::text[]) AND status = 'active'",
      [normalized.plans, [seller, rival]],
    );
    if (rowCount !== normalized.plans.length) throw new ComparisonError("plan_unavailable");
  }

  if (seller !== sales.seller_product_id) {
    await client.query("UPDATE ws.sales_context SET seller_product_id = $2 WHERE workspace_id = $1", [workspaceId, seller]);
  }
  const competitorId = row?.id ?? randomUUID();
  if (!row) {
    const inserted = await client.query(`
      INSERT INTO ws.competitor (workspace_id, id, key, kind, product_id) VALUES ($1,$2,$3,'product',$4)
      ON CONFLICT DO NOTHING RETURNING id
    `, [workspaceId, competitorId, key, rival]);
    if (!inserted.rowCount) throw new ComparisonError("registration_race");
  } else if (row.product_id !== rival) {
    await client.query("UPDATE ws.competitor SET product_id = $3 WHERE workspace_id = $1 AND id = $2",
      [workspaceId, competitorId, rival]);
  }
  await client.query(`
    INSERT INTO ws.comparison (workspace_id, competitor_id, context) VALUES ($1,$2,$3)
    ON CONFLICT (workspace_id, competitor_id) DO UPDATE SET context = EXCLUDED.context, updated_at = CURRENT_TIMESTAMP
    WHERE ws.comparison.context IS DISTINCT FROM EXCLUDED.context
  `, [workspaceId, competitorId, normalized]);
  const volume = parseVolume(normalized.volume);
  const { rows: plans } = await client.query("SELECT id, name FROM kb.plan WHERE product_id = ANY($1::text[])", [[seller, rival]]);
  return {
    planNames: new Map(plans.map(({ id, name }) => [id, name])), request, competitorId, sellerSnapshot, competitorSnapshot, context: applicableContext(normalized), volume, preview };
}

export async function prepareComparison(pool, workspaceId, input, { previewFirst = false } = {}) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await withComparisonWorkspace(pool, workspaceId, (client, kind) => buildRequest(client, workspaceId, input, kind, previewFirst));
    } catch (error) {
      // Another registration or publication can win the snapshot race.
      if (!["40001", "registration_race"].includes(error.code) || attempt === 2) throw error;
    }
  }
}
