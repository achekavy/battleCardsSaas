import assert from "node:assert/strict";
import test from "node:test";
import { migrate } from "../src/db/migrate.mjs";
import { startTestPostgres } from "./helpers/postgres.mjs";

const nightTables = ["night", "night_item", "watch_source", "watch_read", "watch_url"];
const privileges = ["SELECT", "INSERT", "UPDATE", "DELETE"];
const daysAgo = (days) => new Date(Date.now() - days * 24 * 60 * 60 * 1000);

function rejectsWith(code) {
  return (error) => {
    assert.equal(error.code, code, error.message);
    return true;
  };
}

let sequence = 0;
async function insertJob(client, { kind, workspaceId = null, status = "queued", finishedAt = null, createdAt = new Date() }) {
  sequence += 1;
  await client.query(
    `INSERT INTO ops.job (id, kind, payload, workspace_id, priority, status, run_after, deadline,
       idempotency_key, request_ids, work_key, reason, created_at, finished_at)
     VALUES ($1, $2, '{}', $3, 'background', $4, $5, $5, $1, ARRAY['r1'], $1, 'nightly', $5, $6)`,
    [`job-${sequence}`, kind, workspaceId, status, createdAt, finishedAt],
  );
  return `job-${sequence}`;
}

test("night storage migrates twice, keeps ws out of reach, and enforces the night rules", async (t) => {
  const { pools } = await startTestPostgres(t, { applyMigrations: false, maxConnections: 3 });
  const { migration: owner, ops_worker: ops, kb_writer: kb } = pools;

  const applied = await migrate(owner);
  assert.ok(applied.includes("024-night.sql"));
  assert.ok(applied.includes("025-calendar.sql"));
  assert.deepEqual(await migrate(owner), []);
  const { rows: ledger } = await owner.query("SELECT version FROM ops.schema_migration WHERE version IN (24, 25)");
  assert.equal(ledger.length, 2);

  await t.test("system catalog: no ws references, no workspace column, no ws grants for the new roles", async () => {
    const { rows: [{ count: fkToWs }] } = await owner.query(`
      SELECT count(*)::int AS count FROM pg_constraint c
      JOIN pg_class r ON r.oid = c.conrelid JOIN pg_namespace n ON n.oid = r.relnamespace
      JOIN pg_class target ON target.oid = c.confrelid
      WHERE c.contype = 'f' AND n.nspname = 'ops' AND r.relname = ANY($1) AND target.relnamespace = 'ws'::regnamespace`,
    [nightTables]);
    assert.equal(fkToWs, 0);

    const { rows: columns } = await owner.query(`
      SELECT table_name FROM information_schema.columns
      WHERE table_schema = 'ops' AND column_name = 'workspace_id'
        AND (table_name LIKE 'night%' OR table_name LIKE 'watch%')`);
    assert.deepEqual(columns, []);

    const { rows: wsTables } = await owner.query(
      "SELECT format('ws.%I', relname) AS name FROM pg_class WHERE relnamespace = 'ws'::regnamespace AND relkind = 'r'",
    );
    assert.ok(wsTables.length > 0);
    for (const role of ["kb_writer", "ops_worker"]) {
      for (const { name } of wsTables) {
        for (const privilege of privileges) {
          const { rows: [{ allowed }] } = await owner.query(
            "SELECT has_table_privilege($1, $2, $3) AS allowed", [role, name, privilege],
          );
          assert.equal(allowed, false, `${role} ${privilege} ${name}`);
        }
      }
    }
  });

  await t.test("real roles: ops_worker writes the night, kb_writer cannot", async () => {
    await ops.query("INSERT INTO ops.night (id, night_date, status, started_at, planned_count) VALUES ('n-ok', '2027-03-01', 'running', now(), 0)");
    await assert.rejects(
      kb.query("INSERT INTO ops.night (id, night_date, status, planned_count) VALUES ('n-kb', '2027-03-02', 'missed', 0)"),
      rejectsWith("42501"),
    );
    await assert.rejects(ops.query("SELECT 1 FROM ws.workspace"), rejectsWith("42501"));
  });

  await t.test("public night work has no workspace; rebuild_deadline always has one", async () => {
    for (const kind of ["night_watch", "night_triage", "night_calendar"]) {
      await insertJob(ops, { kind });
      await assert.rejects(insertJob(ops, { kind, workspaceId: "W_A" }), rejectsWith("23514"));
    }
    await assert.rejects(insertJob(ops, { kind: "rebuild_deadline" }), rejectsWith("23514"));
    await insertJob(ops, { kind: "rebuild_deadline", workspaceId: "W_A" });
    await insertJob(ops, { kind: "research" });
    await assert.rejects(insertJob(ops, { kind: "research", workspaceId: "W_A" }), rejectsWith("23514"));
    // Kinds from earlier migrations must still be accepted.
    await insertJob(ops, { kind: "pair_build", workspaceId: "W_A" });
  });

  await t.test("a night is unique by UTC date and its status matches the report", async () => {
    await assert.rejects(
      ops.query("INSERT INTO ops.night (id, night_date, status, started_at, planned_count) VALUES ('n-dup', '2027-03-01', 'running', now(), 0)"),
      rejectsWith("23505"),
    );
    await assert.rejects(
      ops.query("INSERT INTO ops.night (id, night_date, status, started_at, planned_count) VALUES ('n-fin', '2027-03-03', 'finished', now(), 0)"),
      rejectsWith("23514"),
    );
    await ops.query("INSERT INTO ops.night (id, night_date, status, planned_count) VALUES ('n-miss', '2027-03-04', 'missed', 0)");
    await assert.rejects(
      ops.query("INSERT INTO ops.night (id, night_date, status, started_at, planned_count) VALUES ('n-miss2', '2027-03-05', 'missed', now(), 0)"),
      rejectsWith("23514"),
    );
  });

  await t.test("a watch read keeps text and hash only for read or partial outcomes", async () => {
    await owner.query("INSERT INTO kb.source (id, url) VALUES ('S1', 'https://a.example/pricing')");
    await ops.query(
      "INSERT INTO ops.watch_read (id, source_id, night_id, url, read_at, outcome, text, hash) VALUES ('r1', 'S1', 'n-ok', 'https://a.example/pricing', now(), 'read', 'Plan 49', 'h1')",
    );
    await assert.rejects(
      ops.query("INSERT INTO ops.watch_read (id, source_id, url, read_at, outcome, text, hash) VALUES ('r2', 'S1', 'https://a.example/pricing', now(), 'unreachable', 'x', 'h2')"),
      rejectsWith("23514"),
    );
    await assert.rejects(
      ops.query("INSERT INTO ops.watch_read (id, source_id, url, read_at, outcome) VALUES ('r3', 'S1', 'https://a.example/pricing', now(), 'partial')"),
      rejectsWith("23514"),
    );
  });

  await t.test("cleanup removes only finished night jobs older than 90 days", async () => {
    await insertJob(ops, { kind: "night_watch", status: "done", finishedAt: daysAgo(100), createdAt: daysAgo(100) });
    await insertJob(ops, { kind: "night_watch", status: "done", finishedAt: daysAgo(10), createdAt: daysAgo(10) });
    await insertJob(ops, { kind: "research", status: "done", finishedAt: daysAgo(100), createdAt: daysAgo(100) });
    const { rows: [{ removed }] } = await ops.query("SELECT ops.clean_night_jobs() AS removed");
    assert.equal(removed, 1);
    const { rows: [{ count }] } = await owner.query(
      "SELECT count(*)::int AS count FROM ops.job WHERE kind = 'night_watch' AND status = 'done'",
    );
    assert.equal(count, 1);
  });

  await t.test("calendar: one became_effective per new version and one expired per previous version", async () => {
    await owner.query("INSERT INTO kb.vendor (id, name, main_domain) VALUES ('V1', 'Vendor', 'vendor.example')");
    await owner.query("INSERT INTO kb.product (id, vendor_id, name) VALUES ('P1', 'V1', 'Product')");
    await owner.query(`INSERT INTO kb.claim (id, product_id, section, predicate, subject, conditions, identity_key)
      VALUES ('C1', 'P1', 1, 'price', '{}', '{}', 'C1')`);
    await owner.query(`INSERT INTO kb.claim_version
      (id, claim_id, value, vendor_wording, kind, first_confirmed_at, last_confirmed_at, status, effective_from, effective_to)
      VALUES ('CV1', 'C1', '{}', 'old', 'rule', now(), now(), 'active', '2027-01-01', '2027-02-28'),
             ('CV2', 'C1', '{}', 'new', 'rule', now(), now(), 'scheduled', '2027-03-01', NULL)`);
    await owner.query(`INSERT INTO kb.fact_change (id, kind, product_id, claim_id, prev_version_id, new_version_id, detected_at, effective_from)
      VALUES ('F1', 'became_effective', 'P1', 'C1', 'CV1', 'CV2', now(), '2027-03-01')`);
    await assert.rejects(
      owner.query(`INSERT INTO kb.fact_change (id, kind, product_id, claim_id, prev_version_id, new_version_id, detected_at, effective_from)
        VALUES ('F2', 'became_effective', 'P1', 'C1', 'CV1', 'CV2', now(), '2027-03-01')`),
      rejectsWith("23505"),
    );
    await owner.query(`INSERT INTO kb.fact_change (id, kind, product_id, claim_id, prev_version_id, detected_at)
      VALUES ('F3', 'expired', 'P1', 'C1', 'CV1', now())`);
    await assert.rejects(
      owner.query(`INSERT INTO kb.fact_change (id, kind, product_id, claim_id, prev_version_id, detected_at)
        VALUES ('F4', 'expired', 'P1', 'C1', 'CV1', now())`),
      rejectsWith("23505"),
    );
    await owner.query(`INSERT INTO kb.fact_change (id, kind, product_id, claim_id, prev_version_id, new_version_id, detected_at)
      VALUES ('F5', 'changed', 'P1', 'C1', 'CV1', 'CV2', now())`);
  });
});
