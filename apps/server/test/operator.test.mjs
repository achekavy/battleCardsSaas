import assert from "node:assert/strict";
import test from "node:test";
import { runCommand } from "../src/cli/profile.mjs";
import { seedCatalogTerms } from "../src/db/terms.mjs";
import { enqueueJob } from "../src/ops/jobs.mjs";
import { processNextJob } from "../src/ops/worker.mjs";
import { startTestPostgres } from "./helpers/postgres.mjs";

const lookup = async () => [{ address: "93.184.216.34", family: 4 }];
const tariff = {
  effectiveOn: "2026-01-01", inputUsdPerMillion: 3, outputUsdPerMillion: 15, cacheReadUsdPerMillion: 0.3,
  cacheWriteUsdPerMillion: 3.75, searchUsdPerThousand: 10,
};
const home = "https://northstar.example.com/relay";
const pricing = "https://northstar.example.com/relay/pricing";
const pages = {
  [home]: "Relay is Northstar Software's platform for sales teams to route inbound leads.",
  [pricing]: "US Starter — USD 49 per seat per month, billed annually.",
};
const blankSubject = { plan: "", module: "", capability: "", system: "", object: "", action: "", mode: "", method: "", meter: "", document: "", channel: "" };
const blankConditions = { region: "", customerType: "", billing: "", currency: "", volume: "" };

// A ticking clock: every reading of time moves it on, so reads fall inside their calls.
function clock(start) {
  let at = Date.parse(start);
  return {
    now: () => new Date(at += 100),
    skip: (ms) => { at += ms; },
  };
}

// A substitute Messages client: reads one page per call and answers in the strict draft shape.
function fakeClient(time) {
  const client = { calls: [], messages: {} };
  client.inputs = [];
  client.messages.create = async (request) => {
    const input = JSON.parse(request.messages[0].content);
    client.calls.push(input.mode);
    client.inputs.push(input);
    const url = input.mode === "identify" ? input.target.url : pricing;
    const text = input.mode === "identify" ? pages[home] : pages[url];
    const retrievedAt = time.now().toISOString();
    const draft = input.mode === "identify"
      ? { identity: [{ vendor: { name: "Northstar Software", domain: new URL(url).hostname }, verdict: "one_product", evidenceKeys: ["e"],
        products: [{ name: "Relay", formerNames: [], urls: [url], buyer: "", job: "", isMain: true }] }],
        evidence: [{ key: "e", url, locator: "", quote: text, authorType: "vendor", materialType: "about", publishedAt: "" }], mentions: [] }
      : { evidence: [{ key: "e", url, locator: "", quote: text, authorType: "vendor", materialType: "pricing", publishedAt: "" }],
        claims: [{ key: "price", claimId: input.claims?.[0]?.claimId ?? "", section: 2, predicate: "plan.price", subject: { ...blankSubject, plan: "Starter" },
          conditions: { ...blankConditions, region: "US", currency: "USD", billing: "annual" },
          value: { type: "money", amount: 49, currency: "USD", unit: "seat", period: "month" }, vendorWording: text, kind: "rule",
          effectiveFrom: "", effectiveTo: "", evidenceKeys: ["e"], limitations: "" }],
        events: [], gaps: [], mentions: [] };
    return {
      id: `msg-${client.calls.length}`, type: "message", role: "assistant", model: request.model, stop_reason: "end_turn", stop_sequence: null,
      content: [
        { type: "server_tool_use", id: `fetch-${client.calls.length}`, name: "web_fetch", caller: { type: "direct" }, input: { url } },
        { type: "web_fetch_tool_result", tool_use_id: `fetch-${client.calls.length}`, content: {
          type: "web_fetch_result", url, retrieved_at: retrievedAt,
          content: { type: "document", title: "Page", citations: null, source: { type: "text", media_type: "text/plain", data: text } },
        } },
        { type: "text", text: JSON.stringify(draft) },
      ],
      usage: { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 0, cache_creation_input_tokens: 0,
        server_tool_use: { web_search_requests: input.mode === "identify" ? 1 : 0, web_fetch_requests: 1 } },
    };
  };
  return client;
}

test("operator commands research one address end to end and never pay by accident", async (t) => {
  const { pools } = await startTestPostgres(t, { maxConnections: 6 });
  const kb = pools.kb_writer;
  const ops = pools.ops_worker;
  await seedCatalogTerms(kb);
  const time = clock("2026-03-01T09:00:00Z");
  const client = fakeClient(time);
  const config = { model: "claude-test", maxTokens: 4096, tariff };
  const deps = { kb, ops, client, config, lookup, now: time.now };
  const run = (...argv) => runCommand(argv, deps);
  const jobs = async () => (await ops.query("SELECT id, payload, status, error FROM ops.job ORDER BY created_at, id")).rows;

  await t.test("without --live nothing is paid; the job waits", async () => {
    const queued = await run("add", home, "--max-fetches", "3");
    assert.equal(queued.state, "queued");
    assert.equal(client.calls.length, 0);
    const worked = await run("work");
    assert.deepEqual(worked.steps.map(({ state }) => state), ["not_live"]);
    assert.equal(client.calls.length, 0);
    // A live switch without a tariff is still not a paid call.
    const noTariff = await runCommand(["work", "--live"], { ...deps, config: { ...config, tariff: undefined } });
    assert.deepEqual(noTariff.steps.map(({ state }) => state), ["not_live"]);
    assert.equal(client.calls.length, 0);
  });

  let productId;
  await t.test("one address without a pair gives a profile; research uses what identify left", async () => {
    const added = await run("add", home, "--live", "--max-fetches", "3");
    assert.equal(added.state, "profile");
    assert.deepEqual(client.calls, ["identify", "research"]);
    assert.deepEqual(client.inputs[0], { mode: "identify", target: { url: home } });
    assert.deepEqual(client.inputs[1].product, { name: "Relay", urls: [home] });
    assert.deepEqual(Object.keys(client.inputs[1]).sort(), ["checklist", "mode", "plans", "product", "questions", "terms"]);
    productId = added.snapshot.productId;
    assert.equal(added.snapshot.name, "Relay");
    assert.equal(added.snapshot.sections.length, 9);
    assert.ok(added.snapshot.sections[1].facts.some(({ predicate }) => predicate === "plan.price"));
    const [identify, research] = await jobs();
    assert.equal(identify.payload.mode, "identify");
    assert.equal(research.payload.mode, "research");
    // Identify read one page out of three, so research may read at most two.
    assert.deepEqual(research.payload.budget, { maxSearches: 4, maxFetches: 2, deadline: identify.payload.budget.deadline });
    assert.equal(research.status, "done");
  });

  await t.test("the same address again costs nothing and returns the same profile", async () => {
    const before = (await jobs()).length;
    const again = await run("add", "https://northstar.example.com/relay?utm_source=ad", "--live");
    assert.equal(again.state, "profile");
    assert.equal(again.snapshot.productId, productId);
    assert.equal(client.calls.length, 2);
    assert.equal((await jobs()).length, before);
  });

  await t.test("an ambiguous shared domain asks for a choice", async () => {
    const { rows: [evidence] } = await kb.query("SELECT id FROM kb.evidence LIMIT 1");
    await kb.query(`
      INSERT INTO kb.vendor (id, name, main_domain) VALUES ('shared', 'Shared', 'shared.example.com');
      INSERT INTO kb.product (id, vendor_id, name) VALUES ('alpha', 'shared', 'Alpha'), ('beta', 'shared', 'Beta');
    `);
    for (const [id, path] of [["alpha", "/alpha"], ["beta", "/beta"]]) {
      await kb.query(`
        INSERT INTO kb.product_domain (host, path_prefix, product_id, url, evidence_id, valid_from)
        VALUES ('shared.example.com', $2, $1, $3, $4, '2026-03-01T00:00:00Z')
      `, [id, path, `https://shared.example.com${path}`, evidence.id]);
    }
    const choice = await run("add", "https://shared.example.com/", "--live");
    assert.equal(choice.state, "needs_choice");
    assert.deepEqual(choice.candidates.map(({ name }) => name), ["Alpha", "Beta"]);
    assert.equal(client.calls.length, 2);
  });

  await t.test("narrow research, a question and a recheck run in their own scope", async () => {
    const narrow = await run("research", "--product", productId, "--sections", "2", "--live");
    assert.equal(narrow.steps[0].state, "done");
    const { rows: [question] } = await kb.query(
      "SELECT id FROM kb.question WHERE product_id = $1 AND predicate = 'plan.price' AND subject <> '{}' LIMIT 1", [productId],
    );
    const asked = await run("question", productId, question.id, "--live");
    assert.equal(asked.steps[0].state, "done");
    const { rows: [source] } = await kb.query("SELECT id FROM kb.source WHERE url = $1", [pricing]);
    await kb.query("UPDATE kb.source SET last_text = 'synthetic archived page' WHERE id = $1", [source.id]);
    const rechecked = await run("recheck", productId, source.id, "--live");
    assert.equal(rechecked.steps[0].state, "done");
    assert.deepEqual(client.calls.slice(2), ["research", "question", "recheck"]);
    const recheckInput = client.inputs.at(-1);
    assert.deepEqual(recheckInput.product, { name: "Relay" });
    assert.deepEqual(recheckInput.sources, [{ url: pricing }]);
    assert.deepEqual(recheckInput.claims[0].evidence, [{ url: pricing, quote: pages[pricing] }]);
    assert.doesNotMatch(JSON.stringify(recheckInput), /synthetic archived page|workspaceId|runId|reason/);
    const modes = (await jobs()).slice(-3).map(({ payload }) => [payload.mode, payload.sections ?? payload.questionIds ?? payload.sources.map(({ sourceId }) => sourceId)]);
    assert.deepEqual(modes, [["research", [2]], ["question", [question.id]], ["recheck", [source.id]]]);
  });

  await t.test("a crash after the intake commit does not call the API again", async () => {
    const calls = client.calls.length;
    await assert.rejects(runCommand(["research", productId, "--sections", "2", "--live"], {
      ...deps, afterIntake: async () => { throw new Error("worker crashed"); },
    }), /worker crashed/);
    assert.equal(client.calls.length, calls + 1);
    time.skip(60_000);
    const recovered = await run("work", "--live");
    assert.deepEqual(recovered.steps.map(({ state }) => state), ["recovered"]);
    assert.equal(client.calls.length, calls + 1);
    assert.equal((await jobs()).at(-1).status, "done");
  });

  await t.test("history and traces need no API key", async () => {
    const history = await runCommand(["history", productId], { kb, ops });
    assert.ok(history.decisions.some(({ kind }) => kind === "register"));
    assert.ok(history.changes.some(({ predicate }) => predicate === "plan.price"));
    assert.ok(history.spending);
    const shown = await runCommand(["show", productId, "2026-03-01"], { kb, ops, now: time.now });
    const evidenceId = shown.snapshot.sections[1].facts[0].evidence[0].evidenceId;
    const traced = await runCommand(["evidence", evidenceId], { kb });
    assert.equal(traced.trace.url, pricing);
  });

  await t.test("future tariffs, missing models and missing token limits leave no run", async () => {
    const queued = await run("research", productId, "--sections", "2");
    const calls = client.calls.length;
    for (const configOverride of [
      { model: undefined }, { maxTokens: undefined }, { tariff: { ...tariff, effectiveOn: "2026-03-02" } },
    ]) {
      const worked = await runCommand(["work", "--live"], { ...deps, config: { ...config, ...configOverride } });
      assert.equal(worked.steps[0].state, "not_live");
      assert.equal(client.calls.length, calls);
      assert.equal((await jobs()).at(-1).status, "queued");
      const { rowCount } = await ops.query("SELECT 1 FROM ops.collector_run WHERE job_id = $1", [queued.jobId]);
      assert.equal(rowCount, 0);
    }
    await run("work", "--live");
  });

  await t.test("a recovered identify schedules one research with the original deadline and remaining fetches", async () => {
    const url = "https://second.example.com/relay";
    const calls = client.calls.length;
    await assert.rejects(runCommand(["add", url, "--live", "--max-fetches", "3"], {
      ...deps, afterIntake: async () => { throw new Error("worker crashed"); },
    }), /worker crashed/);
    const identify = (await jobs()).at(-1);
    time.skip(31_000);
    const recovered = await run("work", "--live");
    assert.equal(recovered.steps[0].state, "recovered");
    assert.deepEqual(client.calls.slice(calls), ["identify", "research"]);
    const research = (await jobs()).at(-1);
    assert.equal(research.payload.mode, "research");
    assert.deepEqual(research.payload.budget, { maxSearches: 4, maxFetches: 2, deadline: identify.payload.budget.deadline });
  });

  await t.test("a recheck cannot hand the collector a source from another product", async () => {
    const { rows: [source] } = await kb.query("SELECT id FROM kb.source WHERE url = $1", [pricing]);
    const calls = client.calls.length;
    const queued = await run("recheck", "alpha", source.id);
    const step = await processNextJob({ ...deps, jobId: queued.jobId, config: { ...config, live: true } });
    assert.equal(step.state, "invalid_task");
    assert.equal(client.calls.length, calls);
    assert.equal((await jobs()).find(({ id }) => id === queued.jobId).status, "failed");
  });

  await t.test("a paid call is durably marked before dispatch and an unknown charge cannot be replayed", async () => {
    const queued = await run("research", productId, "--sections", "2");
    let pending;
    const broken = { messages: { create: async () => {
      const { rows: [run] } = await ops.query(
        "SELECT id, unknown_usage_attempts FROM ops.collector_run WHERE job_id = $1", [queued.jobId],
      );
      pending = run.unknown_usage_attempts;
      throw new Error("connection lost");
    } } };
    const opts = { ...deps, jobId: queued.jobId, config: { ...config, live: true } };
    const first = await processNextJob({ ...opts, client: broken });
    assert.equal(first.state, "usage_unknown");
    const { rows: [record] } = await ops.query(
      "SELECT status, unknown_usage_attempts FROM ops.collector_run WHERE job_id = $1", [queued.jobId],
    );
    assert.equal(record.status, "incomplete");
    assert.equal(record.unknown_usage_attempts.length, 1);
    const { rowCount } = await ops.query("SELECT 1 FROM ops.usage WHERE job_id = $1", [queued.jobId]);
    assert.equal(rowCount, 0);

    await ops.query("UPDATE ops.job SET status = 'queued', finished_at = NULL WHERE id = $1", [queued.jobId]);
    const calls = client.calls.length;
    assert.equal((await processNextJob(opts)).state, "usage_unknown");
    assert.equal(client.calls.length, calls);
    assert.deepEqual(pending, record.unknown_usage_attempts);
  });

  await t.test("a queued identify can send only a verified public URL", async () => {
    const calls = client.calls.length;
    const now = time.now();
    const job = await enqueueJob(ops, {
      taskId: "restricted-url", mode: "identify", target: { url: "https://example.com/?access_token=synthetic" },
      budget: { maxSearches: 1, maxFetches: 1, deadline: new Date(+now + 60_000).toISOString() }, priority: "interactive",
    }, { reason: "initial", now });
    const step = await processNextJob({ ...deps, jobId: job.id, config: { ...config, live: true } });
    assert.equal(step.state, "invalid_task");
    assert.equal(client.calls.length, calls);
  });

  await t.test("live research of one address leaves other queued jobs alone", async () => {
    const unrelated = await run("research", productId, "--sections", "2");
    const calls = client.calls.length;
    const result = await run("research", "https://third.example.com/relay", "--live");
    assert.equal(result.state, "profile");
    assert.deepEqual(client.calls.slice(calls), ["identify", "research"]);
    assert.equal((await jobs()).find(({ id }) => id === unrelated.jobId).status, "queued");
  });
});
