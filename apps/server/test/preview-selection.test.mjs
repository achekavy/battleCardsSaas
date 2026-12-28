import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { validateRelease } from "../src/contracts/pair.mjs";
import { seedCatalogTerms } from "../src/db/terms.mjs";
import { withWorkspace } from "../src/db/workspace.mjs";
import { claimJob, enqueueJob, finishJob, getJob } from "../src/ops/jobs.mjs";
import { claimPreviewJob, enqueuePreviewJob } from "../src/ops/preview-jobs.mjs";
import { previewFastWork } from "../src/ops/preview-worker.mjs";
import { processNextJob } from "../src/ops/worker.mjs";
import { createBudget } from "../src/pair/messages.mjs";
import { createPreview } from "../src/preview/access.mjs";
import { advancePreview } from "../src/preview/advance.mjs";
import { readPublicCandidates } from "../src/preview/candidates.mjs";
import { selectPreview, selectionHandlers } from "../src/preview/selection.mjs";
import { readPreviewRun, updatePreviewRun } from "../src/preview/store.mjs";
import { buildBatch } from "./helpers/intake.mjs";
import { paidSettings } from "./helpers/pair-run.mjs";
import { startTestPostgres } from "./helpers/postgres.mjs";
import { deliverPreview, previewBatch } from "./helpers/preview.mjs";

const limits = JSON.parse(readFileSync(new URL("./fixtures/preview/limits.json", import.meta.url)));
const messages = JSON.parse(readFileSync(new URL("./fixtures/pair/messages.json", import.meta.url)));
const domain = "https://snitcher.example.com/";
const marker = "another-space-private-context";
const leadTask = "identify visiting companies";
const segment = "B2B sales teams";
const party = {
  A: ["Snitcher", "snitcher.example.com"],
  B: ["Lead Forensics", "leadforensics.example.com"],
  C: ["Leadfeeder", "leadfeeder.example.com"],
  D: ["RB2B", "rb2b.example.com"],
  E: ["Leadinfo", "leadinfo.example.com"],
  F: ["HubSpot Buyer Intent", "hubspot.example.com/buyer-intent"],
};

function model(workspaceId, calls) {
  return {
    jobId: "test-fit",
    workspaceId,
    settings: { ...messages.settings, tariff: messages.tariff },
    budget: createBudget(5),
    client: { messages: { async create(request) {
      calls.push(request);
      const { seller, candidate } = JSON.parse(request.messages[0].content);
      const pick = (side, predicate) => side.facts.find((fact) => fact.predicate === predicate).key;
      const buyerKeys = [seller, candidate].map((side) => pick(side, "product.buyer"));
      const jobKeys = [seller, candidate].map((side) => pick(side, "product.job"));
      const result = { fit: "direct", buyerKeys, jobKeys, limitKeys: [], evidenceKeys: jobKeys, scenario: "A sales team identifies visiting companies." };
      return {
        usage: messages.usage, stop_reason: "end_turn",
        content: [{ type: "text", text: JSON.stringify(result) }],
      };
    } } },
  };
}

async function setup(t) {
  const { pools } = await startTestPostgres(t);
  const { ws_worker: ws, ops_worker: ops, kb_writer: kb, migration: owner } = pools;
  await seedCatalogTerms(kb);
  const now = new Date();
  const ids = {};
  async function accept(fixture) {
    const delivery = await deliverPreview(kb, fixture);
    assert.deepEqual(delivery.result.rejected, []);
    return delivery;
  }
  for (const letter of Object.keys(party)) {
    const identified = await accept(previewBatch(`identify-${letter}`));
    ids[letter] = identified.registry.products[0].productId;
    const [name, host] = party[letter];
    const quote = `${name} helps ${segment} identify companies visiting their website.`;
    const facts = buildBatch({
      productId: ids[letter], scope: ["1"],
      pages: [{ url: `https://${host}/audience`, text: quote, readAt: "2026-03-25T10:00:00Z" }],
      quotes: [{ key: "audience", page: 0, quote, authorType: "vendor", materialType: "docs" }],
      claims: [["buyer", segment], ["job", leadTask]].map(([field, value]) => ({
        key: field, section: 1, predicate: `product.${field}`, subject: {}, conditions: {},
        value: { type: "text", text: value }, vendorWording: quote, kind: "vendor_claim", evidenceKeys: ["audience"],
      })),
    });
    facts.run.task.sections = [1];
    await accept(facts);
  }

  async function cases(letter, count) {
    const [name] = party[letter];
    const names = Array.from({ length: count }, (_, index) => `Customer ${letter}${index + 1}`);
    const text = names.map((customer) => `${customer} evaluated Snitcher and ${name}.`).join(" ");
    const fixture = buildBatch({
      productId: ids.A, scope: ["8"],
      pages: [{ url: `${domain}cases-${letter.toLowerCase()}`, text, readAt: "2026-03-25T11:00:00Z" }],
      quotes: names.map((customer) => ({
        key: customer, page: 0, quote: `${customer} evaluated Snitcher and ${name}.`, authorType: "vendor", materialType: "case_study",
      })),
    });
    fixture.run.task.sections = [8];
    fixture.batch.events = names.map((customer) => ({
      key: customer, customer: { name: customer }, kind: "evaluated", confirmation: "vendor_case", evidenceKeys: [customer],
      participants: [party.A[0], name].map((participant) => ({ name: participant, role: "considered" })),
    }));
    await accept(fixture);
  }

  async function preview() {
    const { workspaceId, previewId } = await createPreview(ws, { domain, receivedAt: now });
    const run = await withWorkspace(ws, workspaceId, (db) => updatePreviewRun(db, 0, {
      productId: ids.A, state: "searching", stage: "seller_known", actions: ["search"],
    }));
    return { workspaceId, previewId, step: run.step };
  }
  const calls = [];
  const select = (space, options = {}) => selectPreview({ ws, ops }, {
    ...space, now, stillOwned: async () => true, call: model(space.workspaceId, calls), ...options,
  }, { limits });
  const rows = (space) => withWorkspace(ws, space.workspaceId, async (db) => ({
    context: (await db.query("SELECT seller_product_id, lead_task, segment, assumed FROM ws.sales_context")).rows[0],
    competitors: (await db.query("SELECT * FROM ws.competitor ORDER BY rank, key")).rows,
    materials: (await db.query("SELECT count(*)::int AS count FROM ws.material")).rows[0].count,
  }));
  return { ws, ops, kb, owner, now, ids, accept, cases, preview, select, rows, calls };
}

test("a stronger fifth candidate passes the incumbent in work order and rank changes keep pair keys", async (t) => {
  const { ws, kb, ops, ids, cases, preview, select, rows, calls } = await setup(t);
  const late = await preview();
  const early = await preview();
  for (const [letter, count] of [["B", 4], ["C", 3], ["D", 2], ["E", 1]]) await cases(letter, count);
  const initial = await select(late);
  const products = (result) => result.pairs.map(({ productId }) => productId);
  assert.deepEqual(products(initial), [ids.B, ids.C, ids.D, ids.E]);
  const keys = new Map(initial.pairs.map(({ productId, key }) => [productId, key]));
  const putRelease = (n, pairs) => withWorkspace(ws, late.workspaceId, (db) => {
    // Publication is task 15. This is its already-verified release envelope,
    // the only output the selector needs to decide whether a pair can move.
    const release = validateRelease({
      workspaceId: late.workspaceId, n, createdAt: new Date().toISOString(), reason: "initial", changeIds: [],
      competitors: pairs.map(({ key, productId }) => ({
        key, productId, name: key, state: "ready", documentVersionId: `doc-${key}`,
        cards: [{ id: `${key}.summary.shortlist`, versionId: `card-${key}` }],
      })),
    });
    return db.query(`
      INSERT INTO ws.release (workspace_id, n, operation_key, created_at, reason, content)
      VALUES ($1, $2, $3, $4, 'initial', $5)
    `, [late.workspaceId, n, `release-${n}`, release.createdAt, release]);
  });
  await putRelease(1, initial.pairs);

  await cases("F", 5);
  const first = await select(early);
  const last = await select(late);
  assert.deepEqual(products(first), [ids.F, ids.B, ids.C, ids.D]);
  assert.deepEqual(products(last), products(first));
  const visible = async () => (await rows(late)).competitors.filter(({ selection }) => selection === "main").map(({ product_id }) => product_id);
  assert.deepEqual(await visible(), products(initial), "the fifth has no verified release yet");
  await putRelease(2, [...initial.pairs, last.pairs[0]]);
  await select(late);
  assert.deepEqual(await visible(), products(last));
  assert.equal(calls.length, 10, "unchanged facts are assessed once per preview and product");
  for (const request of calls) {
    assert.ok(!("tools" in request));
    const input = request.messages[0].content;
    for (const hidden of [marker, early.workspaceId, late.workspaceId, early.previewId, late.previewId, "productId", "rank"]) {
      assert.ok(!input.includes(hidden), hidden);
    }
  }
  for (const pair of last.pairs.slice(1)) assert.equal(pair.key, keys.get(pair.productId));

  const own = await rows(late);
  assert.deepEqual(own.context, { seller_product_id: ids.A, lead_task: leadTask, segment, assumed: true });
  assert.equal(own.materials, 0);
  assert.deepEqual(own.competitors.filter(({ selection }) => selection === "main").map(({ product_id }) => product_id), products(last));
  const overflow = own.competitors.find(({ product_id }) => product_id === ids.E);
  assert.equal(overflow.selection, "reserve");
  assert.equal(overflow.key, keys.get(ids.E));
  assert.ok(own.competitors.every(({ evidence_ids }) => evidence_ids.length > 0));

  await withWorkspace(ws, late.workspaceId, (db) => db.query(`
    INSERT INTO ws.comparison (workspace_id, competitor_id, context, state, reason)
    SELECT workspace_id, id, '{}', 'not_ready', 'insufficient basis' FROM ws.competitor WHERE product_id = $1
  `, [ids.F]));
  await kb.query(`
    INSERT INTO kb.question (id, product_id, section, predicate, text, question_key)
    VALUES ('f-action', $1, 3, 'feature.action', 'Which visiting companies can it identify?', 'f-action')
  `, [ids.F]);
  const afterSkip = await select(late);
  assert.deepEqual(products(afterSkip), [ids.B, ids.C, ids.D, ids.E]);
  const { rows: followups } = await ops.query(`
    SELECT id, payload FROM ops.job WHERE kind = 'research' AND payload->'questionIds' @> '["f-action"]'::jsonb
  `);
  assert.equal(followups.length, 1, "a skipped pair can still get its public gap researched");
  assert.deepEqual(followups[0].payload.questionIds, ["f-action"]);
  assert.ok(afterSkip.decision.changes.awaitingJobIds.includes(followups[0].id));
  assert.deepEqual(products(await select(early)), [ids.F, ids.B, ids.C, ids.D]);
});

test("the strongest arriving first produces the same final shortlist", async (t) => {
  const { ids, cases, preview, select } = await setup(t);
  const space = await preview();
  const products = (result) => result.pairs.map(({ productId }) => productId);
  await cases("F", 5);
  assert.deepEqual(products(await select(space)), [ids.F]);
  for (const [letter, count] of [["E", 1], ["D", 2], ["C", 3], ["B", 4]]) await cases(letter, count);
  assert.deepEqual(products(await select(space)), [ids.F, ids.B, ids.C, ids.D]);
});

test("search uses ordinary shared public research and a host-only mention stays a hypothesis", async (t) => {
  const { ws, ops, kb, now, ids, accept, preview, select, rows } = await setup(t);
  const left = await preview();
  const right = await preview();
  await withWorkspace(ws, "company", async (db) => {
    await db.query("INSERT INTO ws.workspace (id, workspace_id, kind, name) VALUES ('company','company','company',$1)", [marker]);
    await db.query("INSERT INTO ws.sales_context (workspace_id, seller_product_id, lead_task) VALUES ('company',$1,$2)", [ids.A, marker]);
    await db.query(`INSERT INTO ws.competitor (workspace_id, id, key, kind, product_id, rank, selection, reason)
      VALUES ('company','private','private','product',$1,999,'main',$2)`, [ids.B, marker]);
  });
  const name = "Unverified Cloud";
  const quote = `Buyers shortlisted ${name} as an alternative to Snitcher.`;
  const fixture = buildBatch({
    productId: ids.A, scope: ["8"],
    pages: [{ url: `${domain}discussion`, text: quote, readAt: "2026-03-25T11:00:00Z" }],
    quotes: [{ key: "proof", page: 0, quote, authorType: "vendor", materialType: "review" }],
  });
  fixture.run.task.sections = [8];
  fixture.batch.mentions = [{ key: "unknown", name, domain: "unverified.example.com", context: "Possible alternative", evidenceKeys: ["proof"] }];
  await accept(fixture);
  const before = (await kb.query("SELECT id FROM kb.product ORDER BY id")).rows;

  const enqueued = await enqueuePreviewJob(ops, {
    ...left, action: "search", runAfter: now, deadline: new Date(now.getTime() + 60_000), now,
  });
  const claim = await claimPreviewJob(ops, { jobId: enqueued.id, now });
  const handlers = selectionHandlers({ ws, ops }, { limits });
  assert.deepEqual(await advancePreview({ ws, ops }, claim, { handlers, now: () => now }), { outcome: "advanced" });
  const first = await withWorkspace(ws, left.workspaceId, readPreviewRun);
  const second = await select(right);
  const rightRun = await withWorkspace(ws, right.workspaceId, readPreviewRun);
  assert.deepEqual(second.pairs, []);
  assert.deepEqual(second.reserve.map(({ name: item, productId, url, hypothesis }) => [item, productId, url, hypothesis]),
    [[name, null, undefined, true]]);
  assert.deepEqual(first.awaitingJobIds, second.decision.changes.awaitingJobIds);
  assert.deepEqual((await select(right)).decision.changes.awaitingJobIds, first.awaitingJobIds);
  assert.ok(first.actions.includes("search"));
  assert.deepEqual(first.outcome.selectionHypotheses, JSON.parse(JSON.stringify(second.reserve)));
  assert.deepEqual((await rows(left)).competitors, []);
  assert.deepEqual((await rows(right)).competitors, []);
  assert.equal((await rows({ workspaceId: "company" })).context.lead_task, marker);

  const jobs = (await ops.query("SELECT workspace_id, payload, id, request_ids FROM ops.job WHERE kind = 'research'")).rows;
  assert.ok(jobs.length > 0);
  const alternatives = jobs.filter(({ payload }) => payload.sections);
  assert.equal(alternatives.length, 1);
  for (const { workspace_id: workspaceId, payload, id, request_ids: requestIds } of jobs) {
    assert.equal(workspaceId, null);
    assert.equal(payload.taskId, id);
    assert.equal(requestIds.length, 2, "one request per preview across repeated selection");
    assert.ok(requestIds.every((requestId) => /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(requestId)),
      "public requests use independent random UUIDs");
    assert.ok(Object.values(first.outcome.selectionResearchIds).includes(requestIds[0]));
    assert.ok(Object.values(rightRun.outcome.selectionResearchIds).includes(requestIds[1]));
    assert.equal(payload.productId, ids.A);
    assert.equal(payload.mode, "research");
    assert.deepEqual(Object.keys(payload).sort(), ["budget", "mode", "priority", "productId", "taskId",
      payload.sections ? "sections" : "questionIds"].sort());
    for (const forbidden of [marker, leadTask, segment, name, left.workspaceId, right.workspaceId, left.previewId, right.previewId]) {
      assert.ok(!JSON.stringify(payload).includes(forbidden), forbidden);
    }
  }
  assert.deepEqual(alternatives[0].payload.sections, [1, 8]);
  assert.deepEqual((await kb.query("SELECT id FROM kb.product ORDER BY id")).rows, before);

  await withWorkspace(ws, right.workspaceId, async (db) => {
    assert.deepEqual((await db.query("SELECT workspace_id FROM ws.preview_run")).rows, [{ workspace_id: right.workspaceId }]);
    assert.equal((await db.query("SELECT * FROM ws.sales_context WHERE workspace_id = 'company'")).rowCount, 0);
    assert.equal((await db.query("UPDATE ws.competitor SET rank = 1 WHERE workspace_id = 'company'")).rowCount, 0);
  });
  await assert.rejects(withWorkspace(ws, right.workspaceId, (db) => db.query(`
    INSERT INTO ws.competitor (workspace_id, id, key, kind, product_id) VALUES ('company', 'foreign', 'foreign', 'product', $1)
  `, [ids.B])), { code: "42501" });
  await assert.rejects(ops.query("SELECT outcome FROM ws.preview_run"), { code: "42501" });
  await assert.rejects(kb.query("SELECT outcome FROM ws.preview_run"), { code: "42501" });
});

test("partial public progress does not schedule a second fast allowance for the same scope", async (t) => {
  const { kb, ops, ids, now, preview, select } = await setup(t);
  const space = await preview();
  await select(space);
  const { rows: [first] } = await ops.query(`
    SELECT id, request_ids, payload FROM ops.job
    WHERE kind = 'research' AND payload->>'productId' = $1 AND payload ? 'questionIds'
  `, [ids.A]);
  assert.ok(first.payload.questionIds.length > 1);
  await kb.query("UPDATE kb.question SET last_attempt_at = $2 WHERE id = $1", [first.payload.questionIds[0], now]);

  assert.ok((await select(space)).decision.changes.awaitingJobIds.includes(first.id));
  assert.deepEqual((await ops.query(`
    SELECT id, request_ids, payload FROM ops.job
    WHERE kind = 'research' AND payload->>'productId' = $1 AND payload ? 'questionIds'
  `, [ids.A])).rows, [first]);
});

test("accepted comparison and event addresses reach the public worker and share only the exact target", async (t) => {
  const { ws, ops, kb, now, ids, accept, cases, preview, rows } = await setup(t);
  const lookup = async () => [{ address: "93.184.216.34", family: 4 }];
  const shared = "https://shared.example.com";
  const alpha = { name: "Birch Analytics", url: `${shared}/Analytics` };
  const beta = { name: "Birch Enrich", url: `${shared}/Enrich` };
  async function offer({ name, url }, branch) {
    const quote = branch === "event" ? `Linden evaluated Snitcher and [${name}](${url}).`
      : `Compare Snitcher with [${name}](${url}).`;
    const fixture = buildBatch({
      productId: ids.A, scope: ["8"],
      pages: [{ url: `${domain}platform/${branch}-${encodeURIComponent(name)}`, text: quote, readAt: "2026-03-25T11:00:00Z" }],
      quotes: [{ key: "proof", page: 0, quote, authorType: "vendor", materialType: branch === "event" ? "case_study" : "comparison" }],
    });
    fixture.run.task.sections = [8];
    if (branch === "event") fixture.batch.events = [{
      key: "evaluation", customer: { name: "Linden" }, kind: "evaluated", confirmation: "vendor_case",
      participants: [{ name: "Snitcher", role: "considered" }, { name, domain: url, role: "considered" }], evidenceKeys: ["proof"],
    }];
    else fixture.batch.mentions = [{ key: "alternative", name, domain: url, context: "Alternative", evidenceKeys: ["proof"] }];
    await accept(fixture);
  }
  await offer(alpha, "comparison");
  await offer(alpha, "event");
  await offer(beta, "event");
  const discovered = (await readPublicCandidates(ws, ids.A)).candidates.filter(({ identifyUrl }) => identifyUrl);
  assert.deepEqual(discovered.map(({ identifyUrl, addressProofs }) => [identifyUrl, addressProofs.length]),
    [[alpha.url, 2], [beta.url, 1]]);
  assert.ok(discovered.every(({ url, productId, addressProofs }) => !url && !productId
    && addressProofs.every(({ evidenceId, attemptId }) => evidenceId && attemptId)));
  for (const suffix of ["Refused", "Later", "Unused"]) {
    await offer({ name: `Candidate ${suffix}`, url: `https://${suffix.toLowerCase()}.example.com/product` }, "comparison");
  }
  const selectingLookup = (host) => host === "refused.example.com" ? [] : lookup();
  const legacy = await enqueueJob(ops, {
    taskId: "legacy-other", mode: "identify", target: { url: `${shared}/` }, priority: "interactive",
    budget: { maxSearches: 1, maxFetches: 3, deadline: new Date(+now + 15_000).toISOString() },
  }, { reason: "initial", now });
  const [left, right] = await Promise.all([preview(), preview()]);
  const selection = (space, at = now, options = {}) => selectPreview({ ws, ops }, {
    ...space, now: at, stillOwned: async () => true,
  }, { limits, lookup: selectingLookup, ...options });
  let owned = true;
  assert.equal(await selectPreview({ ws, ops }, { ...left, now, stillOwned: async () => owned }, {
    limits, lookup: (host) => {
      if (host === "later.example.com") owned = false;
      return selectingLookup(host);
    },
  }), null);
  const interrupted = await withWorkspace(ws, left.workspaceId, readPreviewRun);
  const [reserved] = Object.entries(interrupted.outcome.fastResearch).filter(([, { kind }]) => kind === "candidateIdentify");
  assert.equal(reserved[1].task.target.url, "https://later.example.com/product");
  assert.equal(await getJob(ops, reserved[0]), null);
  const [first, second] = await Promise.all([selection(left), selection(right)]);
  const waiting = first.decision.changes.awaitingJobIds;
  assert.deepEqual(new Set(waiting), new Set(second.decision.changes.awaitingJobIds));
  assert.ok(!waiting.includes(legacy.id));
  assert.deepEqual(first.pairs, []);
  assert.deepEqual((await rows(left)).competitors, []);
  assert.ok(first.reserve.every(({ url, hypothesis }) => !url && hypothesis));
  const jobs = (await Promise.all(waiting.map((id) => getJob(ops, id))))
    .filter(({ payload }) => payload.mode === "identify");
  const identify = (url) => jobs.find(({ payload }) => payload.target.url === url);
  assert.equal((await getJob(ops, reserved[0])).id, identify(reserved[1].task.target.url).id);
  assert.equal(jobs.length, 3, "four admissions include the DNS refusal and exclude the fifth address");
  assert.ok(jobs.every(({ payload, request_ids }) => request_ids.length === 2
    && JSON.stringify(Object.keys(payload).sort()) === '["budget","mode","priority","target","taskId"]'));
  assert.ok(identify(alpha.url) && identify(beta.url) && identify(alpha.url).id !== identify(beta.url).id);
  const run = await withWorkspace(ws, left.workspaceId, readPreviewRun);
  assert.equal(Object.values(run.outcome.fastResearch).filter(({ kind }) => kind === "candidateIdentify").length, 4);
  assert.deepEqual((await selection(left)).decision.changes.awaitingJobIds.sort(), waiting.sort());

  for (const letter of ["B", "C", "D", "E"]) await cases(letter, 1);
  const reordered = await selection(left);
  const waitingAfterReorder = await Promise.all(reordered.decision.changes.awaitingJobIds.map((id) => getJob(ops, id)));
  assert.equal(waitingAfterReorder.filter(({ payload }) => payload.mode === "identify" || payload.productId !== ids.A).length, 4);
  assert.ok(jobs.every(({ id }) => reordered.decision.changes.awaitingJobIds.includes(id)));
  assert.equal((await ops.query("SELECT 1 FROM ops.job WHERE payload->>'mode' = 'identify'")).rowCount, 4);

  const lost = await claimJob(ops, { jobId: identify(alpha.url).id, now, leaseMs: 1 });
  const workAt = new Date(+now + 2);
  const work = ({ url }, name, { unknown = false } = {}) => processNextJob({
    ops, kb, jobId: identify(url).id, now: () => workAt, lookup, config: { ...paidSettings(), live: true },
    client: { messages: { async create(request) {
      assert.deepEqual(JSON.parse(request.messages[0].content), { mode: "identify", target: { url } });
      if (unknown) throw new Error("connection lost");
      const quote = `${name} helps ${segment} ${leadTask}.`;
      const draft = { mentions: [], evidence: [{ key: "own", url, quote, authorType: "vendor", materialType: "docs",
        locator: "", publishedAt: "" }],
        identity: [{ vendor: { name: "Birch", domain: shared }, verdict: "one_product", evidenceKeys: ["own"],
          products: [{ name, formerNames: [], urls: [url], buyer: segment, job: leadTask, isMain: true }] }],
      };
      return { stop_reason: "end_turn", usage: { ...messages.usage, server_tool_use: { web_fetch_requests: 1 } },
        content: [
          { type: "server_tool_use", name: "web_fetch", id: "read", input: { url } },
          { type: "web_fetch_tool_result", tool_use_id: "read", content: {
            type: "web_fetch_result", url, retrieved_at: workAt.toISOString(),
            content: { type: "document", title: "Product", source: { type: "text", media_type: "text/plain", data: quote } },
          } },
          { type: "text", text: JSON.stringify(draft) },
        ],
      };
    } } },
  });
  const result = await work(alpha, alpha.name);
  assert.equal(result.state, "done");
  assert.equal(result.jobId, lost.id);
  assert.equal((await getJob(ops, lost.id)).attempts, 2);
  assert.equal(result.next.length, 1, JSON.stringify(result));
  assert.equal((await getJob(ops, result.next[0])).payload.budget.maxFetches, 1);
  const wrongName = await work(beta, "Birch Forms");
  assert.equal(wrongName.state, "done");
  assert.equal(wrongName.next.length, 1);
  const later = identify("https://later.example.com/product");
  assert.equal((await work({ url: later.payload.target.url }, null, { unknown: true })).state, "usage_unknown");
  assert.equal((await work({ url: later.payload.target.url }, null, { unknown: true })).state, "idle");
  const { candidates: reread, events } = await readPublicCandidates(ws, ids.A);
  assert.ok(reread.some(({ name, productId, comparisons }) => name === alpha.name && productId && comparisons.length));
  assert.ok(reread.some(({ name, productId, identifyUrl }) => name === beta.name && !productId && !identifyUrl));
  assert.ok(events.some(({ participants }) => participants.some(({ name, role, productId }) =>
    name === alpha.name && role === "considered" && productId)));
  assert.ok(events.some(({ participants }) => participants.some(({ name, role, mentionId }) =>
    name === beta.name && role === "considered" && mentionId)));
  const after = await selection(left, workAt);
  assert.ok(after.decision.changes.awaitingJobIds.includes(result.next[0]));
  const observed = await previewFastWork(ops, run.outcome.fastResearch);
  assert.ok(observed.fast.some(({ id }) => id === result.next[0]));
  assert.ok(!observed.continuations.some(({ kind }) => kind === "candidateIdentify"));
  assert.equal((await rows(left)).materials, 0);

  const incomplete = await claimJob(ops, { jobId: wrongName.next[0], now: workAt });
  assert.ok(await finishJob(ops, incomplete, { status: "done", now: workAt, result: {
    error: "max_tokens", remainingBudget: { ...incomplete.payload.budget, maxSearches: 0 },
  } }));
  const { continuations } = await previewFastWork(ops, run.outcome.fastResearch);
  assert.deepEqual(continuations.map(({ sourceJobId, task, used }) => [sourceJobId, task.mode, used]),
    [[incomplete.id, "research", { searches: 1, fetches: 0 }]]);

  const initial = await claimJob(ops, { jobId: result.next[0], now: workAt });
  assert.ok(await finishJob(ops, initial, { status: "done", now: workAt }));
  const late = new Date(+now + limits.fastStageMs + 1);
  const deadline = new Date(+late + 1000).toISOString();
  await withWorkspace(ws, left.workspaceId, (db) => db.query(`
    UPDATE ws.preview_run SET outcome = outcome || jsonb_build_object('followUp', jsonb_build_object('deadline', $1::text))
  `, [deadline]));
  const runAtCutoff = { scheduleFast: false, continueAdmitted: true };
  const afterCutoff = await selection(left, late, runAtCutoff);
  const [productId] = afterCutoff.admittedProducts;
  assert.equal(productId, reread.find(({ name }) => name === alpha.name).productId);
  const bounded = (await Promise.all(afterCutoff.decision.changes.awaitingJobIds.map((id) => getJob(ops, id))))
    .find(({ payload }) => payload.productId === productId);
  assert.equal(bounded?.payload.priority, "background");
  assert.deepEqual(bounded?.payload.budget, { maxSearches: 1, maxFetches: 3, deadline });
  assert.ok((await selection(left, late, runAtCutoff)).decision.changes.awaitingJobIds.includes(bounded.id));
  assert.equal((await ops.query("SELECT 1 FROM ops.job WHERE payload->>'mode' = 'identify'")).rowCount, 4);
  const expiredCalls = [];
  await selectPreview({ ws, ops }, {
    ...left, now: new Date(deadline), stillOwned: async () => true, call: model(left.workspaceId, expiredCalls),
  }, { limits, lookup: selectingLookup, ...runAtCutoff });
  assert.equal(expiredCalls.length, 0, "an expired follow-up must not start a new fit call");
});

async function waitForRootLock(owner) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const { rows: [locks] } = await owner.query("SELECT EXISTS (SELECT 1 FROM pg_locks WHERE NOT granted) AS blocked");
    if (locks.blocked) return;
    await delay(10);
  }
  assert.fail("selection must wait for the root lock");
}

test("selection refuses companies, stale steps and a preview expired while waiting for its root", async (t) => {
  const { ws, owner, cases, preview, select, rows, calls } = await setup(t);
  const space = await preview();
  await cases("B", 1);
  assert.equal(await select({ ...space, step: 0 }), null);
  await withWorkspace(ws, "company", (db) => db.query(
    "INSERT INTO ws.workspace (id, workspace_id, kind, name) VALUES ('company','company','company','company')",
  ));
  assert.equal(await select({ workspaceId: "company", step: space.step }), null);

  const beforeSave = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const pending = select(space, { stillOwned: async () => {
    beforeSave.resolve();
    await resume.promise;
    return true;
  } });
  await Promise.race([beforeSave.promise, pending]);
  await withWorkspace(ws, space.workspaceId, async (db) => {
    await db.query("SELECT id FROM ws.workspace FOR UPDATE");
    resume.resolve();
    await waitForRootLock(owner);
    await db.query("UPDATE ws.workspace SET expires_at = clock_timestamp()");
  });
  assert.equal(await pending, null);
  assert.deepEqual(await rows(space), { context: undefined, competitors: [], materials: 0 });
  assert.equal((await rows({ workspaceId: "company" })).context, undefined);

  const beforeFit = await preview();
  const callsBefore = calls.length;
  assert.equal(await select(beforeFit, { stillOwned: async () => {
    await withWorkspace(ws, beforeFit.workspaceId, (db) => db.query("UPDATE ws.workspace SET expires_at = clock_timestamp()"));
    return true;
  } }), null);
  assert.equal(calls.length, callsBefore, "renewing the claim does not authorize a call for an expired preview");
});

test("a replaced queue claim cannot record a fit after waiting for the preview root", async (t) => {
  const { ws, ops, owner, now, cases, preview, rows } = await setup(t);
  const space = await preview();
  await cases("B", 1);
  const job = await enqueuePreviewJob(ops, {
    ...space, action: "search", runAfter: now, deadline: new Date(now.getTime() + 60_000), now,
  });
  const claim = await claimPreviewJob(ops, { jobId: job.id, now });
  const started = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const call = model(space.workspaceId, []);
  const create = call.client.messages.create;
  call.client.messages.create = async (request) => {
    started.resolve();
    await resume.promise;
    return create(request);
  };
  const handlers = selectionHandlers({ ws, ops }, { limits, fitCall: () => call });
  const advance = advancePreview({ ws, ops }, claim, { handlers });
  await Promise.race([started.promise, advance]);
  try {
    await withWorkspace(ws, space.workspaceId, async (db) => {
      await db.query("SELECT id FROM ws.workspace FOR UPDATE");
      resume.resolve();
      await waitForRootLock(owner);
      await ops.query("UPDATE ops.job SET lease_until = clock_timestamp() - interval '1 second' WHERE id = $1", [job.id]);
      const replacement = await claimPreviewJob(ops, { jobId: job.id });
      assert.equal(replacement.attempts, claim.attempts + 1);
    });
  } finally {
    resume.resolve();
    assert.deepEqual(await advance, { outcome: "lost_claim" });
  }
  assert.equal((await withWorkspace(ws, space.workspaceId, readPreviewRun)).outcome, null);
  assert.deepEqual(await rows(space), { context: undefined, competitors: [], materials: 0 });
  assert.equal((await ops.query("SELECT id FROM ops.job WHERE kind = 'research'")).rowCount, 0);
});
