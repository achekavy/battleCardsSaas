import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes } from "node:crypto";
import test from "node:test";
import { admissionConfig, admitPreview, cleanAdmission } from "../src/ops/preview-admission.mjs";
import { startTestPostgres } from "./helpers/postgres.mjs";

const keyNew = randomBytes(32);
const keyOld = randomBytes(32);
const t0 = Date.parse("2026-12-24T10:00:00Z");
const hour = 3_600_000;

let tokenCounter = 0;
function confirmation(token = `token-${(tokenCounter += 1)}`, expiresAt = new Date(t0 + 1_000 * hour)) {
  return { ok: true, fingerprint: createHash("sha256").update(token).digest("hex"), expiresAt: expiresAt.toISOString() };
}

test("admission limits addresses, reserves confirmations once and stays atomic", async (t) => {
  const { pools } = await startTestPostgres(t, { maxConnections: 3 });
  const { migration: owner, ops_worker: ops } = pools;
  // A stand-in for the initial job of task 8, written in the admission transaction.
  await owner.query(`
    CREATE TABLE ops.admission_test_job (id serial PRIMARY KEY, label text NOT NULL);
    GRANT INSERT, SELECT ON ops.admission_test_job TO ops_worker;
    GRANT USAGE ON SEQUENCE ops.admission_test_job_id_seq TO ops_worker;
  `);
  const enqueue = (label) => async (client) => {
    const { rows: [row] } = await client.query("INSERT INTO ops.admission_test_job (label) VALUES ($1) RETURNING id", [label]);
    return row.id;
  };
  const jobs = async () => (await owner.query("SELECT label FROM ops.admission_test_job ORDER BY id")).rows.map((row) => row.label);
  const config = admissionConfig({ addressKeys: [keyNew], dailyAddressLimit: 2 });

  await t.test("configuration is required and strict", () => {
    assert.throws(() => admissionConfig({ addressKeys: [], dailyAddressLimit: 2 }), /address key/);
    assert.throws(() => admissionConfig({ addressKeys: [randomBytes(16)], dailyAddressLimit: 2 }), /at least 32 bytes/);
    assert.throws(() => admissionConfig({ addressKeys: [keyNew, keyOld, randomBytes(32)], dailyAddressLimit: 2 }), /at most one previous/);
    assert.throws(() => admissionConfig({ addressKeys: [keyNew], dailyAddressLimit: 0 }), /limit/);
    assert.throws(() => admissionConfig({ addressKeys: [keyNew] }), /limit/);
  });

  await t.test("unverified confirmations and missing job writers never reach the database", async () => {
    await assert.rejects(admitPreview(ops, config, { address: "198.51.100.1", confirmation: { ok: false, reason: "invalid" } }, enqueue("x")), /verified anti-bot/);
    await assert.rejects(admitPreview(ops, config, { address: "198.51.100.1", confirmation: { ...confirmation(), fingerprint: "abc" } }, enqueue("x")), /verified anti-bot/);
    await assert.rejects(admitPreview(ops, config, { address: "198.51.100.1", confirmation: confirmation() }), /job writer/);
    await assert.rejects(admitPreview(ops, null, { address: "198.51.100.1", confirmation: confirmation() }, enqueue("x")), /not configured/);
    const { rowCount } = await owner.query("SELECT 1 FROM ops.preview_admission");
    assert.equal(rowCount, 0);
  });

  await t.test("two processes on the last slot of one address: exactly one is admitted", async () => {
    const address = "203.0.113.7";
    const first = await admitPreview(ops, config, { address, confirmation: confirmation() }, enqueue("a1"), { now: t0 });
    assert.equal(first.status, "admitted");
    // The first writer holds its transaction open inside the job write while the second one starts,
    // so without the address lock both would count one earlier acceptance and both would pass.
    let entered;
    const inside = new Promise((resolve) => { entered = resolve; });
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const holder = admitPreview(ops, config, { address, confirmation: confirmation() }, async (client) => {
      entered();
      await gate;
      return enqueue("a2")(client);
    }, { now: t0 + 1 });
    await inside;
    const contender = admitPreview(ops, config, { address, confirmation: confirmation() }, enqueue("a3"), { now: t0 + 1 });
    await new Promise((resolve) => setTimeout(resolve, 150));
    release();
    const results = await Promise.all([holder, contender]);
    assert.equal(results[0].status, "admitted");
    assert.deepEqual(results.map((result) => result.status).sort(), ["admitted", "rate_limited"]);
    assert.equal((await jobs()).filter((label) => label.startsWith("a")).length, 2);
    // A refused request writes nothing and does not burn its token.
    const refused = confirmation("refused-token");
    assert.equal((await admitPreview(ops, config, { address, confirmation: refused }, enqueue("a4"), { now: t0 + 2 })).status, "rate_limited");
    assert.equal((await admitPreview(ops, config, { address: "203.0.113.8", confirmation: refused }, enqueue("b1"), { now: t0 + 2 })).status, "admitted");
  });

  await t.test("one confirmation used in two concurrent transactions is admitted once", async () => {
    const shared = confirmation("shared-token");
    const results = await Promise.all([
      admitPreview(ops, config, { address: "192.0.2.1", confirmation: shared }, enqueue("c1"), { now: t0 }),
      admitPreview(ops, config, { address: "192.0.2.2", confirmation: shared }, enqueue("c2"), { now: t0 }),
    ]);
    assert.deepEqual(results.map((result) => result.status).sort(), ["admitted", "replayed"]);
    assert.equal((await jobs()).filter((label) => label.startsWith("c")).length, 1);
    assert.equal((await admitPreview(ops, config, { address: "192.0.2.3", confirmation: shared }, enqueue("c3"), { now: t0 + hour })).status, "replayed");
  });

  await t.test("the 24-hour window is exact", async () => {
    const address = "198.51.100.20";
    const at = t0 + 100 * hour;
    for (let i = 0; i < 2; i += 1) {
      assert.equal((await admitPreview(ops, config, { address, confirmation: confirmation() }, enqueue("w"), { now: at })).status, "admitted");
    }
    assert.equal((await admitPreview(ops, config, { address, confirmation: confirmation() }, enqueue("w"), { now: at + 24 * hour - 1 })).status, "rate_limited");
    assert.equal((await admitPreview(ops, config, { address, confirmation: confirmation() }, enqueue("w"), { now: at + 24 * hour })).status, "admitted");
  });

  await t.test("after a key change both key versions count until old records expire", async () => {
    const address = "198.51.100.30";
    const at = t0 + 200 * hour;
    const oldConfig = admissionConfig({ addressKeys: [keyOld], dailyAddressLimit: 2 });
    for (let i = 0; i < 2; i += 1) {
      await admitPreview(ops, oldConfig, { address, confirmation: confirmation() }, enqueue("k"), { now: at });
    }
    const rotated = admissionConfig({ addressKeys: [keyNew, keyOld], dailyAddressLimit: 2 });
    assert.equal((await admitPreview(ops, rotated, { address, confirmation: confirmation() }, enqueue("k"), { now: at + hour })).status, "rate_limited");
    // Dropping the old key too early would reopen the address: that is why rotation keeps both.
    assert.equal((await admitPreview(ops, config, { address, confirmation: confirmation() }, enqueue("k"), { now: at + hour })).status, "admitted");
  });

  await t.test("a failed job write rolls back acceptance and confirmation", async () => {
    const token = confirmation("retry-token");
    const address = "198.51.100.40";
    const before = (await owner.query("SELECT count(*)::int AS n FROM ops.preview_admission")).rows[0].n;
    await assert.rejects(admitPreview(ops, config, { address, confirmation: token }, async (client) => {
      await enqueue("lost")(client);
      throw new Error("queue unavailable");
    }, { now: t0 + 300 * hour }), /queue unavailable/);
    assert.equal((await owner.query("SELECT count(*)::int AS n FROM ops.preview_admission")).rows[0].n, before);
    assert.ok(!(await jobs()).includes("lost"));
    assert.equal((await admitPreview(ops, config, { address, confirmation: token }, enqueue("kept"), { now: t0 + 300 * hour })).status, "admitted");
  });

  await t.test("an expired confirmation record does not block a later admission", async () => {
    const token = confirmation("expired-record", new Date(t0 + 400 * hour));
    assert.equal((await admitPreview(ops, config, { address: "198.51.100.50", confirmation: token }, enqueue("e1"), { now: t0 + 399 * hour })).status, "admitted");
    assert.equal((await admitPreview(ops, config, { address: "198.51.100.51", confirmation: token }, enqueue("e2"), { now: t0 + 399 * hour + 1 })).status, "replayed");
    const renewed = { ...token, expiresAt: new Date(t0 + 500 * hour).toISOString() };
    assert.equal((await admitPreview(ops, config, { address: "198.51.100.52", confirmation: renewed }, enqueue("e3"), { now: t0 + 400 * hour })).status, "admitted");
  });

  await t.test("no raw address, token or secret is stored", async () => {
    const { rows } = await owner.query(`
      SELECT row_to_json(x)::text AS row FROM ops.preview_admission x
      UNION ALL SELECT row_to_json(x)::text FROM ops.preview_confirmation x
    `);
    const dump = rows.map(({ row }) => row).join("\n");
    for (const raw of ["203.0.113.7", "198.51.100.20", "shared-token", keyNew.toString("hex"), keyOld.toString("hex")]) {
      assert.ok(!dump.includes(raw), raw);
    }
  });

  await t.test("cleanup removes only expired rows", async () => {
    const day = Date.parse("2027-01-10T12:00:00Z");
    await owner.query("TRUNCATE ops.preview_admission, ops.preview_confirmation, ops.preview_daily_start");
    await admitPreview(ops, config, { address: "198.51.100.60", confirmation: confirmation("old", new Date(day - hour)) }, enqueue("z"), { now: day - 25 * hour });
    await admitPreview(ops, config, { address: "198.51.100.61", confirmation: confirmation("new", new Date(day + hour)) }, enqueue("z"), { now: day - hour });
    await owner.query(`
      INSERT INTO ops.preview_daily_start (utc_day, host_hash, started_at) VALUES
        ('2027-01-09', $1, '2027-01-09T23:59:00Z'), ('2027-01-10', $1, '2027-01-10T00:00:00Z')
    `, [createHash("sha256").update("a.example").digest()]);
    assert.deepEqual(await cleanAdmission(ops, { now: day }), { admissions: 1, confirmations: 1, dailyStarts: 1 });
    assert.deepEqual(await cleanAdmission(ops, { now: day }), { admissions: 0, confirmations: 0, dailyStarts: 0 });
    const { rows: [left] } = await owner.query(`
      SELECT (SELECT count(*) FROM ops.preview_admission)::int AS admissions,
        (SELECT count(*) FROM ops.preview_confirmation)::int AS confirmations,
        (SELECT min(utc_day)::text FROM ops.preview_daily_start) AS day
    `);
    assert.deepEqual(left, { admissions: 1, confirmations: 1, day: "2027-01-10" });
  });

  await t.test("only ops_worker can use the admission tables", async () => {
    for (const table of ["preview_admission", "preview_confirmation", "preview_daily_start"]) {
      for (const role of ["kb_writer", "ws_worker", "impact_reader", "public"]) {
        const { rows: [granted] } = await owner.query(`
          SELECT bool_or(has_table_privilege($1, $2, p)) AS any
          FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE']) AS p
        `, [role, `ops.${table}`]);
        assert.equal(granted.any, false, `${role} on ${table}`);
      }
    }
  });
});

test("admission refuses expired confirmations, keeps its own lock and survives a rolling key change", async (t) => {
  const { pools } = await startTestPostgres(t, { maxConnections: 3 });
  const { migration: owner, ops_worker: ops } = pools;
  const noJob = async () => "job";
  const config = admissionConfig({ addressKeys: [keyNew], dailyAddressLimit: 2 });

  await t.test("a confirmation already expired by the database clock is never admitted, even twice", async () => {
    // Siteverify passed by the server clock, but the admission transaction starts after the token expired.
    const late = confirmation("late-token", new Date(t0));
    for (const [address, at] of [["198.51.100.70", t0], ["198.51.100.71", t0 + 1]]) {
      assert.equal((await admitPreview(ops, config, { address, confirmation: late }, noJob, { now: at })).status, "replayed");
    }
    const { rows: [left] } = await owner.query(`
      SELECT (SELECT count(*) FROM ops.preview_admission)::int AS admissions,
        (SELECT count(*) FROM ops.preview_confirmation)::int AS confirmations
    `);
    assert.deepEqual(left, { admissions: 0, confirmations: 0 });
  });

  await t.test("a held lock of the term dictionary does not delay admission", async () => {
    const address = "198.51.100.80";
    const key = createHmac("sha256", keyNew).update(address).digest().readInt32BE(0);
    const holder = await owner.connect();
    try {
      await holder.query("BEGIN");
      // src/db/terms.mjs locks (1945319404, hashtext(kind)); a kind hashing to `key` would look like this.
      await holder.query("SELECT pg_advisory_xact_lock(1945319404, $1)", [key]);
      const result = await Promise.race([
        admitPreview(ops, config, { address, confirmation: confirmation() }, noJob),
        new Promise((resolve) => { setTimeout(() => resolve({ status: "blocked" }), 1_000); }),
      ]);
      assert.equal(result.status, "admitted");
    } finally {
      await holder.query("ROLLBACK");
      holder.release();
    }
  });

  await t.test("processes on both sides of a key change share the lock of one address", async () => {
    // Rolling rotation: some processes still hash with the old key first, others already with the new one.
    const before = admissionConfig({ addressKeys: [keyOld, keyNew], dailyAddressLimit: 1 });
    const after = admissionConfig({ addressKeys: [keyNew, keyOld], dailyAddressLimit: 1 });
    const address = "198.51.100.90";
    let entered;
    const inside = new Promise((resolve) => { entered = resolve; });
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const holder = admitPreview(ops, before, { address, confirmation: confirmation() }, async () => {
      entered();
      await gate;
      return "job";
    }, { now: t0 + 600 * hour });
    await inside;
    const contender = admitPreview(ops, after, { address, confirmation: confirmation() }, noJob, { now: t0 + 600 * hour });
    await new Promise((resolve) => { setTimeout(resolve, 150); });
    release();
    const results = await Promise.all([holder, contender]);
    assert.deepEqual(results.map((result) => result.status), ["admitted", "rate_limited"]);
  });
});

test("addresses of one IPv6 /64 share one limit fingerprint", async () => {
  const { addressHashes } = await import("../src/ops/preview-admission.mjs");
  const config = admissionConfig({ addressKeys: [keyNew, keyOld], dailyAddressLimit: 2 });
  const same = (a, b) => addressHashes(config, a).every((hash, index) => hash.equals(addressHashes(config, b)[index]));
  assert.ok(same("2001:db8:1:2::1", "2001:db8:1:2:dead:beef:0:7"));
  assert.ok(!same("2001:db8:1:2::1", "2001:db8:1:3::1"));
  assert.ok(!same("198.51.100.1", "198.51.100.2"));
  assert.ok(same("198.51.100.1", "::ffff:198.51.100.1"));
});
