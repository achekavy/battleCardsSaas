import assert from "node:assert/strict";
import test from "node:test";
import { withWorkspace } from "../src/db/workspace.mjs";
import { prepareComparison } from "../src/pair/request.mjs";
import { intakePairFixtures, loadPairFixtures } from "./helpers/pair.mjs";
import { startTestPostgres } from "./helpers/postgres.mjs";

test("prepare a pair in a trusted workspace with dated snapshots and owned context", async (t) => {
  const { pools } = await startTestPostgres(t);
  const { profiles } = loadPairFixtures();
  const { productIds } = await intakePairFixtures(pools, profiles);
  const worker = pools.ws_worker;
  const create = (id, seller) => withWorkspace(worker, id, async (client) => {
    await client.query("INSERT INTO ws.workspace (id, workspace_id, kind, name) VALUES ($1,$1,'company',$1)", [id]);
    await client.query("INSERT INTO ws.sales_context (workspace_id, seller_product_id) VALUES ($1,$2)", [id, seller]);
  });
  await create("W_A", productIds.alpha);
  await create("W_B", productIds.bravo);
  const input = {
    asOf: profiles.asOf,
    competitor: { kind: "product", productId: productIds.bravo },
    context: { market: "United States", segment: "New Customer", volume: "1000 identified-company/month" },
  };
  const [first, second] = await Promise.all([
    prepareComparison(worker, "W_A", input),
    prepareComparison(worker, "W_A", input),
  ]);
  assert.equal(first.competitorId, second.competitorId);
  assert.equal(first.request.competitor.key, "leadfeeder");
  assert.equal(first.sellerSnapshot.asOf, first.competitorSnapshot.asOf);
  assert.equal(first.context.region, "us");
  assert.equal(first.context.customerType, "new-customer");
  assert.equal(first.volume.perMonth[0], 1000);
  assert.equal(first.request.context.assumed, true);
  const partial = await prepareComparison(worker, "W_A", {
    ...input, context: { leadTask: "Send companies to CRM", volume: "around 1,000" },
    scope: { brief: false, document: true, topics: ["integrations"] },
  });
  assert.equal(partial.request.context.assumed, false);
  assert.equal(partial.volume, null);
  const otherPlan = (await pools.kb_writer.query("SELECT id FROM kb.plan WHERE product_id = $1 LIMIT 1", [productIds.charlie])).rows[0].id;
  for (const [overrides, code] of [
    [{ workspaceId: "W_B" }, "workspace_mismatch"],
    [{ sellerProductId: productIds.bravo }, "seller_unavailable"],
    [{ competitor: { kind: "product", productId: productIds.alpha } }, "same_product"],
    [{ competitor: { kind: "build" } }, "product_pair_required"],
    [{ competitor: { kind: "status_quo" } }, "product_pair_required"],
    [{ context: { plans: [otherPlan] } }, "plan_unavailable"],
    [{ current: { briefVersionId: "made-up", cards: [] } }, "version_unavailable"],
    [{ targets: [{ materialKey: "doc:someone-else" }] }, "material_unavailable"],
  ]) await assert.rejects(prepareComparison(worker, "W_A", { ...input, ...overrides }), { code });
  await assert.rejects(prepareComparison(worker, "W_B", input), { code: "same_product" });
  await assert.rejects(prepareComparison(worker, "unknown", input), { code: "workspace_unavailable" });
});
