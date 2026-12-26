import { validateFactChanged } from "../contracts/validate.mjs";
import { withTransaction } from "../db/pool.mjs";
import { mergeRebuildJobs, profileTopics } from "./targets.mjs";

const unsafeChanges = new Set(["changed", "became_effective", "expired", "refuted", "conflict_opened", "identity_changed"]);

async function describe(kb, change) {
  const { rows: claims } = await kb.query(`
    SELECT DISTINCT c.section,c.predicate,c.subject,c.conditions
    FROM kb.claim c LEFT JOIN kb.claim_version v ON v.claim_id = c.id
    WHERE c.id = $1 OR v.id = ANY($2::text[])
  `, [change.claimId ?? null, [change.previousVersionId, change.currentVersionId].filter(Boolean)]);
  const questions = new Set();
  for (const claim of claims) {
    const { rows } = await kb.query(`
      SELECT id FROM kb.question
      WHERE product_id = $1 AND section = $2 AND (predicate IS NULL OR predicate = $3)
        AND $4::jsonb @> subject AND $5::jsonb @> conditions
    `, [change.productId, claim.section, claim.predicate, claim.subject, claim.conditions]);
    for (const { id } of rows) questions.add(id);
  }
  const products = new Set([change.productId]);
  const events = new Set();
  if (change.kind === "identity_changed") {
    const { rows: decisions } = await kb.query(`
      SELECT product_ids,new_binding FROM kb.identity_decision
      WHERE $1 = ANY(product_ids) AND decided_at = $2::timestamptz
    `, [change.productId, change.detectedAt]);
    for (const { product_ids: productIds, new_binding: binding } of decisions) {
      for (const id of productIds) products.add(id);
      for (const id of binding?.affected?.eventIds ?? []) events.add(id);
    }
  }
  return {
    products: [...products], questions: [...questions], events: [...events],
    section: change.section ?? claims[0]?.section,
    feature: claims[0]?.subject?.capability,
  };
}

export async function findAffected({ kb, impact }, change) {
  validateFactChanged(change);
  const description = await describe(kb, change);
  const broad = change.kind === "identity_changed";
  const reconsiderTopics = broad ? [...new Set(Object.values(profileTopics).flat())] : profileTopics[description.section] ?? [];
  return withTransaction(impact, async (client) => {
    await client.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const { rows: pairs } = await client.query(`
      SELECT s.workspace_id,s.seller_product_id,c.id,c.key,c.product_id
      FROM ws.sales_context s LEFT JOIN ws.competitor c ON c.workspace_id = s.workspace_id
      WHERE s.seller_product_id = ANY($1::text[]) OR c.product_id = ANY($1::text[])
      ORDER BY s.workspace_id,c.key
    `, [description.products]);
    const { rows: links } = await client.query(`
      SELECT workspace_id,material_key,locator,claim_ids,claim_version_ids,event_ids
      FROM ws.thesis_link WHERE workspace_id = ANY($1::text[])
        AND ($2::boolean OR claim_ids @> ARRAY[$3]::text[] OR claim_version_ids && $4::text[] OR event_ids && $5::text[])
    `, [[...new Set(pairs.map(({ workspace_id: id }) => id))], broad, change.claimId ?? null,
      [change.previousVersionId, change.currentVersionId].filter(Boolean), description.events]);
    const { rows: gaps } = await client.query(`
      SELECT workspace_id,competitor_id,topic,feature FROM ws.topic_gap
      WHERE workspace_id = ANY($1::text[]) AND question_ids && $2::text[]
    `, [[...new Set(pairs.map(({ workspace_id: id }) => id))], description.questions]);
    const byWorkspace = new Map();
    for (const pair of pairs) {
      const { workspace_id: workspaceId, seller_product_id: seller, id, key } = pair;
      const related = links.filter(({ workspace_id: ws, material_key: materialKey }) => ws === workspaceId
        && (materialKey === "brief" ? description.products.includes(seller) : materialKey === key || materialKey.startsWith(`${key}.`)));
      const addresses = related.map(({ material_key: storedKey, locator }) => ({
        materialKey: storedKey.includes(".") || storedKey === "brief" ? storedKey : `doc:${storedKey}`, locator,
      }));
      const reconsider = key ? [
        ...reconsiderTopics.map((topic) => ({
          competitorKey: key, topic, ...(topic === "feature" && description.feature && { feature: description.feature }),
        })),
        ...gaps.filter(({ workspace_id: ws, competitor_id: competitor }) => ws === workspaceId && competitor === id)
          .map(({ topic, feature }) => ({ competitorKey: key, topic, ...(feature && { feature }) })),
      ] : [];
      if (addresses.length || reconsider.length || description.products.includes(seller)) {
        const prior = byWorkspace.get(workspaceId);
        const draft = {
          workspaceId, changeIds: [change.changeId],
          targets: addresses.map(({ materialKey, locator }) => ({ materialKey, locators: [locator] })),
          reconsider, unsafe: unsafeChanges.has(change.kind) ? addresses : [],
        };
        byWorkspace.set(workspaceId, mergeRebuildJobs(prior ? [prior, draft] : [draft]));
      }
    }
    return [...byWorkspace.values()];
  });
}
