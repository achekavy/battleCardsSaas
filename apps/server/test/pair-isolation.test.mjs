import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { withTransaction } from "../src/db/pool.mjs";
import { withWorkspace } from "../src/db/workspace.mjs";
import { traceFragment } from "../src/materials/history.mjs";
import { dispatchPending } from "../src/ops/dispatch.mjs";
import { processPairJob } from "../src/ops/pair-worker.mjs";
import { runComparisons } from "../src/pair/run.mjs";
import { exportRelease } from "../src/release/export.mjs";
import { readRelease, readReleaseRow } from "../src/release/read.mjs";
import { acceptPairBatch, buildBatch } from "./helpers/pair.mjs";
import { dumpSchema, marksIn, markersOf } from "./helpers/pair-markers.mjs";
import { startTestPostgres } from "./helpers/postgres.mjs";
import { controlModel, controlWorld, datedNow, modelDouble, pairInput, smallPairWorld } from "./helpers/pair-run.mjs";

test("two companies and a preview keep release versions and sight of lead context private", async (t) => {
  const { pools } = await startTestPostgres(t, { maxConnections: 1 });
  const { deps, create, productIds } = await smallPairWorld(pools);
  const spaces = [
    ["W_A", productIds.alpha, productIds.bravo, "lead-marker-a"],
    ["W_B", productIds.bravo, productIds.alpha, "lead-marker-b"],
    ["V", productIds.alpha, productIds.bravo, "lead-marker-preview", "preview"],
    ["W_C", productIds.charlie, productIds.alpha, "lead-marker-c"],
  ];
  const notices = [];
  for (const [workspaceId, seller, rival, marker, kind] of spaces) {
    await create(workspaceId, seller, kind);
    const calls = [];
    const result = await runComparisons(deps, workspaceId, [pairInput(rival, { leadTask: marker })], {
      operationKey: "same-private-operation", call: modelDouble(calls), now: datedNow,
    });
    const release = await readRelease(deps.ws, workspaceId, { now: datedNow() });
    assert.equal(release.n, 1);
    assert.equal(release.competitors[0].cards.length, 1);
    assert.ok(JSON.stringify(calls).includes(marker));
    for (const [, , , other] of spaces.filter(([id]) => id !== workspaceId)) {
      assert.ok(!JSON.stringify([calls, release]).includes(other));
    }
    notices.push(result.release);
  }
  const [a, b, preview] = notices;
  assert.equal(a.competitors[0].cards[0].id, preview.competitors[0].cards[0].id);
  assert.notEqual(a.competitors[0].cards[0].versionId, preview.competitors[0].cards[0].versionId);
  const { rows: [link] } = await withWorkspace(deps.ws, "W_A", (db) => db.query(
    "SELECT locator FROM ws.thesis_link WHERE material_version_id = $1 ORDER BY locator LIMIT 1",
    [a.competitors[0].documentVersionId],
  ));
  const visible = await traceFragment(deps.ws, "W_A", 1, "doc:leadfeeder", link.locator);
  assert.equal(visible.versionId, a.competitors[0].documentVersionId);
  assert.equal(visible.sources.length, 1);
  await assert.rejects(traceFragment(deps.ws, "W_B", 1, "doc:leadfeeder", link.locator), { code: "material_unavailable" });
  const foreign = await withWorkspace(deps.ws, "W_A", (db) =>
    db.query("SELECT id FROM ws.material_version WHERE id = $1", [b.competitors[0].cards[0].versionId]));
  assert.equal(foreign.rowCount, 0);
  assert.equal((await deps.ws.query("SELECT id FROM ws.material_version")).rowCount, 0);
});

// The whole matrix of the design on the full control data: two companies that sell
// against each other, a preview of each product, one price change for everybody.
test("four workspaces, one price change: no mark, row or job crosses a border", async (t) => {
  const { pools } = await startTestPostgres(t);
  const admin = pools.migration;
  const world = await controlWorld(pools);
  const { deps, productIds, profiles, scenarios } = world;
  // The first facts were recorded before any workspace appeared.
  await dispatchPending(deps, { now: datedNow() });
  const lead = { volume: "1000 identified-company/month" };
  const rivals = { W_A: [productIds.bravo, productIds.charlie], W_B: [productIds.alpha], V: [productIds.bravo], V2: [productIds.alpha] };
  const sellers = { W_A: productIds.alpha, W_B: productIds.bravo, V: productIds.alpha, V2: productIds.bravo };
  const spaces = Object.keys(rivals);
  const pick = (input) => input.competitor.name === "Lead Forensics" ? scenarios.charlie
    : input.seller.name === "Leadfeeder" ? [] : scenarios.situations.filter(({ key }) => key !== "price:volume");
  const model = controlModel({ profiles, situationsOf: pick, gapsOf: (input) => {
    const condition = input.conditions.find(({ predicate, subject }) => predicate === "integration.action" && subject.action === "create-in");
    return condition ? [{ topic: "integrations", feature: "", code: "missing_data", explanation: "It is not confirmed how companies are created.", conditionKeys: [condition.key] }] : [];
  } });
  const inputs = Object.fromEntries(spaces.map((id) => [id, []]));
  const caller = (id) => (args) => { inputs[id].push(structuredClone(args.input)); return model(args); };
  const questionBudget = { maxSearches: 0, maxFetches: 0, deadline: "2027-01-30T00:00:00Z" };
  const build = (id, context, target = id) => runComparisons(deps, target, rivals[id].map((rival) => pairInput(rival, { ...lead, ...context })),
    { operationKey: `build-${target}`, call: caller(id), now: datedNow, questionBudget });
  const inside = (id, sql, args = []) => withWorkspace(deps.ws, id, (db) => db.query(sql, args));
  const wsRows = async (id) => (await inside(id, `
    SELECT (SELECT jsonb_agg(to_jsonb(v) ORDER BY v.id) FROM ws.material_version v) AS versions,
      (SELECT jsonb_agg(to_jsonb(r) ORDER BY r.n) FROM ws.release r) AS releases,
      (SELECT jsonb_agg(to_jsonb(c) ORDER BY c.id) FROM ws.competitor c) AS competitors,
      (SELECT jsonb_agg(to_jsonb(g) ORDER BY g.id) FROM ws.topic_gap g) AS gaps
  `)).rows[0];

  // A preview sees the same whether or not the company exists.
  const kinds = { V: "preview", V2: "preview" };
  for (const id of ["V", "V2"]) {
    await world.create(id, sellers[id], "preview");
    await build(id, {});
  }
  const alone = { V: structuredClone(inputs.V), V2: structuredClone(inputs.V2) };
  for (const id of ["W_A", "W_B"]) {
    await world.create(id, sellers[id], kinds[id]);
    await build(id, { leadTask: markersOf(id).leadTask });
    // Editing is not implemented yet: a private text typed by the company stands in for an edit.
    await inside(id, "UPDATE ws.competitor SET reason = $1, objection_context = $2", [markersOf(id).reason, markersOf(id).edit]);
  }
  const company = { W_A: await wsRows("W_A"), W_B: await wsRows("W_B") };
  for (const [id, twin] of [["V", "V_TWIN"], ["V2", "V2_TWIN"]]) {
    inputs[id].length = 0;
    await world.create(twin, sellers[id], "preview");
    await build(id, {}, twin);
    assert.deepEqual(inputs[id], alone[id], `${id}: a company next to a preview changes nothing in its inputs`);
  }
  assert.deepEqual({ W_A: await wsRows("W_A"), W_B: await wsRows("W_B") }, company, "previews leave the companies as they were");

  // One public question per product, whoever asked.
  const { rows: research } = await deps.ops.query("SELECT workspace_id, payload FROM ops.job WHERE kind = 'research'");
  const asked = research.flatMap(({ payload }) => payload.questionIds);
  assert.equal(new Set(asked).size, asked.length);
  assert.ok(asked.length > 0 && research.every(({ workspace_id: id }) => id === null));

  // The price of B changes: it is a competitor in W_A and V and the seller in W_B and V2.
  const releases = Object.fromEntries(await Promise.all(spaces.map(async (id) => [id, await withWorkspace(deps.ws, id, (db) => readReleaseRow(db, id))])));
  const swap = (text) => text.replaceAll("€369", "€399");
  const price = { ...profiles.claims["b.activate.annual"], value: { ...profiles.claims["b.activate.annual"].value, amount: 399 }, vendorWording: swap(profiles.claims["b.activate.annual"].vendorWording) };
  const page = { ...profiles.pages["b.pricing"], text: swap(profiles.pages["b.pricing"].text), readAt: "2026-12-24T08:00:00Z" };
  const quote = { ...profiles.evidence["b.activate.annual"], quote: swap(profiles.evidence["b.activate.annual"].quote) };
  const batch = buildBatch({ ...profiles, claims: { ...profiles.claims, "b.activate.annual": price }, pages: { ...profiles.pages, "b.pricing": page }, evidence: { ...profiles.evidence, "b.activate.annual": quote } },
    { product: "bravo", pages: ["b.pricing"], evidence: ["b.activate.annual"], claims: ["b.activate.annual"], events: [], gaps: [] }, { batchId: "batch:price" });
  const { result: accepted } = await acceptPairBatch(deps.kb, { ...batch, productId: productIds.bravo });
  assert.deepEqual([accepted.rejected, accepted.changes.map(({ kind }) => kind)], [[], ["changed"]]);
  const later = () => new Date("2026-12-24T12:00:00Z");
  await dispatchPending(deps, { now: later() });
  const { rows: jobs } = await deps.ops.query("SELECT workspace_id, payload FROM ops.job WHERE kind = 'rebuild' ORDER BY workspace_id");
  assert.deepEqual(jobs.map(({ workspace_id: id }) => id), ["V", "V2", "V2_TWIN", "V_TWIN", "W_A", "W_B"]);
  assert.ok(!JSON.stringify(jobs.map(({ payload }) => payload)).includes("lead-forensics"), "the pair without this price is not touched");
  for (const id of spaces) inputs[id].length = 0;
  for (const { workspace_id: workspaceId } of jobs) {
    const options = workspaceId.startsWith("V") ? {
      preparePreviewCall(id) {
        assert.ok(id.startsWith("V"));
        return caller(id.replace("_TWIN", ""));
      },
    } : {
      makeCall(id) {
        assert.ok(id.startsWith("W_"));
        return caller(id);
      },
    };
    const done = await processPairJob(deps, { ...options, now: later, questionBudget });
    assert.equal(done.state, "done", done.code);
  }
  const outputs = {};
  const root = await mkdtemp(join(await realpath(tmpdir()), "pair-isolation-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const id of spaces) {
    const release = await readRelease(deps.ws, id, { now: later() });
    assert.equal(release.n, 2, id);
    const target = join(root, id);
    await exportRelease(deps.ws, id, target, { now: later() });
    const files = await readdir(target, { recursive: true, withFileTypes: true });
    const texts = await Promise.all(files.filter((file) => file.isFile()).map(async (file) => readFile(join(file.parentPath, file.name), "utf8")));
    outputs[id] = JSON.stringify([release, texts, await readRelease(deps.ws, id, { number: 1 }), await wsRows(id), inputs[id]]);
    assert.match(id === "W_B" || id === "V2" ? release.brief : release.competitors.find(({ key }) => key === "leadfeeder").document, /€399/, id);
    await assert.rejects(exportRelease(deps.ws, id, join(process.cwd(), `leak-${id}`), { now: later() }), { code: "export_inside_repository" });
  }
  const forensics = (row) => row.content.competitors.find(({ key }) => key === "lead-forensics");
  assert.deepEqual(forensics(await withWorkspace(deps.ws, "W_A", (db) => readReleaseRow(db, "W_A"))), forensics(releases.W_A));

  // Marks: each is present at home, and nowhere else.
  assert.deepEqual(marksIn(outputs.W_A, "W_A").length, 3);
  assert.deepEqual(marksIn(outputs.W_B, "W_B").length, 3);
  const publicRows = JSON.stringify([await dumpSchema(admin, "kb"), await dumpSchema(admin, "ops")]);
  for (const owner of ["W_A", "W_B"]) {
    assert.deepEqual(marksIn(publicRows, owner), [], "public data and service tables");
    for (const id of spaces.filter((other) => other !== owner)) assert.deepEqual(marksIn(outputs[id], owner), [], `${owner} → ${id}`);
  }
  // The scan does find a planted leak.
  await assert.rejects(withTransaction(admin, async (db) => {
    await db.query("UPDATE kb.question SET text = text || $1 WHERE id = $2", [markersOf("W_A").reason, asked[0]]);
    assert.equal(marksIn(await dumpSchema(db, "kb"), "W_A").length, 1);
    throw new Error("undo the planted leak");
  }), /undo the planted leak/);

  // Known IDs of another workspace give nothing, neither to read nor to change.
  for (const owner of spaces) {
    const { rows: [own] } = await inside(owner, "SELECT v.id FROM ws.material_version v JOIN ws.material m ON m.id = v.material_id WHERE m.kind = 'document' ORDER BY v.created_at LIMIT 1");
    const { rows: [link] } = await inside(owner, "SELECT id, locator FROM ws.thesis_link WHERE material_version_id = $1 ORDER BY locator LIMIT 1", [own.id]);
    assert.ok(link, `${owner} reads its own rows`);
    for (const id of spaces.filter((other) => other !== owner)) {
      assert.equal((await inside(id, "SELECT 1 FROM ws.material_version WHERE id = $1", [own.id])).rowCount, 0);
      assert.equal((await inside(id, "UPDATE ws.material_version SET status = 'failed' WHERE id = $1", [own.id])).rowCount, 0);
      assert.equal((await inside(id, "SELECT 1 FROM ws.thesis_link WHERE id = $1", [link.id])).rowCount, 0);
      await assert.rejects(inside(id, "UPDATE ws.release SET workspace_id = $1", [owner]), { code: "42501" });
    }
  }
  for (const table of ["ws.material_version", "ws.topic_gap", "ws.competitor"]) {
    await assert.rejects(deps.kb.query(`SELECT * FROM ${table}`), { code: "42501" });
    await assert.rejects(deps.ops.query(`SELECT * FROM ${table}`), { code: "42501" });
  }
});
