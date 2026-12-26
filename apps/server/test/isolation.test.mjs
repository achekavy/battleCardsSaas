import assert from "node:assert/strict";
import test from "node:test";
import { runCommand } from "../src/cli/profile.mjs";
import { seedCatalogTerms } from "../src/db/terms.mjs";
import { withWorkspace } from "../src/db/workspace.mjs";
import { submitResearchQuestion } from "../src/intake/bridge.mjs";
import { enqueueJob } from "../src/ops/jobs.mjs";
import { profileSnapshot, readProfileSnapshot } from "../src/profile/snapshot.mjs";
import { startTestPostgres } from "./helpers/postgres.mjs";

const lookup = async () => [{ address: "93.184.216.34", family: 4 }];
const tariff = { effectiveOn: "2026-01-01", inputUsdPerMillion: 3, outputUsdPerMillion: 15, cacheReadUsdPerMillion: 0.3, cacheWriteUsdPerMillion: 3.75, searchUsdPerThousand: 10 };
const secret = "acme-renewal-march";
const spaces = ["W_A", "W_B", "V", "V2"];
const markers = spaces.map((space) => ["edit", "context", "selection"].map((kind) => `private-${kind}-${space}-marker`));
const denied = { code: "42501" };
const home = "https://northstar.example.com/relay";
const pricing = "https://northstar.example.com/relay/pricing";
const monthly = "https://northstar.example.com/relay/monthly";
const tail = "Unquoted source page footer for the trace command.";
const pages = {
  [home]: "Relay is Northstar Software's platform for sales teams to route inbound leads.",
  [pricing]: "US Starter — USD 49 per seat per month, billed annually.",
  [monthly]: "US Starter — USD 65 per seat per month, billed monthly.",
};
const blankSubject = { plan: "", module: "", capability: "", system: "", object: "", action: "", mode: "", method: "", meter: "", document: "", channel: "" };
const blankConditions = { region: "", customerType: "", billing: "", currency: "", volume: "" };

function clock(start) {
  let at = Date.parse(start);
  return () => new Date(at += 100);
}

// Records every request sent to the provider.
function recordingClient(now) {
  const client = { requests: [], searches: [], messages: {} };
  client.messages.create = async (request) => {
    client.requests.push(JSON.stringify(request));
    const input = JSON.parse(request.messages[0].content);
    const isQuestion = input.mode === "question";
    const url = input.mode === "identify" ? home : isQuestion ? monthly : pricing;
    const search = isQuestion ? input.questions.map(({ text }) => text).join(" ") : null;
    if (search) client.searches.push(search);
    const draft = input.mode === "identify"
      ? { identity: [{ vendor: { name: "Northstar Software", domain: "northstar.example.com" }, verdict: "one_product", evidenceKeys: ["e"],
        products: [{ name: "Relay", formerNames: [], urls: [home], buyer: "", job: "", isMain: false }] }],
        evidence: [{ key: "e", url, locator: "", quote: pages[url], authorType: "vendor", materialType: "about", publishedAt: "" }], mentions: [] }
      : { evidence: [{ key: "e", url, locator: "", quote: pages[url], authorType: "vendor", materialType: "pricing", publishedAt: "" }],
        claims: [{ key: "price", claimId: "", section: 2, predicate: "plan.price", subject: { ...blankSubject, plan: "Starter" },
          conditions: { ...blankConditions, region: "US", currency: "USD", billing: isQuestion ? "monthly" : "annual" },
          value: { type: "money", amount: isQuestion ? 65 : 49, currency: "USD", unit: "seat", period: "month" }, vendorWording: pages[url], kind: "rule",
          effectiveFrom: "", effectiveTo: "", evidenceKeys: ["e"], limitations: "" }], events: [], gaps: [], mentions: [] };
    if (isQuestion) {
      draft.evidence.push({ ...draft.evidence[0], key: "annual", quote: pages[pricing] });
      draft.claims.push({ ...draft.claims[0], key: "annual", conditions: { ...draft.claims[0].conditions, billing: "annual" },
        value: { ...draft.claims[0].value, amount: 49 }, vendorWording: pages[pricing], evidenceKeys: ["annual"] });
    }
    const pageText = [pages[url], ...(isQuestion ? [pages[pricing]] : []), tail].join("\n");
    return {
      id: "msg", type: "message", role: "assistant", model: request.model, stop_reason: "end_turn", stop_sequence: null,
      content: [
        ...(search ? [
          { type: "server_tool_use", id: "search-monthly", name: "web_search", caller: { type: "direct" }, input: { query: search } },
          { type: "web_search_tool_result", tool_use_id: "search-monthly", content: [
            { type: "web_search_result", url, title: "Monthly pricing", encrypted_content: "opaque", page_age: "1 day" },
          ] },
        ] : []),
        { type: "server_tool_use", id: `f-${client.requests.length}`, name: "web_fetch", caller: { type: "direct" }, input: { url } },
        { type: "web_fetch_tool_result", tool_use_id: `f-${client.requests.length}`, content: { type: "web_fetch_result", url, retrieved_at: now().toISOString(),
          content: { type: "document", title: "Page", citations: null, source: { type: "text", media_type: "text/plain", data: pageText } } } },
        { type: "text", text: JSON.stringify(draft) },
      ],
      usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, server_tool_use: { web_search_requests: Number(Boolean(search)), web_fetch_requests: 1 } },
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
  const { pools } = await startTestPostgres(t, { maxConnections: 1 });
  const { kb_writer: kb, ops_worker: ops, ws_worker: workspace, migration } = pools;
  await seedCatalogTerms(kb);
  const now = clock("2026-03-01T09:00:00Z");
  const client = recordingClient(now);
  const deps = { kb, ops, client, lookup, now, config: { model: "claude-test", maxTokens: 4096, tariff } };
  const added = await runCommand(["add", home, "--live", "--max-fetches", "3"], deps);
  const productId = added.snapshot.productId;
  const day = "2026-03-01";
  const inWorkspace = (id, read) => withWorkspace(workspace, id, read, { repeatableRead: true });
  const privateRows = async (db) => (await db.query("SELECT edit, context, selection FROM ws.profile_test_marker")).rows;
  await migration.query(`
    CREATE TABLE ws.profile_test_marker (
      workspace_id text NOT NULL REFERENCES ws.workspace(id), local_id text NOT NULL,
      edit text NOT NULL, context text NOT NULL, selection text NOT NULL, PRIMARY KEY (workspace_id, local_id)
    );
    ALTER TABLE ws.profile_test_marker ENABLE ROW LEVEL SECURITY;
    ALTER TABLE ws.profile_test_marker FORCE ROW LEVEL SECURITY;
    CREATE POLICY marker_context ON ws.profile_test_marker TO ws_worker
      USING (workspace_id = ws.current_workspace_id()) WITH CHECK (workspace_id = ws.current_workspace_id());
    GRANT SELECT, INSERT, UPDATE ON ws.profile_test_marker TO ws_worker;
  `);
  for (const [index, id] of spaces.entries()) {
    const preview = id.startsWith("V");
    await inWorkspace(id, async (db) => {
      await db.query("INSERT INTO ws.workspace (id, workspace_id, kind, name, expires_at) VALUES ($1, $1, $2, $3, $4)",
        [id, preview ? "preview" : "company", `workspace-${id}`, preview ? "2026-03-02" : null]);
      await db.query("INSERT INTO ws.profile_test_marker VALUES ($1, 'same-id', $2, $3, $4)", [id, ...markers[index]]);
    });
  }

  await t.test("both companies and both previews see only their own rows on a reused connection", async () => {
    for (const [index, id] of spaces.entries()) {
      await inWorkspace(id, async (db) => {
        assert.deepEqual(await privateRows(db), [Object.fromEntries(["edit", "context", "selection"].map((key, i) => [key, markers[index][i]]))]);
        assert.deepEqual((await db.query("SELECT id FROM ws.workspace")).rows, [{ id }]);
        const foreignUpdate = await db.query("UPDATE ws.profile_test_marker SET edit = 'foreign' WHERE workspace_id <> $1 AND local_id = 'same-id'", [id]);
        assert.equal(foreignUpdate.rowCount, 0);
        assert.deepEqual(await readProfileSnapshot(db, productId, day), added.snapshot);
      });
    }
    await assert.rejects(inWorkspace("W_B", (db) => db.query("INSERT INTO ws.profile_test_marker VALUES ('W_A', 'new', 'x', 'x', 'x')")), denied);
    assert.deepEqual(await privateRows(workspace), []);
    assert.deepEqual((await workspace.query("SELECT id FROM ws.workspace")).rows, []);
    const again = await runCommand(["add", home], deps);
    assert.deepEqual(again.snapshot, added.snapshot);
    assert.equal(client.requests.length, 2);
  });

  await t.test("a question from a workspace reaches the collector only as public words", async () => {
    const { rows: [plan] } = await kb.query("SELECT id FROM kb.plan WHERE product_id = $1", [productId]);
    const request = { productId, section: 2, predicate: "plan.price", subject: { plan: plan.id }, conditions: { region: "us", currency: "USD", billing: "monthly" }, ask: "value" };
    const privateKey = await inWorkspace("W_A", async (db) => (await privateRows(db))[0].context);
    const { questionId } = await submitResearchQuestion(kb, { ...request, key: `${secret}-${privateKey}` });
    await assert.rejects(submitResearchQuestion(kb, { ...request, key: "k", note: secret }), { code: "invalid_shape" });
    await assert.rejects(submitResearchQuestion(kb, { ...request, key: "k", workspaceId: "W_A" }), { code: "invalid_shape" });
    const { rows: [stored] } = await kb.query("SELECT text FROM kb.question WHERE id = $1", [questionId]);
    const before = await profileSnapshot(kb, productId, day);
    const asked = await runCommand(["question", productId, questionId, "--live"], deps);
    assert.equal(asked.steps[0].state, "done");
    assert.deepEqual(asked.steps[0].intake.rejected, [{ key: "annual", reason: "out_of_scope" }]);
    assert.equal(asked.steps[0].intake.accepted.observations, 1);
    assert.equal(client.requests.length, 3);
    assert.deepEqual(client.searches, [stored.text]);
    const seen = await inWorkspace("W_B", (db) => readProfileSnapshot(db, productId, day));
    const fact = seen.sections[1].facts.find(({ conditions }) => conditions.billing === "monthly");
    assert.deepEqual(fact?.value, { type: "money", amount: 65, currency: "USD", unit: "seat", period: "month" });
    assert.equal(fact.evidence[0].quote, pages[monthly]);
    assert.deepEqual(seen.sections[1].facts.find(({ conditions }) => conditions.billing === "annual"), before.sections[1].facts[0]);
    assert.ok(!JSON.stringify(seen).includes(questionId));
    const publicOutputs = [
      ...client.requests, ...client.searches, JSON.stringify([added, asked, seen]),
      await dump(kb, "kb"), await dump(ops, "ops"),
    ];
    for (const marker of [secret, ...markers.flat(), ...spaces.map((id) => `workspace-${id}`)]) {
      assert.ok(publicOutputs.every((output) => !output.includes(marker)), `Private marker escaped: ${marker}`);
    }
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
    assert.equal(snapshot.includes(tail), false);
    assert.equal((await kb.query("SELECT count(*)::int AS n FROM kb.source WHERE last_text LIKE $1", [`%${tail}%`])).rows[0].n, 3);
  });

  await t.test("rechecking a known source records a new observation of its claim", async () => {
    const { rows: [source] } = await kb.query("SELECT id FROM kb.source WHERE url = $1", [pricing]);
    const checked = await runCommand(["recheck", productId, source.id, "--live"], deps);
    assert.equal(checked.steps[0].state, "done");
    assert.deepEqual(checked.steps[0].intake.rejected, []);
    assert.equal(checked.steps[0].intake.accepted.observations, 1);
    assert.deepEqual(checked.steps[0].intake.changes, []);
  });
});
