import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { withWorkspace } from "../src/db/workspace.mjs";
import { createPool } from "../src/db/pool.mjs";
import { dispatchPending } from "../src/ops/dispatch.mjs";
import { processPreviewJob } from "../src/ops/preview-worker.mjs";
import { processNextJob } from "../src/ops/worker.mjs";
import { readProfileSnapshot } from "../src/profile/snapshot.mjs";
import { deliverPreview, previewBatch } from "./helpers/preview.mjs";
import { buildFindingBatch } from "../src/collector/batch.mjs";
import { createReadLog } from "../src/collector/read-log.mjs";
import { validateDraft } from "../src/collector/draft-schema.mjs";
import { claimPreviewJob, enqueuePreviewJob } from "../src/ops/preview-jobs.mjs";
import { processPairJob } from "../src/ops/pair-worker.mjs";
import { queuePublicQuestion } from "../src/ops/questions.mjs";
import { runComparisons } from "../src/pair/run.mjs";
import { readPublicCandidates } from "../src/preview/candidates.mjs";
import { expirePreview } from "../src/preview/expire.mjs";
import { readRelease, readReleaseRow } from "../src/release/read.mjs";
import { acceptPairBatch, buildBatch } from "./helpers/pair.mjs";
import { datedNow, controlModel, controlWorld, modelDouble, paidSettings, pairInput } from "./helpers/pair-run.mjs";
import { address, addressKey, advance, exportedFiles, fingerprint, lookup, localPreview, marks, modelFor, readRun, scan, snapshot, sortedDump } from "./helpers/preview-isolation.mjs";
import { startTestPostgres } from "./helpers/postgres.mjs";

const day = 86_400_000;
const alpha = "https://snitcher.example.com/";
const bravo = "https://leadfeeder.example.com/";
const now = () => new Date();
const jsonResponse = {
  policy: "no-store", type: "application/json; charset=utf-8", referrer: "no-referrer", retryAfter: null,
};
const missing = { status: 404, ...jsonResponse, body: { error: "not_found" } };

function statusContent({ body: { previewId, timings, ...body }, ...response }) {
  // Keep which milestones appeared. The local HTTP server and DB own elapsed time.
  for (const [key, value] of Object.entries(timings)) {
    assert.ok(Number.isSafeInteger(value) && value >= 0, key);
  }
  return { ...response, body: { ...body, milestoneKeys: Object.keys(timings).sort() } };
}

function callFingerprints(requests) {
  const fit = requests.filter(({ input }) => input.candidate);
  const brief = requests.filter(({ stage }) => stage === "brief");
  const pair = requests.filter(({ stage }) => stage === "pair");
  assert.ok(fit.length, "selection is exercised");
  assert.equal(brief.length, 1, "one independently built brief");
  assert.ok(pair.length, "pair assembly is exercised");
  // Pair builder lanes can be scheduled in either order. Compare every request.
  return requests.map(({ request }) => fingerprint(request)).sort();
}

async function schemaMatrix(pools, tables) {
  const { migration: admin, kb_writer: kb, ops_worker: ops, impact_reader: impact } = pools;
  const { rows: protectedTables } = await admin.query(`
    SELECT c.relname AS name, a.attnotnull AS required, c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced,
      p.qual, p.with_check
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    LEFT JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'workspace_id' AND NOT a.attisdropped
    LEFT JOIN pg_policies p ON p.schemaname = n.nspname AND p.tablename = c.relname
      AND p.roles = ARRAY['ws_worker']::name[] AND p.cmd = 'ALL'
    WHERE n.nspname = 'ws' AND c.relkind IN ('r', 'p') ORDER BY c.relname
  `);
  assert.deepEqual(protectedTables.map(({ name }) => name), tables);
  for (const { name, required, enabled, forced, qual, with_check: write } of protectedTables) {
    assert.ok(required && enabled && forced, name);
    assert.match(qual, /workspace_id = ws\.current_workspace_id\(\)/, name);
    assert.match(write, /workspace_id = ws\.current_workspace_id\(\)/, name);
    for (const role of [kb, ops]) await assert.rejects(role.query(`SELECT * FROM ws."${name}"`), { code: "42501" });
  }
  const { rows: [roles] } = await admin.query(`
    SELECT count(*)::int AS total, bool_or(rolsuper OR rolbypassrls OR rolinherit) AS elevated
    FROM pg_roles WHERE rolname IN ('kb_writer', 'ws_worker', 'impact_reader', 'ops_worker')
  `);
  assert.deepEqual(roles, { total: 4, elevated: false });
  await assert.rejects(pools.ws_worker.query("UPDATE kb.product SET name = name WHERE false"), { code: "42501" });
  for (const relation of ["material_version", "access_link", "preview_run", "release"]) {
    await assert.rejects(impact.query(`SELECT * FROM ws.${relation}`), { code: "42501" });
  }
  await assert.rejects(impact.query("SELECT reason, objection_context FROM ws.competitor"), { code: "42501" });
  await assert.rejects(impact.query("UPDATE ws.competitor SET reason = 'test'"), { code: "42501" });
  assert.ok((await impact.query("SELECT workspace_id, product_id FROM ws.competitor")).rowCount > 0);
  const { rows: forbidden } = await admin.query(`
    SELECT table_name FROM information_schema.columns WHERE table_schema = 'kb' AND column_name = 'workspace_id'
    UNION ALL
    SELECT conname FROM pg_constraint
    WHERE contype = 'f' AND connamespace = 'kb'::regnamespace
      AND confrelid IN (SELECT oid FROM pg_class WHERE relnamespace = 'ws'::regnamespace)
  `);
  assert.deepEqual(forbidden, []);
}

async function rowMatrix(ws, spaces, rows) {
  const one = createPool("ws_worker", { ...ws.options, max: 1 });
  try {
    const { rows: [{ pid: backend }] } = await one.query("SELECT pg_backend_pid() AS pid");
    const checkEmpty = async () => {
      const { rows: [{ pid, context }] } = await one.query("SELECT pg_backend_pid() AS pid, ws.current_workspace_id() AS context");
      assert.deepEqual([pid, context], [backend, null]);
      for (const name of Object.keys(rows.W_A)) {
        assert.equal((await one.query(`SELECT 1 FROM ws."${name}"`)).rowCount, 0, name);
      }
    };
    await checkEmpty();
    for (const label of ["W_A", "V", "W_B", "V2", "V′"]) {
      const id = spaces[label];
      const check = (rollback) => withWorkspace(one, id, async (tx) => {
        const { rows: [{ pid }] } = await tx.query("SELECT pg_backend_pid() AS pid");
        assert.equal(pid, backend);
        for (const [name, own] of Object.entries(rows[label])) {
          const { rows: visible } = await tx.query(`SELECT to_jsonb(t)::text AS row FROM ws."${name}" t`);
          assert.deepEqual(visible.map(({ row }) => row).sort(), own, `${label} ${name}`);
          const args = Object.values(spaces).filter((other) => other !== id);
          const changed = await tx.query(`UPDATE ws."${name}" SET workspace_id = workspace_id
            WHERE workspace_id = ANY($1::text[])`, [args]);
          assert.equal(changed.rowCount, 0, `${label} ${name}`);
        }
        for (const [other, data] of Object.entries(rows)) {
          if (label === other) continue;
          const { id: version } = JSON.parse(data.material_version[0]);
          assert.equal((await tx.query("SELECT id FROM ws.material_version WHERE id = $1", [version])).rowCount, 0);
          assert.equal((await tx.query("UPDATE ws.material_version SET status = 'failed' WHERE id = $1", [version])).rowCount, 0);
        }
        if (rollback) throw new Error("test rollback");
      });
      for (const rollback of [false, true]) {
        if (rollback) await assert.rejects(check(true), /^Error: test rollback$/);
        else await check(false);
        await checkEmpty();
      }
      for (const other of Object.keys(spaces).filter((other) => other !== label)) {
        const parent = JSON.parse(rows[other].material[0]).id;
        const insert = (target) => withWorkspace(one, id, (tx) => tx.query(`
          INSERT INTO ws.material_version (workspace_id, id, material_id, n, status, content, basis)
          VALUES ($1, 'foreign-parent', $2, 999, 'draft', '{}', '{}')
        `, [target, parent]));
        await assert.rejects(insert(id), { code: "23503" });
        await assert.rejects(insert(spaces[other]), { code: "42501" });
        await assert.rejects(withWorkspace(one, id, (tx) => tx.query(
          "UPDATE ws.release SET workspace_id = $1", [spaces[other]],
        )), { code: "42501" });
      }
    }
  } finally {
    await one.end();
  }
}

test("preview isolation across companies, independent links and the public pipeline", { timeout: 90_000 }, async (t) => {
  const { pools } = await startTestPostgres(t, { maxConnections: 8 });
  const { deps, create, productIds, profiles, scenarios } = await controlWorld(pools);
  const { ws, kb, ops } = deps;
  const { migration: admin } = pools;
  const visits = {};
  const observations = {};
  const histories = {};
  const logs = [];
  const confirmations = [];
  const batchInputs = [];
  const http = await localPreview(t, deps, logs, confirmations);
  await dispatchPending(deps, { now: now() });

  async function visit(label, domain, rival) {
    const preview = await http.create(label, domain);
    visits[label] = preview;
    const initial = await http.get(preview);
    assert.equal(initial.status, 200);
    assert.deepEqual(initial.body, { previewId: preview.previewId, state: "identifying", competitors: [],
      reserve: [], reasons: [], timings: {} });
    const requests = [];
    const model = modelFor(requests, controlModel({ profiles, situationsOf: () => [] }));
    await advance(deps, preview, "start", model);
    const searching = await http.get(preview);
    assert.equal(searching.status, 200);
    assert.equal(searching.body.state, "searching");
    const { productId } = await readRun(ws, preview.id);
    const candidates = await readPublicCandidates(ws, productId);
    await advance(deps, preview, "search", model);
    const built = await http.get(preview);
    assert.equal(built.status, 200);
    assert.ok(built.body.competitors.some(({ name, cards }) => name === rival && cards.length), JSON.stringify({ label, body: built.body, candidates, stages: requests.map(({ stage }) => stage) }));
    const run = await readRun(ws, preview.id);
    const ranks = await withWorkspace(ws, preview.id, (db) => db.query(`
      SELECT product_id, key, rank, selection, reason, hypothesis, evidence_ids
      FROM ws.competitor ORDER BY rank, key
    `).then(({ rows }) => rows));
    observations[label] = { candidates: fingerprint(candidates), calls: callFingerprints(requests), ranks,
      states: [statusContent(initial), statusContent(searching), statusContent(built)],
      run: [run.state, run.stage, run.reasons, run.actions] };
    histories[label] = { requests, http: [initial, searching, built] };
    return preview;
  }

  const publicBaseline = await sortedDump(kb, "kb");
  const v = await visit("V", alpha, "Leadfeeder");

  const companyCalls = {};
  function companyModel(id, gapsOf) {
    const calls = companyCalls[id] ??= [];
    const summary = modelDouble([]);
    const model = controlModel({ profiles, situationsOf: ({ seller, competitor }) =>
      competitor.name === "Lead Forensics" ? scenarios.charlie : seller.name === "Leadfeeder" ? []
        : scenarios.situations.filter(({ key }) => key !== "price:volume"), gapsOf });
    return async (args) => {
      calls.push(args);
      const result = await model(args);
      if (id === "W_B" && args.stage === "pair") {
        const { rows, cards } = await summary(args);
        result.rows.push(...rows);
        result.cards.push(...cards);
      }
      for (const card of result.cards ?? []) card.ask[0].text = `Can you tell us more about ${marks(id)[3]}?`;
      return result;
    };
  }
  async function seedDraft(id, label) {
    const { rowCount } = await withWorkspace(ws, id, (tx) => tx.query(`
      INSERT INTO ws.material_version (workspace_id,id,material_id,n,status,content,basis)
      SELECT workspace_id,'isolation-shared-draft',id,999,'draft',jsonb_build_object('edit',$1::text),'{}'
      FROM ws.material WHERE kind = 'card' ORDER BY id LIMIT 1
    `, [marks(label)[3] + "-draft-only"]));
    assert.equal(rowCount, 1, label);
  }

  async function createCompany(id, seller, rivals) {
    await create(id, seller);
    const [leadTask, reason, edit] = marks(id);
    await runComparisons(deps, id, rivals.map((rival) => pairInput(rival, { leadTask: `${leadTask}: identify visiting companies` })), {
      operationKey: `initial-${id}`, now: datedNow,
      call: companyModel(id),
    });
    await withWorkspace(ws, id, (tx) => tx.query("UPDATE ws.competitor SET reason = $1, objection_context = $2", [reason, edit]));
    assert.ok((await readRelease(ws, id, { now: datedNow() })).competitors.length);
    await seedDraft(id, id);
    return snapshot(ws, id);
  }

  const companies = { W_A: await createCompany("W_A", productIds.alpha, [productIds.bravo, productIds.charlie]) };
  const twin = await visit("V′", alpha, "Leadfeeder");
  await visit("B alone", bravo, "Snitcher");
  companies.W_B = await createCompany("W_B", productIds.bravo, [productIds.alpha]);
  const v2 = await visit("V2", bravo, "Snitcher");
  const spaces = { W_A: "W_A", W_B: "W_B", V: v.id, "V′": twin.id, V2: v2.id };
  const rows = {};
  for (const [label, id] of Object.entries(spaces)) rows[label] = await snapshot(ws, id);

  await t.test("same public data and input produce the same selection, brief, pairs and HTTP result", async () => {
    assert.deepEqual(await sortedDump(kb, "kb"), publicBaseline);
    assert.deepEqual(observations["V′"], observations.V);
    assert.deepEqual(observations.V2, observations["B alone"]);
    assert.deepEqual({ W_A: rows.W_A, W_B: rows.W_B }, companies);
    assert.equal(new Set([v, twin, v2].map(({ accessToken }) => accessToken)).size, 3);
    assert.equal(new Set([v, twin, v2].map(({ previewId }) => previewId)).size, 3);
  });

  await t.test("catalog and real grants protect every private table", async () => {
    await schemaMatrix(pools, Object.keys(rows.V));
  });

  await t.test("private lookups, foreign parents, writes and repeated ID stay inside the transaction context", async () => {
    await rowMatrix(ws, spaces, rows);
    const cardFor = (id) => withWorkspace(ws, id, async (db) =>
      (await readReleaseRow(db, id)).content.competitors.find(({ key }) => key === "leadfeeder").cards[0]);
    const a = await cardFor(twin.id);
    const b = await cardFor(v.id);
    assert.ok(a.id && a.versionId && b.versionId);
    assert.equal(a.id, b.id);
    assert.notEqual(a.versionId, b.versionId);
  });

  await t.test("links reject missing, foreign and invalid credentials before choice", async () => {
    for (const preview of [v, twin, v2]) {
      const foreign = [v, twin, v2].filter((entry) => entry !== preview);
      for (const access of [{}, { accessToken: randomBytes(32).toString("base64url") }, ...foreign]) {
        const pair = { ...access, previewId: preview.previewId };
        assert.deepEqual(await http.get(pair, ""), missing);
        assert.deepEqual(await http.get(pair), missing);
        assert.deepEqual(await http.choose(pair, alpha), missing);
      }
    }
    for (const preview of [v, twin, v2]) {
      const [link] = (await snapshot(ws, preview.id)).access_link.map((row) => JSON.parse(row));
      const hash = createHash("sha256").update(Buffer.from(preview.accessToken, "base64url")).digest("hex");
      assert.equal(link.token_hash.slice(2), hash);
    }
    const linkBefore = (await snapshot(ws, twin.id)).access_link;
    const privateJobs = () => ops.query("SELECT * FROM ops.job WHERE workspace_id = $1 ORDER BY id", [twin.id])
      .then(({ rows }) => rows);
    const jobsBefore = await privateJobs();
    for (let poll = 0; poll < 2; poll++) assert.equal((await http.get(twin)).status, 200);
    assert.deepEqual((await snapshot(ws, twin.id)).access_link, linkBefore);
    assert.deepEqual(await privateJobs(), jobsBefore);
    assert.equal((await http.get(twin, "")).status, 200);
    const opened = JSON.parse((await snapshot(ws, twin.id)).access_link[0]);
    assert.ok(opened.last_used_at > JSON.parse(linkBefore[0]).last_used_at);
    assert.equal(Date.parse(opened.expires_at) - Date.parse(opened.last_used_at), 30 * day);
    assert.equal(JSON.parse((await snapshot(ws, twin.id)).workspace[0]).expires_at, opened.expires_at);
  });

  for (const label of ["V", "V′", "V2"]) {
    const id = spaces[label];
    const [context, reason, edit] = marks(label);
    await withWorkspace(ws, id, async (tx) => {
      await tx.query("UPDATE ws.sales_context SET lead_task = $1", [`${context}: identify visiting companies`]);
      await tx.query("UPDATE ws.competitor SET reason = $1, objection_context = $2", [reason, edit]);
    });
    await seedDraft(id, label);
  }

  await t.test("choice resolves a public product without changing a parallel visit", async () => {
    const source = JSON.stringify(previewBatch("identify-ambiguous"));
    const fixture = JSON.parse(source.replaceAll("snitcher.example.com", "choice.example.org").replaceAll("Snitcher", "Choice"));
    batchInputs.push(fixture.batch);
    const accepted = await deliverPreview(kb, fixture);
    assert.deepEqual(accepted.result.rejected, []);
    const ambiguous = await http.create("choice", "choice.example.org");
    const model = modelFor([]);
    await advance(deps, ambiguous, "start", model);
    const offered = await http.get(ambiguous);
    assert.equal(offered.body.state, "needs_choice");
    assert.equal(offered.body.choice.length, 2);
    assert.deepEqual(await http.choose({ ...v, previewId: ambiguous.previewId }, offered.body.choice[0].url), missing);
    const before = await snapshot(ws, v.id);
    const { url } = offered.body.choice.find(({ url }) => url.endsWith("/platform"));
    assert.equal((await http.choose(ambiguous, url)).status, 202);
    await advance(deps, ambiguous, "identify", model);
    const selected = await http.get(ambiguous);
    assert.equal(selected.body.product.url, url);
    assert.deepEqual(await snapshot(ws, v.id), before);
    histories.choice = { http: [offered, selected] };
    visits.choice = ambiguous;
  });

  await t.test("an accepted price change schedules and rebuilds by workspace and direction", async () => {
    const before = await readRelease(ws, "W_A", { now: datedNow() });
    const swap = (text) => text.replaceAll("€369", "€399");
    const price = profiles.claims["b.activate.annual"];
    const page = profiles.pages["b.pricing"];
    const proof = profiles.evidence["b.activate.annual"];
    const batch = buildBatch({
      ...profiles,
      claims: { ...profiles.claims, "b.activate.annual": {
        ...price, value: { ...price.value, amount: 399 }, vendorWording: swap(price.vendorWording),
      } },
      pages: { ...profiles.pages, "b.pricing": { ...page, text: swap(page.text), readAt: "2026-12-24T08:00:00Z" } },
      evidence: { ...profiles.evidence, "b.activate.annual": { ...proof, quote: swap(proof.quote) } },
    }, { product: "bravo", pages: ["b.pricing"], evidence: ["b.activate.annual"],
      claims: ["b.activate.annual"], events: [], gaps: [] }, { batchId: "batch:preview-isolation-price" });
    const input = { ...batch, productId: productIds.bravo };
    batchInputs.push(input);
    const { result } = await acceptPairBatch(kb, input);
    assert.deepEqual(result.rejected, []);
    assert.deepEqual(result.changes.map(({ kind }) => kind), ["changed"]);
    const later = () => new Date("2026-12-24T12:00:00Z");
    await dispatchPending(deps, { now: later() });
    const { rows: jobs } = await ops.query("SELECT workspace_id,payload FROM ops.job WHERE kind = 'rebuild' ORDER BY workspace_id");
    const companies = jobs.filter(({ workspace_id: id }) => id.startsWith("W_"));
    assert.deepEqual(companies.map(({ workspace_id: id }) => id), ["W_A", "W_B"]);
    assert.ok(companies[0].payload.targets.some(({ materialKey }) => materialKey === "doc:leadfeeder"));
    assert.ok(companies[1].payload.targets.some(({ materialKey }) => materialKey === "brief"));
    assert.ok(!JSON.stringify(companies[0].payload).includes("lead-forensics"));

    const beforeRebuild = new Map(await Promise.all(companies.map(async ({ workspace_id: id }) =>
      [id, await snapshot(ws, id)])));
    const called = [];
    for (const _ of companies) {
      const count = called.length;
      const result = await processPairJob(deps, { now: later, makeCall(id) {
        called.push(id);
        return companyModel(id);
      } });
      assert.equal(result.state, "done", result.code);
      assert.equal(called.length, count + 1);
      for (const [id, snapshotBefore] of beforeRebuild) {
        if (called.includes(id)) continue;
        assert.deepEqual(await snapshot(ws, id), snapshotBefore, `${id}: its worker has not run yet`);
      }
    }
    assert.deepEqual(called.sort(), ["W_A", "W_B"]);
    const a = await readRelease(ws, "W_A", { now: later() });
    const b = await readRelease(ws, "W_B", { now: later() });
    const byKey = (release, key) => release.competitors.find((pair) => pair.key === key);
    assert.match(byKey(a, "leadfeeder").document, /€399/);
    assert.match(b.brief, /€399/);
    assert.deepEqual(byKey(a, "lead-forensics"), byKey(before, "lead-forensics"));
    histories.W_A = { release: a, previous: before };
    histories.W_B = { release: b, previous: await readRelease(ws, "W_B", { now: later(), number: 1 }) };
  });

  const collector = { requests: [], searches: [] };
  await t.test("parallel visits of a new domain share public identification and keep separate failed statuses", async () => {
    const domain = "https://new-isolation.example.org/";
    const locationMark = "isolation-address-query-mark";
    const [first, second] = await Promise.all([
      http.create("new A", `${domain}?utm_source=${locationMark}`),
      http.create("new B", domain),
    ]);
    Object.assign(visits, { newA: first, newB: second });
    await Promise.all([first, second].map((preview) => advance(deps, preview, "start", modelFor([]))));
    const jobs = await ops.query("SELECT * FROM ops.job WHERE payload->>'mode' = 'identify'");
    assert.equal(jobs.rowCount, 1);
    const [job] = jobs.rows;
    assert.equal(job.workspace_id, null);
    assert.equal(job.payload.target.url, domain);
    assert.deepEqual((await readRun(ws, first.id)).awaitingJobIds, [job.id]);
    assert.deepEqual((await readRun(ws, second.id)).awaitingJobIds, [job.id]);
    const client = { messages: { async create(request) {
      collector.requests.push(request);
      return { model: request.model, stop_reason: "refusal", content: [],
        usage: { input_tokens: 8, output_tokens: 2 } };
    } } };
    const done = await processNextJob({ ops, kb, lookup, client, now, jobId: job.id,
      config: { ...paidSettings(), live: true } });
    assert.equal(done.state, "done", done.error);
    await Promise.all([first, second].map((preview) => advance(deps, preview, "identify", modelFor([]))));
    const firstStatus = await http.get(first);
    const secondStatus = await http.get(second);
    assert.equal(firstStatus.body.state, "failed");
    assert.equal(secondStatus.body.state, "failed");
    assert.notEqual(firstStatus.body.previewId, secondStatus.body.previewId);
    assert.deepEqual(statusContent(firstStatus), statusContent(secondStatus));
    assert.deepEqual(await http.get({ ...first, accessToken: second.accessToken }), missing);
    assert.deepEqual(scan({ jobs: jobs.rows, requests: collector.requests, firstStatus, secondStatus }, [locationMark]), []);
    histories.failed = [firstStatus, secondStatus];
  });

  await t.test("two private intents share a public question and see only its sourced answer", async () => {
    const subject = { system: "hubspot", object: "company", action: "create-in", mode: "automatic" };
    const question = { key: marks("W_A")[2], productId: productIds.alpha, section: 4,
      predicate: "integration.action", subject, ask: "plans" };
    const questionBudget = { maxSearches: 1, maxFetches: 2, deadline: new Date(Date.now() + 60_000).toISOString() };
    const options = { now: now(), budget: questionBudget };
    const before = await sortedDump(kb, "kb");
    const errors = [];
    const { rows: [foreignPlan] } = await kb.query("SELECT id FROM kb.plan WHERE product_id = $1 ORDER BY id LIMIT 1", [productIds.bravo]);
    assert.ok(foreignPlan);
    for (const invalid of [{ text: marks("W_A")[0] }, { workspaceId: "W_A" },
      { conditions: { volume: marks("W_A")[1] } }, { subject: { ...subject, plan: foreignPlan.id } }]) {
      await assert.rejects(queuePublicQuestion(deps, { ...question, ...invalid }, options), (error) => {
        errors.push(error.message);
        return error.name === "PublicQuestionError";
      });
    }
    assert.deepEqual(await sortedDump(kb, "kb"), before);
    histories.questionErrors = errors;

    const owners = [["W_A", "seller", productIds.bravo], ["W_B", "competitor", productIds.alpha]];
    const intents = await Promise.all(owners.map(async ([id, side, rival]) => {
      const explanation = `Check automatic company creation in HubSpot. ${marks(id)[2]}`;
      const call = companyModel(id, (input) => {
        const condition = input.conditions.find((item) => item.side === side && item.predicate === question.predicate &&
          Object.entries(subject).every(([key, value]) => item.subject[key] === value));
        assert.ok(condition, `${id}: unresolved public question for ${side}`);
        return [{ topic: "integrations", feature: "", code: "missing_data", explanation, conditionKeys: [condition.key] }];
      });
      const leadTask = `${marks(id)[0]}: identify visiting companies and create company records in HubSpot`;
      const result = await runComparisons(deps, id, [pairInput(rival, { leadTask })], {
        operationKey: `question-${id}`, now, call, questionBudget,
      });
      const { rows } = await withWorkspace(ws, id, (tx) => tx.query(`
        SELECT r.question_id, r.workspace_id, g.reason
        FROM ws.research_request r JOIN ws.topic_gap g ON (r.workspace_id,r.purpose) = (g.workspace_id,g.id)
        WHERE g.reason = $1
      `, [explanation]));
      assert.equal(rows.length, 1, JSON.stringify({ id, result: {
        changed: result.changed, questionsPending: result.questionsPending, unproven: result.unproven,
      }, gaps: (await snapshot(ws, id)).topic_gap,
      calls: companyCalls[id].slice(-4).map(({ stage, input }) => [stage, input.correction]) }));
      assert.equal(rows[0].workspace_id, id);
      return rows[0];
    }));
    const [{ question_id: questionId }, right] = intents;
    assert.equal(questionId, right.question_id);
    for (const [id, other] of [["W_A", "W_B"], ["W_B", "W_A"]]) {
      const { rows } = await withWorkspace(ws, id, (tx) => tx.query(
        "SELECT workspace_id FROM ws.research_request WHERE question_id = $1", [questionId],
      ));
      assert.ok(rows.length > 0);
      assert.ok(rows.every(({ workspace_id: owner }) => owner === id && owner !== other));
    }
    const { rows: [job, duplicate] } = await ops.query(
      "SELECT * FROM ops.job WHERE payload->'questionIds' ? $1 AND status = 'queued'", [questionId],
    );
    assert.ok(job && !duplicate);
    assert.equal(job.workspace_id, null);
    assert.deepEqual(job.payload.questionIds, [questionId]);
    assert.equal(job.payload.productId, productIds.alpha);

    const url = `${alpha}docs/create-hubspot-companies`;
    const quote = "Snitcher can create companies in HubSpot automatically.";
    const query = "Snitcher automatically create companies in HubSpot documentation";
    const verifyUrl = async (value) => value;
    const log = createReadLog({ verifyUrl, scope: ["4"], questionId });
    const publicModel = { messages: { async create(request) {
      collector.requests.push(request);
      const input = JSON.parse(request.messages[0].content);
      assert.equal(input.mode, "question");
      assert.ok(input.questions.some((entry) => entry.questionId === questionId));
      const retrievedAt = now().toISOString();
      const document = {
        type: "document", title: "Automation documentation", citations: null,
        source: { type: "text", media_type: "text/plain", data: quote },
      };
      const content = [
        { type: "server_tool_use", id: "search", name: "web_search", input: { query } },
        { type: "web_search_tool_result", tool_use_id: "search", content: [
          { type: "web_search_result", url, title: "Automation documentation", encrypted_content: "fixture", page_age: "1 day" },
        ] },
        { type: "server_tool_use", id: "fetch", name: "web_fetch", input: { url } },
        { type: "web_fetch_tool_result", tool_use_id: "fetch",
          content: { type: "web_fetch_result", url, retrieved_at: retrievedAt, content: document } },
        { type: "text", text: JSON.stringify({
          evidence: [{ key: "answer", url, locator: "", quote, authorType: "vendor", materialType: "docs", publishedAt: "" }],
          claims: [{
            key: "company", claimId: "", section: 4, predicate: "integration.action",
            subject: { plan: "", module: "", capability: "", ...subject, method: "", meter: "", document: "", channel: "" },
            conditions: { region: "", customerType: "", billing: "", currency: "", volume: "" },
            value: { type: "availability", state: "yes", condition: "" }, vendorWording: quote, kind: "rule",
            effectiveFrom: "", effectiveTo: "", evidenceKeys: ["answer"], limitations: "",
          }],
          events: [], gaps: [], mentions: [],
        }) },
      ];
      validateDraft("question", JSON.parse(content.at(-1).text));
      const message = { id: "question-response", model: request.model, content, stop_reason: "end_turn",
        usage: { input_tokens: 100, output_tokens: 50, server_tool_use: { web_search_requests: 1, web_fetch_requests: 1 } } };
      await log.append(message, { startedAt: retrievedAt, finishedAt: now().toISOString() });
      const receipt = log.snapshot();
      collector.searches.push(...receipt.searches);
      const { batch } = await buildFindingBatch({ task: job.payload, batchId: "scan-batch", runId: "scan-run",
        message, log: receipt, verifyUrl });
      batchInputs.push(batch);
      return message;
    } } };
    const { settings } = modelFor([]);
    const done = await processNextJob({ ops, kb, lookup, client: publicModel, now, jobId: job.id,
      config: { ...settings, live: true } });
    assert.equal(done.state, "done", done.error);
    assert.deepEqual(done.intake.rejected, []);
    assert.ok(collector.searches.some((entry) => entry.query === query));
    assert.ok(batchInputs.at(-1).claims.some(({ vendorWording }) => vendorWording === quote));
    const answers = await Promise.all(["W_A", "W_B"].map((id) =>
      withWorkspace(ws, id, (tx) => readProfileSnapshot(tx, productIds.alpha, now().toISOString().slice(0, 10)))));
    assert.deepEqual(answers[0], answers[1]);
    assert.ok(answers[1].sections[3].facts.some(({ vendorWording }) => vendorWording === quote));
  });

  await t.test("the owner sees each mark, while all foreign and public surfaces stay clear", async () => {
    const secretInputs = [address, addressKey.toString("hex"), ...confirmations,
      ...Object.values(visits).map(({ accessToken }) => accessToken)];
    const outputs = {};
    for (const [label, id] of Object.entries(spaces)) {
      const [, reason, , material] = marks(label);
      const own = await snapshot(ws, id);
      const observed = visits[label] ? await http.get(visits[label]) : null;
      if (observed) assert.deepEqual(scan({ observed }, [reason]), ["observed"]);
      const release = await readRelease(ws, id, { now: now() });
      const exported = await exportedFiles(t, ws, id, now());
      const expectedFiles = ["brief.md", "status.json"];
      assert.equal(exported["brief.md"], release.brief);
      const status = JSON.parse(exported["status.json"]);
      assert.equal(status.n, release.n);
      assert.deepEqual(status.competitors.map(({ key }) => key), release.competitors.map(({ key }) => key));
      for (const { key, cards, document } of release.competitors) {
        const cardFile = `${key}/${key}.json`;
        expectedFiles.push(cardFile);
        assert.deepEqual(JSON.parse(exported[cardFile]), cards);
        if (document) {
          const documentFile = `${key}/${key}.md`;
          expectedFiles.push(documentFile);
          assert.equal(exported[documentFile], document);
        }
      }
      assert.deepEqual(Object.keys(exported).sort(), expectedFiles.sort());
      if (label.startsWith("W_")) assert.deepEqual(scan({ release, exported }, [material]), ["release", "exported"]);
      const { rows: drafts } = await withWorkspace(ws, id, (tx) => tx.query(
        "SELECT workspace_id, content FROM ws.material_version WHERE id = 'isolation-shared-draft'",
      ));
      assert.deepEqual(drafts, [{ workspace_id: id, content: { edit: material + "-draft-only" } }]);
      assert.deepEqual(scan({ observed, release, exported }, [material + "-draft-only"]), []);
      outputs[label] = { own, observed, release, exported, history: histories[label], model: companyCalls[label] ?? [] };
      for (const mark of marks(label)) assert.deepEqual(scan({ own }, [mark]), ["own"], label);
    }

    const denied = await http.request("", { body: { domain: alpha, antiBotToken: "test-provider-error" } });
    assert.deepEqual(denied, { status: 503, ...jsonResponse, body: { error: "unavailable" } });
    assert.ok(logs.includes("preview_http_unavailable"));
    const { rows: jobs } = await ops.query("SELECT * FROM ops.job");
    const publicJobs = jobs.filter(({ workspace_id }) => workspace_id === null);
    assert.ok(publicJobs.some(({ payload }) => payload.mode === "research"));
    const researchIds = async (preview) => Object.values((await readRun(ws, preview.id)).outcome.fastResearch)
      .map(({ jobId }) => jobId).filter((id) => publicJobs.some((job) => job.id === id));
    const shared = await researchIds(v);
    assert.ok(shared.length);
    assert.ok((await researchIds(twin)).some((id) => shared.includes(id)));
    const privateJobs = jobs.filter(({ workspace_id }) => workspace_id !== null);
    for (const id of [v.id, twin.id, v2.id]) {
      assert.ok(privateJobs.some(({ kind, workspace_id }) => kind === "preview" && workspace_id === id));
      for (const job of privateJobs.filter(({ kind, workspace_id }) => kind === "preview" && workspace_id === id)) {
        assert.deepEqual(Object.keys(job.payload).sort(), ["action", "step"]);
      }
    }
    const publicSurfaces = { kb: await sortedDump(kb, "kb"), publicJobs, batchInputs, ...collector, logs, denied };
    const allMarks = Object.keys(spaces).flatMap(marks);
    const privateIds = ["W_A", "W_B", ...Object.values(visits).flatMap(({ id, previewId }) => [id, previewId])];
    assert.deepEqual(scan(publicSurfaces, [...allMarks, ...secretInputs, ...privateIds]), []);
    const service = await sortedDump(admin, "ops");
    assert.deepEqual(scan({ service }, [...allMarks, ...secretInputs]), []);
    assert.deepEqual(scan({
      alone: histories["B alone"], failed: histories.failed, choice: histories.choice, errors: histories.questionErrors,
    }, [...allMarks, ...secretInputs]), []);
    for (const [label, output] of Object.entries(outputs)) {
      const forbidden = [...secretInputs, ...Object.keys(spaces).filter((other) => other !== label).flatMap(marks)];
      assert.deepEqual(scan(output, forbidden), [], label);
      for (const other of Object.keys(spaces).filter((entry) => entry !== label)) {
        for (const mark of marks(other)) {
          const planted = { ...output, observed: { ...output.observed, body: { reasons: [mark] } } };
          assert.deepEqual(scan(planted, forbidden), ["observed"], `${other} → ${label}`);
        }
      }
    }
  });

  await t.test("revoked and expired links return the same denial before private rows are removed", async () => {
    await withWorkspace(ws, twin.id, (db) => db.query("UPDATE ws.access_link SET revoked_at = clock_timestamp()"));
    const expired = visits.choice;
    await withWorkspace(ws, expired.id, async (db) => {
      await db.query(`UPDATE ws.access_link SET expires_at = transaction_timestamp(),
        last_used_at = transaction_timestamp() - interval '720 hours',
        created_at = transaction_timestamp() - interval '720 hours'`);
      await db.query("UPDATE ws.workspace SET expires_at = transaction_timestamp()");
    });
    for (const preview of [twin, expired]) {
      const before = await snapshot(ws, preview.id);
      assert.equal(before.preview_run.length, 1);
      for (const result of [await http.get(preview, ""), await http.get(preview), await http.choose(preview, alpha)]) {
        assert.deepEqual(result, missing);
      }
      assert.deepEqual(await snapshot(ws, preview.id), before);
    }
  });

  await t.test("opening and cleanup arbitrate at the deadline and only the expired visit is removed", async () => {
    const enqueue = (preview, step, action, kind) => enqueuePreviewJob(ops, {
      workspaceId: preview.id, step, action, kind, runAfter: now(), deadline: new Date(Date.now() + day),
    });
    const extended = await enqueue(v2, 101, "cleanup", "preview_cleanup");
    assert.equal((await http.get(v2, "")).status, 200);
    const fresh = JSON.parse((await snapshot(ws, v2.id)).access_link[0]);
    const postponed = await expirePreview(deps, await claimPreviewJob(ops, { jobId: extended.id }));
    assert.equal(postponed.outcome, "extended");
    assert.equal(+postponed.expiresAt, Date.parse(fresh.expires_at));
    const { rows: rescheduled } = await ops.query(`
      SELECT run_after FROM ops.job WHERE workspace_id = $1 AND kind = 'preview_cleanup'
        AND status = 'queued' AND payload->>'step' = '102'
    `, [v2.id]);
    assert.deepEqual(rescheduled, [{ run_after: postponed.expiresAt }]);

    const neighbors = await Promise.all(["W_A", "W_B", "V′", "V2"].map((label) => snapshot(ws, spaces[label])));
    const publicBefore = await sortedDump(kb, "kb");
    const publicJobs = () => ops.query("SELECT * FROM ops.job WHERE workspace_id IS NULL ORDER BY id").then(({ rows }) => rows);
    const publicWork = await publicJobs();
    const cleanup = await enqueue(v, 100, "cleanup", "preview_cleanup");
    const claim = await claimPreviewJob(ops, { jobId: cleanup.id });
    assert.ok(claim);
    const pending = await enqueue(v, 101, "search", "preview");
    const lockReady = Promise.withResolvers();
    const releaseLock = Promise.withResolvers();
    const lock = withWorkspace(ws, v.id, async (tx) => {
      await tx.query("SELECT 1 FROM ws.workspace FOR UPDATE");
      lockReady.resolve();
      await releaseLock.promise;
      await tx.query(`UPDATE ws.access_link SET expires_at = transaction_timestamp(),
        last_used_at = transaction_timestamp() - interval '720 hours',
        created_at = transaction_timestamp() - interval '720 hours'`);
      await tx.query("UPDATE ws.workspace SET expires_at = transaction_timestamp()");
    });
    lock.catch(lockReady.reject);
    await lockReady.promise;
    const opening = http.get(v, "");
    const removal = expirePreview(deps, claim);
    try {
      // Observe both operations waiting for the root, instead of relying on a sleep.
      let waiting = 0;
      for (let attempt = 0; attempt < 100 && waiting < 2; attempt++) {
        const { rows: [{ count }] } = await admin.query(`
          SELECT count(*)::int AS count FROM pg_stat_activity
          WHERE usename = 'ws_worker' AND wait_event_type = 'Lock' AND query LIKE '%ws.workspace%FOR UPDATE%'
        `);
        waiting = count;
        if (waiting < 2) await delay(10);
      }
      assert.equal(waiting, 2);
      assert.equal((await http.get(v)).status, 200, "poll before the blocked writers commit");
    } finally {
      releaseLock.resolve();
      await Promise.allSettled([lock, opening, removal]);
    }
    await lock;
    assert.deepEqual(await opening, missing);
    assert.equal((await removal).outcome, "deleted");
    assert.deepEqual(await http.get(v), missing);
    assert.deepEqual(await http.choose(v, alpha), missing);
    assert.ok(Object.values(await snapshot(ws, v.id)).every((table) => !table.length));
    assert.deepEqual(await Promise.all(["W_A", "W_B", "V′", "V2"].map((label) => snapshot(ws, spaces[label]))), neighbors);
    assert.deepEqual(await sortedDump(kb, "kb"), publicBefore);
    assert.deepEqual(await publicJobs(), publicWork);
    const { rows: [cancelled] } = await ops.query("SELECT status,error FROM ops.job WHERE id = $1", [pending.id]);
    assert.deepEqual(cancelled, { status: "failed", error: "preview_deleted" });
    const retry = await enqueue(v, 102, "cleanup", "preview_cleanup");
    assert.equal((await expirePreview(deps, await claimPreviewJob(ops, { jobId: retry.id }))).outcome, "gone");
    const late = await enqueue(v, 103, "search", "preview");
    const afterWindow = () => new Date(Date.now() + 11_000);
    const result = await processPreviewJob(deps, {}, { jobId: late.id, now: afterWindow });
    assert.equal(result.outcome, "no_preview");
    assert.ok(Object.values(await snapshot(ws, v.id)).every((table) => !table.length));
    assert.deepEqual(scan({ service: await sortedDump(admin, "ops"), kb: await sortedDump(kb, "kb") }, marks("V")), []);
  });
});
