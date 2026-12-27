// The preview's comparison starts from the seller's published buyer and job.
// An ambiguous or conditional description cannot supply a general default.
export function salesContext(snapshot) {
  const facts = snapshot.sections[0].facts;
  const unique = (predicate) => {
    const values = new Set(facts.filter((fact) => fact.predicate === predicate && fact.value.type === "text"
      && Object.keys(fact.conditions).length === 0 && Object.keys(fact.subject).length === 0
      && ["rule", "vendor_claim"].includes(fact.kind)).map((fact) => fact.value.text.trim()).filter(Boolean));
    return values.size === 1 ? values.values().next().value : null;
  };
  return {
    sellerProductId: snapshot.productId,
    leadTask: unique("product.job"),
    segment: unique("product.buyer"),
    market: unique("product.market"),
    assumed: true,
  };
}

// The caller has locked and checked the preview root in this transaction.
export async function saveSalesContext(client, context) {
  await client.query(`
    INSERT INTO ws.sales_context (workspace_id, seller_product_id, lead_task, segment, market, assumed)
    VALUES (ws.current_workspace_id(), $1, $2, $3, $4, $5)
    ON CONFLICT (workspace_id) DO UPDATE SET seller_product_id = EXCLUDED.seller_product_id,
      lead_task = EXCLUDED.lead_task, segment = EXCLUDED.segment, market = EXCLUDED.market, assumed = EXCLUDED.assumed
  `, [context.sellerProductId, context.leadTask, context.segment, context.market, context.assumed]);
}
