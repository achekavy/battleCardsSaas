import assert from "node:assert/strict";
import test from "node:test";
import { withWorkspace } from "../src/db/workspace.mjs";
import { claimJob, finishJob } from "../src/ops/jobs.mjs";
import { createPreview, PreviewNotFound, withPreviewAccess } from "../src/preview/access.mjs";
import { ChoiceError, submitChoice } from "../src/preview/choice.mjs";
import { afterIdentify, identifyHandlers, PreviewInputError, previewTarget, resolveSeller } from "../src/preview/identify.mjs";
import { readPreviewRun, updatePreviewRun } from "../src/preview/store.mjs";
import { startTestPostgres } from "./helpers/postgres.mjs";

const now = new Date("2026-12-24T10:00:00Z");
const budget = (at) => ({ maxSearches: 1, maxFetches: 3, deadline: new Date(at.getTime() + 15_000).toISOString() });
const publicDns = async () => [{ address: "93.184.216.34", family: 4 }];
let dnsCalls = 0;
const noDns = async () => { dnsCalls += 1; throw new Error("DNS must not be used"); };

async function seedRegistry(owner) {
  let n = 0;
  const bind = async (productId, host, path, { isMain = false, mainProduct = false } = {}) => {
    n += 1;
    await owner.query("INSERT INTO kb.source (id, url) VALUES ($1, $2)", [`s${n}`, `https://${host}${path}`]);
    await owner.query(`INSERT INTO kb.evidence (id, source_id, locator, quote, quote_hash, author_type, material_type, origin_key)
      VALUES ($1, $2, 'p1', 'Official page', 'h', 'vendor', 'about', $3)`, [`e${n}`, `s${n}`, host]);
    await owner.query(`INSERT INTO kb.product_domain (host, path_prefix, product_id, is_main, url, evidence_id, valid_from, is_main_product)
      VALUES ($1, $2, $3, $4, $5, $6, '2026-01-01T00:00:00Z', $7)`, [host, path, productId, isMain, `https://${host}${path}`, `e${n}`, mainProduct]);
  };
  await owner.query(`
    INSERT INTO kb.vendor (id, name, main_domain) VALUES ('v-relay', 'Relay Inc', 'relay.example.org'), ('v-main', 'Main Co', 'main.example.org');
    INSERT INTO kb.product (id, vendor_id, name) VALUES
      ('p-platform', 'v-relay', 'Relay Platform'), ('p-api', 'v-relay', 'Relay API'),
      ('p-core', 'v-main', 'Main Core'), ('p-addon', 'v-main', 'Main Addon');
  `);
  await bind("p-platform", "relay.example.org", "/", { isMain: true });
  await bind("p-api", "relay.example.org", "/api", { isMain: true });
  await bind("p-api", "relay-dev.example.org", "/", { isMain: false });
  await bind("p-core", "main.example.org", "/", { isMain: true, mainProduct: true });
  await bind("p-addon", "main.example.org", "/addon", { isMain: true });
}

test("address syntax is checked before a preview exists", () => {
  assert.equal(previewTarget("Bücher.Example.org"), "https://xn--bcher-kva.example.org/");
  assert.equal(previewTarget("https://www.Relay.example.org/Pricing?utm_source=ad"), "https://www.relay.example.org/Pricing");
  for (const bad of ["http://10.0.0.1/", "localhost", "https://user:pw@relay.example.org/", "relay.example.org:8443", "relay .example.org", "ftp://relay.example.org/", ""]) {
    assert.throws(() => previewTarget(bad), (error) => error instanceof PreviewInputError && error.code === "invalid_domain", bad);
  }
});

test("the seller is resolved from the registry first and researched only when unknown", async (t) => {
  const { pools } = await startTestPostgres(t, { maxConnections: 4 });
  const { migration: owner, kb_writer: kb, ops_worker: ops, ws_worker: ws } = pools;
  await seedRegistry(owner);
  const resolve = (url, options = {}) => resolveSeller({ kb, ops }, { url, taskId: options.taskId ?? `t-${Math.random()}`, budget: budget(now) }, {
    dailyCeiling: options.ceiling ?? 5, now, lookup: options.lookup ?? publicDns,
  });
  const jobs = async () => (await owner.query("SELECT count(*)::int AS n FROM ops.job")).rows[0].n;

  await t.test("an exact path, a main product and equal products on one host", async () => {
    // Known addresses work without DNS: a site that is down still resolves.
    assert.deepEqual(await resolve("https://relay.example.org/api/v2", { lookup: noDns }), { state: "found", productId: "p-api" });
    assert.deepEqual(await resolve("https://main.example.org/", { lookup: noDns }), { state: "found", productId: "p-core" });
    assert.deepEqual(await resolve("https://relay.example.org/", { lookup: noDns }), {
      state: "needs_choice",
      choices: [{ name: "Relay API", url: "https://relay.example.org/api" }, { name: "Relay Platform", url: "https://relay.example.org/" }],
    });
    assert.equal(await jobs(), 0);
    assert.equal(dnsCalls, 0, "known addresses never touch DNS");
  });

  await t.test("an unknown site that cannot be resolved or resolves privately gets a reason and no job", async () => {
    assert.deepEqual(await resolve("https://down.example.org/", { lookup: async () => { throw new Error("ENOTFOUND"); } }), { state: "failed", reason: "site_unreachable" });
    assert.deepEqual(await resolve("https://inside.example.org/", { lookup: async () => [{ address: "10.0.0.7", family: 4 }] }), { state: "failed", reason: "unsafe_address" });
    assert.deepEqual(await resolve("https://mixed.example.org/", { lookup: async () => [{ address: "93.184.216.34", family: 4 }, { address: "fd00::1", family: 6 }] }), { state: "failed", reason: "unsafe_address" });
    assert.equal(await jobs(), 0);
  });

  await t.test("a new site starts one identify; a second preview joins it; the outcome follows the job", async () => {
    const first = await resolve("https://new.example.org/", { taskId: "id-1" });
    const second = await resolve("https://new.example.org/pricing", { taskId: "id-2" });
    assert.equal(first.state, "identifying");
    assert.equal(second.jobId, first.jobId);
    assert.deepEqual(await afterIdentify({ kb, ops }, { url: "https://new.example.org/", jobId: first.jobId }), { state: "identifying", jobId: first.jobId });

    const claim = await claimJob(ops, { now });
    await finishJob(ops, claim, { status: "done", result: { outcome: "not_a_product" }, now });
    assert.deepEqual(await afterIdentify({ kb, ops }, { url: "https://new.example.org/", jobId: first.jobId }), { state: "failed", reason: "product_not_identified" });
  });

  await t.test("over the daily ceiling a new site is deferred, a known one is not", async () => {
    assert.equal((await resolve("https://later.example.org/", { ceiling: 0 })).state, "deferred");
    assert.equal((await resolve("https://main.example.org/", { ceiling: 0, lookup: noDns })).state, "found");
  });

  await t.test("step handlers record the choice wait and the night wait", async () => {
    const handlers = identifyHandlers({ kb, ops }, { dailyCeiling: 0, budget, lookup: publicDns });
    const base = { workspaceId: "V", step: 3, domain: "https://relay.example.org/", selectedUrl: null, awaitingJobIds: [], timings: {}, state: "identifying" };
    const choice = await handlers.identify.run({ run: base, now });
    assert.equal(choice.changes.state, "needs_choice");
    assert.deepEqual(choice.changes.timings.waits, [{ kind: "choice", from: now.toISOString() }]);
    assert.deepEqual(choice.actions, ["choice_wake"]);

    const deferred = await handlers.identify.run({ run: { ...base, domain: "https://night.example.org/" }, now });
    assert.deepEqual([deferred.changes.state, deferred.changes.reasons, deferred.actions], ["deferred", ["deferred_until_night"], ["night_start"]]);
    assert.equal(handlers.night_start.schedule({ deferredUntil: deferred.changes.deferredUntil }).runAfter, "2026-12-25T02:00:00.000Z");

    const night = await handlers.night_start.run({ run: { ...base, domain: "https://night.example.org/", ...deferred.changes }, now: new Date("2026-12-25T02:00:00Z") });
    assert.equal(night.changes.state, "identifying");
    assert.equal(night.changes.deferredUntil, null);
    assert.equal(night.changes.timings.waits[0].to, "2026-12-25T02:00:00.000Z");
    const { rows: [job] } = await owner.query("SELECT priority FROM ops.job WHERE id = $1", [night.changes.awaitingJobIds[0]]);
    assert.equal(job.priority, "background");

    const found = await handlers.identify.run({ run: { ...base, domain: "https://main.example.org/" }, now });
    assert.deepEqual([found.changes.state, found.changes.productId, found.actions], ["searching", "p-core", ["search"]]);
  });

  await t.test("a choice: offered product or same-site page, first answer wins, other domains refused", async () => {
    const preview = async () => {
      const access = await createPreview(ws, { domain: "https://relay.example.org/", receivedAt: now.toISOString() });
      await withWorkspace(ws, access.workspaceId, (client) => updatePreviewRun(client, 0, {
        state: "needs_choice",
        choices: [{ name: "Relay API", url: "https://relay.example.org/api" }, { name: "Relay Platform", url: "https://relay.example.org/" }],
        timings: { waits: [{ kind: "choice", from: now.toISOString() }] },
      }));
      return access;
    };
    const choose = (access, url, at = new Date(now.getTime() + 30_000)) => withPreviewAccess(ws, access, {}, (client) => submitChoice(client, { url }, { now: at }));
    const rejects = (promise, code) => assert.rejects(promise, (error) => error instanceof ChoiceError && error.code === code);

    const a = await preview();
    assert.deepEqual(await choose(a, "https://relay.example.org/api"), { accepted: true, step: 2, repeated: false });
    const run = await withWorkspace(ws, a.workspaceId, (client) => readPreviewRun(client));
    assert.deepEqual([run.state, run.selectedUrl, run.actions, run.choices], ["identifying", "https://relay.example.org/api", ["identify"], []]);
    assert.deepEqual(run.timings.waits, [{ kind: "choice", from: now.toISOString(), to: new Date(now.getTime() + 30_000).toISOString() }]);
    assert.deepEqual(await choose(a, "https://relay.example.org/api"), { accepted: true, step: 2, repeated: true });
    await rejects(choose(a, "https://relay.example.org/"), "conflict");

    const b = await preview();
    const results = await Promise.allSettled([choose(b, "https://relay.example.org/api"), choose(b, "https://relay.example.org/")]);
    assert.deepEqual(results.map((result) => result.status).sort(), ["fulfilled", "rejected"]);
    assert.equal(results.find((result) => result.status === "rejected").reason.code, "conflict");

    const c = await preview();
    await rejects(choose(c, "https://evil.example.org/"), "choice_not_allowed");
    await rejects(choose(c, "https://relay.example.net/"), "choice_not_allowed");
    await rejects(choose(c, "http://10.0.0.1/"), "invalid_url");
    // An unknown page of the same site goes through the normal identify.
    assert.equal((await choose(c, "https://relay.example.org/pricing")).accepted, true);

    const d = await preview();
    await owner.query("UPDATE ws.workspace SET expires_at = now() + interval '1 second' WHERE id = $1", [d.workspaceId]);
    await owner.query("UPDATE ws.access_link SET created_at = now() - interval '720 hours', last_used_at = now() - interval '720 hours' + interval '1 second', expires_at = now() + interval '1 second' WHERE workspace_id = $1", [d.workspaceId]);
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    await assert.rejects(choose(d, "https://relay.example.org/api"), (error) => error instanceof PreviewNotFound);
  });
});
