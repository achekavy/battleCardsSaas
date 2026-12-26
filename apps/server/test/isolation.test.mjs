import assert from "node:assert/strict";
import test from "node:test";
import { runCommand } from "../src/cli/profile.mjs";
import { seedCatalogTerms } from "../src/db/terms.mjs";
import { submitResearchQuestion } from "../src/intake/bridge.mjs";
import { enqueueJob } from "../src/ops/jobs.mjs";
import { profileSnapshot } from "../src/profile/snapshot.mjs";
import { startTestPostgres } from "./helpers/postgres.mjs";

const lookup = async () => [{ address: "93.184.216.34", family: 4 }];
const tariff = { effectiveOn: "2026-01-01", inputUsdPerMillion: 3, outputUsdPerMillion: 15, cacheReadUsdPerMillion: 0.3, cacheWriteUsdPerMillion: 3.75, searchUsdPerThousand: 10 };
const secret = "acme-renewal-march";
const denied = { code: "42501" };
const home = "https://northstar.example.com/relay";
const pricing = "https://northstar.example.com/relay/pricing";
const pages = {
  [home]: "Relay is Northstar Software's platform for sales teams to route inbound leads.",
  [pricing]: "US Starter — USD 49 per seat per month, billed annually.",
};
const blankSubject = { plan: "", module: "", capability: "", system: "", object: "", action: "", mode: "", method: "", meter: "", document: "", channel: "" };
const blankConditions = { region: "", customerType: "", billing: "", currency: "", volume: "" };

function clock(start) {
  let at = Date.parse(start);
  return () => new Date(at += 100);
}

// Records every request sent to the provider.
function recordingClient(now) {
  const client = { requests: [], messages: {} };
  client.messages.create = async (request) => {
    client.requests.push(JSON.stringify(request));
    const input = JSON.parse(request.messages[0].content);
    const url = input.mode === "identify" ? home : pricing;
    const draft = input.mode === "identify"
      ? { identity: [{ vendor: { name: "Northstar Software", domain: "northstar.example.com" }, verdict: "one_product", evidenceKeys: ["e"],
        products: [{ name: "Relay", formerNames: [], urls: [home], buyer: "", job: "", isMain: false }] }],
        evidence: [{ key: "e", url, locator: "", quote: pages[url], authorType: "vendor", materialType: "about", publishedAt: "" }], mentions: [] }
      : { evidence: [{ key: "e", url, locator: "", quote: pages[url], authorType: "vendor", materialType: "pricing", publishedAt: "" }],
        claims: [{ key: "price", claimId: "", section: 2, predicate: "plan.price", subject: { ...blankSubject, plan: "Starter" },
          conditions: { ...blankConditions, region: "US", currency: "USD", billing: "annual" },
          value: { type: "money", amount: 49, currency: "USD", unit: "seat", period: "month" }, vendorWording: pages[url], kind: "rule",
          effectiveFrom: "", effectiveTo: "", evidenceKeys: ["e"], limitations: "" }], events: [], gaps: [], mentions: [] };
    return {
      id: "msg", type: "message", role: "assistant", model: request.model, stop_reason: "end_turn", stop_sequence: null,
      content: [
        { type: "server_tool_use", id: `f-${client.requests.length}`, name: "web_fetch", caller: { type: "direct" }, input: { url } },
        { type: "web_fetch_tool_result", tool_use_id: `f-${client.requests.length}`, content: { type: "web_fetch_result", url, retrieved_at: now().toISOString(),
          content: { type: "document", title: "Page", citations: null, source: { type: "text", media_type: "text/plain", data: pages[url] } } } },
        { type: "text", text: JSON.stringify(draft) },
      ],
      usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, server_tool_use: { web_search_requests: 0, web_fetch_requests: 1 } },
    };
  };
  return client;
}

async function dump(pool, schema) {
  const { rows: tables } = await pool.query(
    "SELECT table_name FROM information_schema.tables WHERE table_schema = $1 AND table_type = 'BASE TABLE' ORDER BY table_name",
    [schema],
  );
  let text = "";
  for (const { table_name: table } of tables) {
    const { rows } = await pool.query(`SELECT coalesce(string_agg(row_to_json(t)::text, '\n'), '') AS data FROM ${schema}.${table} t`);
    text += rows[0].data;
  }
  return text;
}

test("isolation: no workspace input leaves its zone, and each role stays in its own", async (t) => {
  const { pools } = await startTestPostgres(t, { maxConnections: 6 });
  const { kb_writer: kb, ops_worker: ops, ws_worker: workspace } = pools;
  await seedCatalogTerms(kb);
  const now = clock("2026-03-01T09:00:00Z");
  const client = recordingClient(now);
  const deps = { kb, ops, client, lookup, now, config: { model: "claude-test", maxTokens: 4096, tariff } };
  const added = await runCommand(["add", home, "--live", "--max-fetches", "3"], deps);
  const productId = added.snapshot.productId;

  await t.test("a question from a workspace reaches the collector only as public words", async () => {
    const { rows: [plan] } = await kb.query("SELECT id FROM kb.plan WHERE product_id = $1", [productId]);
    const { questionId } = await submitResearchQuestion(kb, {
      key: secret, productId, section: 2, predicate: "plan.price", subject: { plan: plan.id }, conditions: { region: "us", currency: "USD", billing: "monthly" }, ask: "value",
    });
    await assert.rejects(submitResearchQuestion(kb, {
      key: "k", productId, section: 2, predicate: "plan.price", subject: { plan: plan.id }, ask: "value", note: secret,
    }), { code: "invalid_shape" });
    const asked = await runCommand(["question", productId, questionId, "--live"], deps);
    assert.equal(asked.steps[0].state, "done");
    assert.equal(client.requests.length, 3);
    for (const request of client.requests) assert.equal(request.includes(secret), false);
    assert.equal((await dump(kb, "kb")).includes(secret), false);
    assert.equal((await dump(ops, "ops")).includes(secret), false);
  });

  await t.test("a task cannot carry a workspace", async () => {
    await assert.rejects(enqueueJob(ops, {
      taskId: "t-ws", mode: "research", productId, sections: [2], workspaceId: "w1",
      budget: { maxSearches: 0, maxFetches: 1, deadline: "2026-03-01T10:00:00Z" }, priority: "background",
    }, { reason: "question", now: new Date("2026-03-01T09:30:00Z") }), /workspaceId/);
  });

  await t.test("roles stay in their zones", async () => {
    await assert.rejects(workspace.query("INSERT INTO kb.term (id, kind, key, label) VALUES ('x', 'system', 'x', 'X')"), denied);
    await assert.rejects(workspace.query("UPDATE kb.claim_version SET status = 'refuted'"), denied);
    await assert.rejects(kb.query("SELECT * FROM ws.workspace"), denied);
    await assert.rejects(ops.query("SELECT * FROM kb.claim"), denied);
    await assert.rejects(kb.query("SELECT * FROM ops.job"), denied);
    // The workspace role reads the public profile, and nothing more.
    const seen = await profileSnapshot(workspace, productId, "2026-03-01");
    assert.ok(seen.sections[1].facts.length > 0);
  });

  await t.test("the snapshot names no run, reason or page text", async () => {
    const snapshot = JSON.stringify(await profileSnapshot(kb, productId, "2026-03-01"));
    const { rows: runs } = await ops.query("SELECT id, batch_id, reason FROM ops.collector_run");
    assert.ok(runs.length >= 3);
    for (const { id, batch_id: batchId } of runs) {
      assert.equal(snapshot.includes(id), false);
      assert.equal(snapshot.includes(batchId), false);
    }
    assert.equal(/"(?:runId|reason|lastText|last_text)"/u.test(snapshot), false);
    assert.equal(snapshot.includes("Relay is Northstar Software's platform for sales teams to route inbound leads. "), false);
  });
});
