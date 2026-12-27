import { readFileSync } from "node:fs";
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
        VALUES ($1,$1,$2,$1,CASE WHEN $2 = 'preview' THEN clock_timestamp() + interval '30 days' END)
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
    if (input.rowsToWrite && !input.rowsToWrite.includes("s2.row:summary:shortlist")) {
      return { scenarios: [], gaps: [], rows: [], cards: [] };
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

// ---------------------------------------------------------------------------
// The full control world: every fact of the control profiles goes through the
// real intake, and the scripted model answers through the real Messages adapter.

export async function controlWorld(pools) {
  const { profiles, scenarios, expected } = loadPairFixtures();
  const world = await intakePairFixtures(pools, profiles);
  const ws = pools.ws_worker;
  const create = (id, seller, kind = "company") => withWorkspace(ws, id, async (tx) => {
    await tx.query(`
      INSERT INTO ws.workspace (id,workspace_id,kind,name,expires_at)
      VALUES ($1,$1,$2,$1,CASE WHEN $2 = 'preview' THEN clock_timestamp() + interval '30 days' END)
    `, [id, kind]);
    await tx.query("INSERT INTO ws.sales_context (workspace_id,seller_product_id) VALUES ($1,$2)", [id, seller]);
  });
  return { ...world, profiles, scenarios, expected, create, deps: { ws, kb: pools.kb_writer, impact: pools.impact_reader, ops: pools.ops_worker } };
}

const lead = (topic) => [`Tell me about ${topic}.`, `How do you handle ${topic}?`, `They look better on ${topic}.`, `We already like their ${topic}.`, `Why would ${topic} matter to us?`];


// Writes the vendor's own wording of every offered fact and one card per control
// situation. `situationsOf(input)` picks the control situations for the pair.
export function controlModel({ profiles, situationsOf, gapsOf = () => [] }) {
  const wordings = new Map(Object.entries(profiles.claims).map(([key, claim]) => [key, claim.vendorWording]));
  const join = (list) => list.map((entry, index) => ({ ...entry, text: `${index ? "; " : ""}${entry.text}` }));
  return ({ stage, input }) => {
    if (stage === "verify") return modelDouble([])({ stage, input });
    if (stage === "brief") {
      const rows = input.rows.map(({ key, section, supports }) => ({
        key, section, side: "seller", parts: join(supports.map((fact) => part(fact.vendorWording, [fact.key]))),
      }));
      if (input.events.length) rows.push({
        key: "s8.row:events", section: 8, side: "seller",
        parts: join(input.events.map(({ key, kind, customer, participants }) => {
          const name = input.product.name;
          const role = participants.find((participant) => participant.name === name)?.role;
          const action = kind === "switched" ? (role === "from" ? "switched away from" : "switched to")
            : role === "chosen" ? "chose" : "considered";
          return part(`${customer} ${action} ${name}`, [key]);
        })),
      });
      return { rows, gaps: [] };
    }

    const offered = input.rows.filter(({ key }) => !input.rowsToWrite || input.rowsToWrite.includes(key));
    const rows = offered.flatMap((row) => ["seller", "competitor"].filter((side) => row[side].length).map((side) => ({
      key: row.key, section: row.section, side, parts: join(row[side].map((fact) => part(fact.vendorWording, [fact.key]))),
    })));
    const story = ({ key, kind, customer, roles, amongOtherOptions }) => {
      const product = (role) => roles.find((entry) => entry.role === role)?.product;
      return part(kind === "switched" ? `${customer} switched from ${product("from")} to ${product("to")}`
        : `${customer} considered ${product("considered")}${amongOtherOptions ? " among other options" : ""} and chose ${product("chosen")}`, [key]);
    };
    const mayWrite = (key) => !input.rowsToWrite || input.rowsToWrite.includes(key);
    if (input.events.length && mayWrite("s8.row:events")) rows.push({ key: "s8.row:events", section: 8, side: "both", parts: join(input.events.map(story)) });

    const supportsOf = (keys) => input.rows.flatMap((row) => [...row.seller, ...row.competitor].map((fact) => ({ ...fact, row: row.key })))
      .filter(({ vendorWording }) => keys.some((key) => wordings.get(key) === vendorWording));
    const cards = [];
    for (const control of situationsOf(input)) {
      const situation = input.situations.find(({ key }) => key === control.key);
      if (!situation) continue;
      const facts = supportsOf(Object.values(control.supports ?? {}).flat());
      const quoted = [...new Map(facts.map((fact) => [fact.vendorWording, part(fact.vendorWording, [fact.key])])).values()];
      if (control.events) quoted.unshift(...input.events.map(story));
      const home = { price: "s5.row:", reputation: "s8.row:", feature: "s6.row:features:", integrations: "s6.row:integrations:" }[control.topic] ?? `s6.row:${control.topic}:`;
      const outside = facts.some(({ row }) => !row.startsWith(home));
      let rowKeys;
      if (control.topic === "summary") {
        rowKeys = ["s2.row:summary:shortlist"];
        rows.push({ key: rowKeys[0], section: 2, side: "both", parts: join(quoted) });
      } else if (control.key === "price:volume" && input.calculations.length === 2) {
        const [a, b] = input.calculations;
        const total = ({ key, result }, plan) => ({ ...part(`${plan} comes to ${result.currency === "USD" ? "$" : "€"}${result.value.toLocaleString("en-US")} a year`), calculationKey: key });
        quoted.unshift(total(a, "Scale"), total(b, "Activate"));
        rowKeys = ["s5.row:plan:price"];
        rows.push({ key: rowKeys[0], section: 5, side: "both", parts: join(quoted) });
      } else if (outside && control.topic !== "reputation") {
        // A comparison that also needs facts of another section is written as a row of its own topic.
        rowKeys = [facts.find(({ row }) => row.startsWith(home)).row];
        rows.push({ key: rowKeys[0], section: Number(home[1]), side: "both", parts: join(quoted) });
      } else {
        rowKeys = [...new Set([...facts.map(({ row }) => row), ...(control.events ? ["s8.row:events"] : [])])];
      }
      cards.push({
        situationKey: control.key, topic: control.topic, feature: control.feature ?? "", rowKeys,
        title: `"${control.leadSays}"`, leadSays: lead(control.key.replace(/[^a-z]+/g, " ").trim()),
        say: [quoted[0]], points: quoted.length > 1 ? quoted.slice(0, 3).map((entry) => ({ parts: [entry] })) : [{ parts: quoted }, { parts: [part("Ask which part matters most")] }],
        ask: [part("What should happen next for your team?")],
      });
    }
    return { scenarios: [], rows, cards, gaps: gapsOf(input) };
  };
}

// The scripted answers behind a Messages client: the real adapter checks the
// request, the budget, the usage and the strict schema of every answer.
export function messagesClient(model, requests = []) {
  return { requests, messages: { async create(request) {
    const input = JSON.parse(request.messages[0].content);
    requests.push({ stage: input.stage, input, request });
    const value = await model({ stage: input.stage, input });
    return {
      id: "msg", type: "message", role: "assistant", model: request.model, stop_reason: "end_turn",
      content: [{ type: "thinking", thinking: "", signature: "test" }, { type: "text", text: JSON.stringify(value) }],
      usage: { input_tokens: 1000, output_tokens: 500, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    };
  } } };
}

export const paidSettings = () => {
  const { settings, tariff } = JSON.parse(readFileSync(new URL("../fixtures/pair/messages.json", import.meta.url), "utf8"));
  return { ...settings, maxTokens: 64_000, tariff };
};
