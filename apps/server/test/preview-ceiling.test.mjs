import assert from "node:assert/strict";
import test from "node:test";
import { finishJob, claimJob } from "../src/ops/jobs.mjs";
import { nextNight, startPreviewResearch } from "../src/ops/preview-start.mjs";
import { lockHosts } from "../src/registry/lookup.mjs";
import { startTestPostgres } from "./helpers/postgres.mjs";

const day1 = "2026-12-24";
const at = (time, day = day1) => new Date(`${day}T${time}Z`);
const budget = (now) => ({ maxSearches: 1, maxFetches: 3, deadline: new Date(now.getTime() + 15_000).toISOString() });

test("the next night is the nearest 02:00 UTC strictly after now", () => {
  assert.equal(nextNight(at("01:59:59")).toISOString(), "2026-12-24T02:00:00.000Z");
  assert.equal(nextNight(at("02:00:00")).toISOString(), "2026-12-25T02:00:00.000Z");
  assert.equal(nextNight(at("23:30:00")).toISOString(), "2026-12-25T02:00:00.000Z");
  assert.equal(nextNight(at("23:30:00", "2026-12-31")).toISOString(), "2027-01-01T02:00:00.000Z");
});

test("under the host lock the registry is not read through a connection a waiting writer may hold", async (t) => {
  // One connection per pool: a registry writer holds the only `kb` connection while it waits for
  // the host lock. The start must not wait for a pooled connection while it holds that lock.
  const { pools } = await startTestPostgres(t, { maxConnections: 1 });
  const { migration: owner, kb_writer: kb, ops_worker: ops } = pools;
  const host = "busy.example.org";
  const pause = () => new Promise((resolve) => setTimeout(resolve, 200));
  const holder = await owner.connect();
  await holder.query("BEGIN");
  await lockHosts(holder, [host]);
  const now = at("10:00:00");
  const started = startPreviewResearch({ kb, ops }, {
    url: `https://${host}/`, taskId: "busy-1", budget: budget(now), priority: "interactive",
  }, { dailyCeiling: 1, now });
  await pause();
  const writer = (async () => {
    const client = await kb.connect();
    try {
      await client.query("BEGIN");
      await lockHosts(client, [host]);
      await client.query("COMMIT");
    } finally {
      client.release();
    }
  })();
  await pause();
  await holder.query("COMMIT");
  holder.release();
  const [result] = await Promise.all([started, writer]);
  assert.deepEqual(result, { state: "identifying", jobId: "busy-1", joined: false });
});

test("the daily ceiling admits one new host per slot and defers the rest to the night", async (t) => {
  const { pools } = await startTestPostgres(t, { maxConnections: 4 });
  const { migration: owner, kb_writer: kb, ops_worker: ops } = pools;
  const counts = async () => (await owner.query(`
    SELECT (SELECT count(*) FROM ops.job)::int AS jobs, (SELECT count(*) FROM ops.preview_daily_start)::int AS slots
  `)).rows[0];
  let sequence = 0;
  const start = (host, now, options = {}) => startPreviewResearch({ kb, ops }, {
    url: `https://${host}/`, taskId: options.taskId ?? `task-${(sequence += 1)}`, budget: budget(now), priority: "interactive",
  }, { dailyCeiling: options.ceiling ?? 2, now, night: options.night ?? false });

  // A product already in the registry.
  await owner.query(`
    INSERT INTO kb.vendor (id, name, main_domain) VALUES ('v-known', 'Known Inc', 'known.example.org');
    INSERT INTO kb.product (id, vendor_id, name) VALUES ('p-known', 'v-known', 'Known');
    INSERT INTO kb.source (id, url) VALUES ('s-known', 'https://known.example.org/');
    INSERT INTO kb.evidence (id, source_id, locator, quote, quote_hash, author_type, material_type, origin_key)
      VALUES ('e-known', 's-known', 'p1', 'Known helps sales teams.', 'h', 'vendor', 'about', 'known.example.org');
    INSERT INTO kb.product_domain (host, path_prefix, product_id, is_main, url, evidence_id, valid_from, is_main_product)
      VALUES ('known.example.org', '/', 'p-known', true, 'https://known.example.org/', 'e-known', '2026-01-01T00:00:00Z', true);
  `);

  await t.test("two different hosts on the last slot: exactly one starts now", async () => {
    assert.equal((await start("first.example.org", at("10:00:00"))).state, "identifying");
    // Hold slot writes so both requests count before either can insert: without the day lock
    // both would see one free slot; with it the second waits and then sees none.
    const blocker = await owner.connect();
    await blocker.query("BEGIN");
    await blocker.query("LOCK TABLE ops.preview_daily_start IN SHARE MODE");
    const pending = Promise.all([start("left.example.org", at("10:00:01")), start("right.example.org", at("10:00:01"))]);
    await new Promise((resolve) => setTimeout(resolve, 300));
    await blocker.query("COMMIT");
    blocker.release();
    const results = await pending;
    assert.deepEqual(results.map((result) => result.state).sort(), ["deferred", "identifying"]);
    const deferred = results.find((result) => result.state === "deferred");
    assert.equal(deferred.deferredUntil, "2026-12-25T02:00:00.000Z");
    assert.deepEqual(await counts(), { jobs: 2, slots: 2 });
  });

  await t.test("a known product is processed at once even when the ceiling is spent", async () => {
    assert.deepEqual(await start("known.example.org", at("11:00:00")), { state: "found", productId: "p-known" });
    assert.deepEqual(await counts(), { jobs: 2, slots: 2 });
  });

  await t.test("a product registered while the start waits for the host lock is found, not researched again", async () => {
    const before = await counts();
    // The registry writer holds the host lock while it records the identify result.
    const writer = await owner.connect();
    await writer.query("BEGIN");
    await lockHosts(writer, ["racing.example.org"]);
    await writer.query(`
      INSERT INTO kb.product (id, vendor_id, name) VALUES ('p-racing', 'v-known', 'Racing');
      INSERT INTO kb.product_domain (host, path_prefix, product_id, is_main, url, evidence_id, valid_from, is_main_product)
        VALUES ('racing.example.org', '/', 'p-racing', true, 'https://racing.example.org/', 'e-known', '2026-01-01T00:00:00Z', true);
    `);
    const pending = start("racing.example.org", at("11:30:00"), { ceiling: 100 });
    await new Promise((resolve) => setTimeout(resolve, 200));
    await writer.query("COMMIT");
    writer.release();
    assert.deepEqual(await pending, { state: "found", productId: "p-racing" });
    assert.deepEqual(await counts(), before);
  });

  await t.test("one host in two previews joins one identify and takes no second slot", async () => {
    const results = await Promise.all([
      start("shared.example.org", at("00:10:00", "2026-12-26"), { ceiling: 1 }),
      start("shared.example.org", at("00:10:00", "2026-12-26"), { ceiling: 1 }),
    ]);
    assert.deepEqual(results.map((result) => result.state), ["identifying", "identifying"]);
    assert.equal(results[0].jobId, results[1].jobId);
    assert.deepEqual(results.map((result) => result.joined).sort(), [false, true]);
    const { rows: [day] } = await owner.query("SELECT count(*)::int AS n FROM ops.preview_daily_start WHERE utc_day = '2026-12-26'");
    assert.equal(day.n, 1);
  });

  await t.test("another attempt for a host started today takes no new slot", async () => {
    // The first identify of shared.example.org ends without registering a product.
    const claim = await claimJob(ops, { now: at("00:10:05", "2026-12-26") });
    await finishJob(ops, claim, { status: "failed", error: "unreachable", now: at("00:10:06", "2026-12-26") });
    const again = await start("shared.example.org", at("09:00:00", "2026-12-26"), { ceiling: 1 });
    assert.equal(again.state, "identifying");
    assert.equal(again.joined, false);
    // A different new host is still over today's ceiling.
    assert.equal((await start("other.example.org", at("09:00:01", "2026-12-26"), { ceiling: 1 })).state, "deferred");
  });

  await t.test("a new UTC day opens new slots; requests on both sides of 02:00 wait for the right night", async () => {
    assert.equal((await start("late.example.org", at("23:59:59", "2026-12-27"), { ceiling: 0 })).deferredUntil, "2026-12-28T02:00:00.000Z");
    assert.equal((await start("late.example.org", at("01:59:59", "2026-12-28"), { ceiling: 0 })).deferredUntil, "2026-12-28T02:00:00.000Z");
    assert.equal((await start("late.example.org", at("02:00:01", "2026-12-28"), { ceiling: 0 })).deferredUntil, "2026-12-29T02:00:00.000Z");
    assert.equal((await start("fresh.example.org", at("00:00:00", "2026-12-28"), { ceiling: 1 })).state, "identifying");
  });

  await t.test("the night start ignores the ceiling, runs in the background and repeats safely", async () => {
    const night = at("02:00:00", "2026-12-29");
    const before = await counts();
    const first = await start("deferred.example.org", night, { ceiling: 0, night: true, taskId: "night-1" });
    const repeat = await start("deferred.example.org", night, { ceiling: 0, night: true, taskId: "night-1" });
    const secondPreview = await start("deferred.example.org", night, { ceiling: 0, night: true, taskId: "night-2" });
    assert.equal(first.state, "identifying");
    assert.equal(repeat.jobId, first.jobId);
    assert.equal(secondPreview.jobId, first.jobId);
    assert.equal(secondPreview.joined, true);
    const after = await counts();
    assert.deepEqual(after, { jobs: before.jobs + 1, slots: before.slots });
    const { rows: [job] } = await owner.query("SELECT priority, reason FROM ops.job WHERE id = 'night-1'");
    assert.deepEqual(job, { priority: "background", reason: "preview" });

    // A host that became known before the night is not researched again.
    assert.deepEqual(await start("known.example.org", night, { ceiling: 0, night: true }), { state: "found", productId: "p-known" });
  });

  await t.test("a repeated request after the UTC day changes neither defers its job nor takes a slot", async () => {
    const evening = at("23:59:59", "2026-12-30");
    const first = await start("repeat.example.org", evening, { ceiling: 100, taskId: "repeat-1" });
    assert.equal(first.state, "identifying");
    const before = await counts();
    // The same request is retried after midnight (for example, after a crash): the job already exists.
    const full = await start("repeat.example.org", at("00:00:05", "2026-12-31"), { ceiling: 0, taskId: "repeat-1" });
    assert.deepEqual(full, { state: "identifying", jobId: "repeat-1", joined: false });
    const free = await start("repeat.example.org", at("00:00:06", "2026-12-31"), { ceiling: 100, taskId: "repeat-1" });
    assert.deepEqual(free, { state: "identifying", jobId: "repeat-1", joined: false });
    assert.deepEqual(await counts(), before);
  });

  await t.test("the ceiling is required", async () => {
    await assert.rejects(startPreviewResearch({ kb, ops }, { url: "https://x.example.org/", taskId: "t", budget: budget(at("10:00:00")), priority: "interactive" }, {}), /daily ceiling/);
  });
});
