import { withWorkspace } from "../../src/db/workspace.mjs";
import { intakePairFixtures, loadPairFixtures } from "./pair.mjs";

export const datedNow = () => new Date("2026-12-23T20:00:00Z");
export const part = (text, supportKeys = []) => ({ text, supportKeys, calculationKey: "", assumption: "" });

export async function smallPairWorld(pools) {
  const { profiles } = loadPairFixtures();
  for (const value of Object.values(profiles.products)) {
    value.claims = value.claims.filter((key) => profiles.claims[key].predicate === "product.job");
    value.events = [];
    value.gaps = [];
  }
  const world = await intakePairFixtures(pools, profiles);
  const ws = pools.ws_worker;
  async function create(id, seller = world.productIds.alpha, kind = "company") {
    await withWorkspace(ws, id, async (tx) => {
      await tx.query(`
        INSERT INTO ws.workspace (id,workspace_id,kind,name,expires_at)
        VALUES ($1,$1,$2,$1,CASE WHEN $2 = 'preview' THEN '2026-12-24T00:00Z'::timestamptz END)
      `, [id, kind]);
      await tx.query("INSERT INTO ws.sales_context (workspace_id,seller_product_id) VALUES ($1,$2)", [id, seller]);
    });
  }
  return { ...world, create, deps: { ws, kb: pools.kb_writer, impact: pools.impact_reader, ops: pools.ops_worker } };
}

export function modelDouble(calls, { unavailable = false } = {}) {
  return async ({ stage, input }) => {
    calls.push({ stage, input });
    if (stage === "verify") {
      return { reviews: input.text.map(({ materialKey, locator, text, links }) => ({
        materialKey, locator, usable: true, problem: "",
        fragments: links.map(({ range, supportKeys, calculationKey }) => ({
          text: range === "all" ? text : Array.from(text).slice(...range.split("-").map(Number)).join(""),
          supportKeys, calculationKey: calculationKey ?? "", verdict: "supported",
        })),
      })) };
    }
    if (stage === "brief") {
      return { rows: input.rows.map(({ key, section, supports }) => ({
        key, section, side: "seller", parts: supports.map((basis) => part(basis.value.text ?? basis.quotes[0], [basis.key])),
      })), gaps: [] };
    }
    const row = input.rows.find(({ section, seller, competitor }) => section === 1 && seller.length && competitor.length &&
      seller[0].predicate === "product.job");
    if (!row || unavailable) {
      return {
        rows: [], cards: [], scenarios: [],
        gaps: [{ topic: "summary", feature: "", code: "no_shared_job", explanation: "Which task matters to your team?", conditionKeys: [] }],
      };
    }
    const a = row.seller[0];
    const b = row.competitor[0];
    const key = "s2.row:summary:shortlist";
    return {
      scenarios: [], gaps: [],
      rows: [{ key, section: 2, side: "both", parts: [part(a.value.text, [a.key]), part(` / ${b.value.text}`, [b.key])] }],
      cards: [{
        situationKey: "summary:shortlist", topic: "summary", feature: "",
        rowKeys: [key], title: '"How do these approaches compare?"',
        leadSays: ["Can we compare?", "Help me decide.", "Which should we use?", "Can you explain the fit?", "Which is useful here?"],
        say: [part(a.value.text, [a.key])],
        points: [{ parts: [part(a.value.text, [a.key])] }, { parts: [part(b.value.text, [b.key])] }],
        ask: [part("What would your team do with that information?")],
      }],
    };
  };
}

export const pairInput = (productId, context = { leadTask: "Identify visiting companies" }) => ({
  competitor: { kind: "product", productId }, context,
});
