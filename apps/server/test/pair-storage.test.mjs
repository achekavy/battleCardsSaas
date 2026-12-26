import assert from "node:assert/strict";
import test from "node:test";
import { migrate } from "../src/db/migrate.mjs";
import { withWorkspace } from "../src/db/workspace.mjs";
import { startTestPostgres } from "./helpers/postgres.mjs";

const pairTables = [
  "sales_context", "competitor", "comparison",
  "material", "material_version", "calculation", "thesis_link", "release",
  "topic_gap", "research_request",
];
const denied = { code: "42501" };
const foreignKey = { code: "23503" };
const checkFailed = { code: "23514" };
const duplicate = { code: "23505" };

// The same local IDs in W_A and W_B: rows must stay apart.
async function seedWorkspace(client, id, { seller, competitor }) {
  await client.query("INSERT INTO ws.workspace (id, workspace_id, kind, name) VALUES ($1, $1, 'company', $1)", [id]);
  await client.query("INSERT INTO ws.sales_context (workspace_id, seller_product_id, lead_task) VALUES ($1, $2, $3)", [id, seller, `marker-${id}-task`]);
  await client.query(
    "INSERT INTO ws.competitor (workspace_id, id, key, kind, product_id, reason) VALUES ($1, 'c1', 'rival', 'product', $2, $3)",
    [id, competitor, `marker-${id}-reason`],
  );
  await client.query("INSERT INTO ws.comparison (workspace_id, competitor_id, context) VALUES ($1, 'c1', $2)", [id, { assumed: true, volume: `marker-${id}-volume` }]);
  await client.query("INSERT INTO ws.material (workspace_id, id, kind, key) VALUES ($1, 'brief', 'brief', 'brief')", [id]);
  await client.query("INSERT INTO ws.material (workspace_id, id, kind, key, competitor_id, competitor_key) VALUES ($1, 'doc', 'document', 'rival', 'c1', 'rival')", [id]);
  await client.query("INSERT INTO ws.material (workspace_id, id, kind, key, competitor_id, competitor_key) VALUES ($1, 'card', 'card', 'rival.price.volume', 'c1', 'rival')", [id]);
  await client.query(
    "INSERT INTO ws.material_version (workspace_id, id, material_id, n, content, basis, status) VALUES ($1, 'v1', 'card', 1, $2, $3, 'draft')",
    [id, { say: `marker-${id}-say` }, { stageKey: "job-1:card:1" }],
  );
  await client.query("UPDATE ws.material SET current_version_id = 'v1' WHERE workspace_id = $1 AND id = 'card'", [id]);
  await client.query(
    "INSERT INTO ws.calculation (workspace_id, id, material_version_id, key, formula, inputs, result) VALUES ($1, 'calc1', 'v1', 'annual', 'rate * 12', $2, $3)",
    [id, JSON.stringify([{ name: "rate", claimVersionId: "cv-1", value: 249 }]), { value: 2988, unit: "account", currency: "USD", period: "year" }],
  );
  await client.query(
    `INSERT INTO ws.thesis_link (workspace_id, id, material_version_id, material_id, material_key, locator, claim_version_ids, claim_ids, calculation_id)
     VALUES ($1, 't1', 'v1', 'card', 'rival.price.volume', 'say', '{cv-1}', '{claim-1}', 'calc1')`,
    [id],
  );
  await client.query(
    "INSERT INTO ws.release (workspace_id, n, operation_key, created_at, reason, content) VALUES ($1, 1, 'op-1', '2026-12-24T02:00:00Z', 'initial', $2)",
    [id, { workspaceId: id, n: 1 }],
  );
  await client.query(
    "INSERT INTO ws.topic_gap (workspace_id, id, competitor_id, topic, reason_code, reason, question_ids) VALUES ($1, 'g1', 'c1', 'integrations', 'missing_data', $2, '{q-1}')",
    [id, `marker-${id}-gap`],
  );
  await client.query("INSERT INTO ws.research_request (workspace_id, question_id, purpose) VALUES ($1, 'q-1', 'gap:g1')", [id]);
}

test("pair tables keep every workspace apart", async (t) => {
  const { pools } = await startTestPostgres(t, { applyMigrations: false, maxConnections: 1 });
  const { migration: owner, ws_worker: worker } = pools;

  await t.test("migrations apply once, after the profile migrations", async () => {
    const applied = await migrate(owner);
    for (const name of ["005-comparisons.sql", "006-materials.sql", "007-gaps.sql"]) assert.ok(applied.includes(name), name);
    assert.ok(applied.indexOf("004-intake.sql") < applied.indexOf("005-comparisons.sql"));
    assert.deepEqual(await migrate(owner), []);
  });

  await owner.query(`
    INSERT INTO kb.vendor (id, name, main_domain) VALUES ('vendor-a', 'Alpha', 'alpha.example'), ('vendor-b', 'Bravo', 'bravo.example');
    INSERT INTO kb.product (id, vendor_id, name) VALUES ('prod-a', 'vendor-a', 'Alpha'), ('prod-b', 'vendor-b', 'Bravo');
    INSERT INTO kb.question (id, product_id, section, text, question_key) VALUES ('q-1', 'prod-a', 4, 'On which plans can a company be created automatically in HubSpot?', 'qk-1');
  `);
  await withWorkspace(worker, "W_A", (client) => seedWorkspace(client, "W_A", { seller: "prod-a", competitor: "prod-b" }));
  await withWorkspace(worker, "W_B", (client) => seedWorkspace(client, "W_B", { seller: "prod-b", competitor: "prod-a" }));

  await t.test("system catalog: workspace column, forced RLS, policies and grants", async () => {
    const { rows } = await owner.query(`
      SELECT c.relname AS name, c.relrowsecurity AS rls, c.relforcerowsecurity AS forced,
        coalesce(a.attnotnull, false) AS not_null,
        pg_get_userbyid(c.relowner) NOT IN ('kb_writer', 'ws_worker', 'impact_reader', 'ops_worker') AS owner_is_not_worker,
        (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid = c.oid
           AND p.polroles = ARRAY[(SELECT oid FROM pg_roles WHERE rolname = 'ws_worker')]
           AND pg_get_expr(p.polqual, p.polrelid) LIKE '%current_workspace_id()%'
           AND pg_get_expr(p.polwithcheck, p.polrelid) LIKE '%current_workspace_id()%') AS policies,
        (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid = c.oid) AS all_policies
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      LEFT JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'workspace_id' AND NOT a.attisdropped
      WHERE n.nspname = 'ws' AND c.relname = ANY($1)
      ORDER BY c.relname
    `, [pairTables]);
    assert.equal(rows.length, pairTables.length);
    const impactTables = new Set(["competitor", "sales_context", "thesis_link", "topic_gap"]);
    for (const row of rows) assert.deepEqual(row, {
      name: row.name, rls: true, forced: true, not_null: true, owner_is_not_worker: true, policies: 1,
      all_policies: impactTables.has(row.name) ? 2 : 1,
    });

    for (const role of ["ws_worker", "kb_writer", "impact_reader", "ops_worker", "public"]) {
      const { rows: privileges } = await owner.query(`
        SELECT t AS name,
          has_table_privilege($1, 'ws.' || t, 'SELECT') AS can_select,
          has_table_privilege($1, 'ws.' || t, 'INSERT') AS can_insert,
          has_table_privilege($1, 'ws.' || t, 'UPDATE') AS can_update,
          has_table_privilege($1, 'ws.' || t, 'DELETE') AS can_delete,
          -- TRUNCATE skips row security; REFERENCES and TRIGGER are not needed by any role.
          has_table_privilege($1, 'ws.' || t, 'TRUNCATE')
            OR has_table_privilege($1, 'ws.' || t, 'REFERENCES')
            OR has_table_privilege($1, 'ws.' || t, 'TRIGGER') AS can_bypass
        FROM unnest($2::text[]) AS t
      `, [role, pairTables]);
      const allowed = role === "ws_worker";
      for (const row of privileges) {
        assert.deepEqual(row, { name: row.name, can_select: allowed, can_insert: allowed, can_update: allowed, can_delete: allowed, can_bypass: false }, `${role} on ${row.name}`);
      }
    }

    // kb stays free of workspace columns and references into ws.
    const { rows: kbLeaks } = await owner.query(`
      SELECT c.relname FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'kb' AND a.attname = 'workspace_id'
      UNION ALL
      SELECT conname FROM pg_constraint WHERE contype = 'f'
        AND conrelid IN (SELECT c.oid FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'kb')
        AND confrelid IN (SELECT c.oid FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'ws')
    `);
    assert.deepEqual(kbLeaks, []);
  });

  await t.test("other roles cannot read or write pair rows", async () => {
    for (const role of ["kb_writer", "impact_reader", "ops_worker"]) {
      for (const table of ["material_version", "thesis_link", "sales_context", "topic_gap"]) {
        await assert.rejects(pools[role].query(`SELECT * FROM ws.${table}`), denied, `${role} reads ${table}`);
      }
      await assert.rejects(pools[role].query("UPDATE ws.thesis_link SET current = true"), denied);
    }
  });

  await t.test("foreign rows are invisible and cannot be changed or inserted", async () => {
    await withWorkspace(worker, "W_B", async (client) => {
      for (const table of pairTables) {
        const { rows } = await client.query(`SELECT workspace_id FROM ws.${table}`);
        assert.ok(rows.length > 0, `${table} has W_B rows`);
        assert.ok(rows.every(({ workspace_id: id }) => id === "W_B"), `${table} shows only W_B`);
        const { rowCount } = await client.query(`SELECT 1 FROM ws.${table} WHERE workspace_id = 'W_A'`);
        assert.equal(rowCount, 0, table);
      }
      const updated = await client.query("UPDATE ws.material_version SET status = 'failed' WHERE workspace_id = 'W_A'");
      assert.equal(updated.rowCount, 0);
      const deleted = await client.query("DELETE FROM ws.thesis_link WHERE workspace_id = 'W_A'");
      assert.equal(deleted.rowCount, 0);
    });
    // Moving an own row into W_A is refused by WITH CHECK.
    await assert.rejects(withWorkspace(worker, "W_B", (client) => client.query("UPDATE ws.topic_gap SET workspace_id = 'W_A' WHERE id = 'g1'")), denied);
    for (const [table, sql] of [
      ["competitor", "INSERT INTO ws.competitor (workspace_id, id, key, kind) VALUES ('W_A', 'c9', 'spy', 'build')"],
      ["material_version", "INSERT INTO ws.material_version (workspace_id, id, material_id, n, content, basis, status) VALUES ('W_A', 'v9', 'card', 9, '{}', '{}', 'draft')"],
      ["research_request", "INSERT INTO ws.research_request (workspace_id, question_id, purpose) VALUES ('W_A', 'q-1', 'spy')"],
    ]) {
      await assert.rejects(withWorkspace(worker, "W_B", (client) => client.query(sql)), denied, table);
    }
    // W_A rows are unchanged.
    await withWorkspace(worker, "W_A", async (client) => {
      const { rows: [version] } = await client.query("SELECT status, content FROM ws.material_version WHERE id = 'v1'");
      assert.deepEqual(version, { status: "draft", content: { say: "marker-W_A-say" } });
      const { rowCount } = await client.query("SELECT 1 FROM ws.thesis_link");
      assert.equal(rowCount, 1);
    });
  });

  await t.test("parents cannot be substituted across workspaces, materials or versions", async () => {
    // Parents that exist only in W_B. W_A shares the other IDs, so only these
    // rows show whether a foreign key also compares workspace_id.
    await withWorkspace(worker, "W_B", async (client) => {
      await client.query("INSERT INTO ws.competitor (workspace_id, id, key, kind, product_id) VALUES ('W_B', 'cb', 'bravo-only', 'product', 'prod-b')");
      await client.query("INSERT INTO ws.material (workspace_id, id, kind, key, competitor_id, competitor_key) VALUES ('W_B', 'other', 'card', 'rival.support.dedicated', 'c1', 'rival')");
      await client.query("INSERT INTO ws.material_version (workspace_id, id, material_id, n, content, basis, status) VALUES ('W_B', 'vb', 'other', 1, '{}', '{}', 'draft')");
      await client.query("INSERT INTO ws.calculation (workspace_id, id, material_version_id, key, formula, inputs, result) VALUES ('W_B', 'calcb', 'v1', 'b-only', 'rate', '[{}]', '{}')");
    });
    const foreignParents = [
      ["version of a foreign material", "INSERT INTO ws.material_version (workspace_id, id, material_id, n, content, basis, status) VALUES ('W_A', 'v2', 'other', 1, '{}', '{}', 'draft')"],
      ["comparison of a foreign competitor", "INSERT INTO ws.comparison (workspace_id, competitor_id, context) VALUES ('W_A', 'cb', '{\"assumed\": false}')"],
      ["document of a foreign competitor", "INSERT INTO ws.material (workspace_id, id, kind, key, competitor_id, competitor_key) VALUES ('W_A', 'docb', 'document', 'bravo-only', 'cb', 'bravo-only')"],
      ["gap of a foreign competitor", "INSERT INTO ws.topic_gap (workspace_id, id, competitor_id, topic, reason_code, reason) VALUES ('W_A', 'gb', 'cb', 'price', 'missing_data', 'x')"],
      ["previous edition from a foreign version", "INSERT INTO ws.material_version (workspace_id, id, material_id, n, content, basis, status, prev_version_id) VALUES ('W_A', 'v2', 'card', 7, '{}', '{}', 'draft', 'vb')"],
      ["current version from a foreign version", "UPDATE ws.material SET current_version_id = 'vb' WHERE id = 'card'"],
      ["link to a foreign version", "INSERT INTO ws.thesis_link (workspace_id, id, material_version_id, material_id, material_key, locator, assumption) VALUES ('W_A', 'tb', 'vb', 'other', 'rival.support.dedicated', 'ask', 'x')"],
      ["link to a foreign calculation", "INSERT INTO ws.thesis_link (workspace_id, id, material_version_id, material_id, material_key, locator, calculation_id) VALUES ('W_A', 'tb', 'v1', 'card', 'rival.price.volume', 'ask', 'calcb')"],
      ["link moved to a foreign version", "UPDATE ws.thesis_link SET material_version_id = 'vb', material_id = 'other', material_key = 'rival.support.dedicated' WHERE id = 't1'"],
      ["calculation moved to a foreign calculation", "UPDATE ws.thesis_link SET calculation_id = 'calcb' WHERE id = 't1'"],
      ["gap moved to a foreign competitor", "UPDATE ws.topic_gap SET competitor_id = 'cb' WHERE id = 'g1'"],
      ["comparison moved to a foreign competitor", "UPDATE ws.comparison SET competitor_id = 'cb' WHERE competitor_id = 'c1'"],
    ];
    for (const [name, sql] of foreignParents) {
      await assert.rejects(withWorkspace(worker, "W_A", (client) => client.query(sql)), foreignKey, name);
    }
    const attempts = [
      ["previous edition of another material", `INSERT INTO ws.material (workspace_id, id, kind, key, competitor_id, competitor_key) VALUES ('W_A', 'card2', 'card', 'rival.price.free', 'c1', 'rival');
        INSERT INTO ws.material_version (workspace_id, id, material_id, n, content, basis, status, prev_version_id) VALUES ('W_A', 'v3', 'card2', 1, '{}', '{}', 'draft', 'v1')`, foreignKey],
      ["current version of another material", `INSERT INTO ws.material (workspace_id, id, kind, key, competitor_id, competitor_key) VALUES ('W_A', 'card3', 'card', 'rival.price.renewal', 'c1', 'rival');
        UPDATE ws.material SET current_version_id = 'v1' WHERE id = 'card3'`, foreignKey],
      ["calculation of another version", `INSERT INTO ws.material_version (workspace_id, id, material_id, n, content, basis, status) VALUES ('W_A', 'v4', 'card', 2, '{}', '{}', 'draft');
        INSERT INTO ws.thesis_link (workspace_id, id, material_version_id, material_id, material_key, locator, calculation_id) VALUES ('W_A', 't4', 'v4', 'card', 'rival.price.volume', 'ask', 'calc1')`, foreignKey],
      ["link with a wrong material key", "INSERT INTO ws.thesis_link (workspace_id, id, material_version_id, material_id, material_key, locator, assumption) VALUES ('W_A', 't5', 'v1', 'card', 'rival.price.free', 'ask', 'x')", foreignKey],
      ["link to a version of another material", "INSERT INTO ws.thesis_link (workspace_id, id, material_version_id, material_id, material_key, locator, assumption) VALUES ('W_A', 't6', 'v1', 'doc', 'rival', 's1', 'x')", foreignKey],
      ["card of another competitor key", "INSERT INTO ws.material (workspace_id, id, kind, key, competitor_id, competitor_key) VALUES ('W_A', 'card4', 'card', 'other.price.free', 'c1', 'rival')", checkFailed],
      ["competitor key that does not match its row", "INSERT INTO ws.material (workspace_id, id, kind, key, competitor_id, competitor_key) VALUES ('W_A', 'doc2', 'document', 'spy', 'c1', 'spy')", foreignKey],
      ["brief with a competitor", "INSERT INTO ws.material (workspace_id, id, kind, key, competitor_id, competitor_key) VALUES ('W_A', 'brief2', 'brief', 'brief', 'c1', 'rival')", checkFailed],
      ["link without any basis", "INSERT INTO ws.thesis_link (workspace_id, id, material_version_id, material_id, material_key, locator) VALUES ('W_A', 't7', 'v1', 'card', 'rival.price.volume', 'ask')", checkFailed],
      ["section 9 locator", "INSERT INTO ws.thesis_link (workspace_id, id, material_version_id, material_id, material_key, locator, assumption) VALUES ('W_A', 't8', 'v1', 'card', 'rival.price.volume', 's9', 'x')", checkFailed],
      // The locator kind follows the material, as locatorFitsMaterial in MaterialDraft.
      ["section locator on a card", "INSERT INTO ws.thesis_link (workspace_id, id, material_version_id, material_id, material_key, locator, assumption) VALUES ('W_A', 't8', 'v1', 'card', 'rival.price.volume', 's1', 'x')", checkFailed],
      ["card locator on a document", `INSERT INTO ws.material_version (workspace_id, id, material_id, n, content, basis, status) VALUES ('W_A', 'vd', 'doc', 1, '{}', '{}', 'draft');
        INSERT INTO ws.thesis_link (workspace_id, id, material_version_id, material_id, material_key, locator, assumption) VALUES ('W_A', 't8', 'vd', 'doc', 'rival', 'say', 'x')`, checkFailed],
      ["card locator on the brief", `INSERT INTO ws.material_version (workspace_id, id, material_id, n, content, basis, status) VALUES ('W_A', 'vbr', 'brief', 1, '{}', '{}', 'draft');
        INSERT INTO ws.thesis_link (workspace_id, id, material_version_id, material_id, material_key, locator, assumption) VALUES ('W_A', 't8', 'vbr', 'brief', 'brief', 'points[0]', 'x')`, checkFailed],
      ["fourth point", "INSERT INTO ws.thesis_link (workspace_id, id, material_version_id, material_id, material_key, locator, assumption) VALUES ('W_A', 't8', 'v1', 'card', 'rival.price.volume', 'points[3]', 'x')", checkFailed],
      ["eleventh lead line", "INSERT INTO ws.thesis_link (workspace_id, id, material_version_id, material_id, material_key, locator, assumption) VALUES ('W_A', 't8', 'v1', 'card', 'rival.price.volume', 'leadSays[10]', 'x')", checkFailed],
      ["empty claim version", "INSERT INTO ws.thesis_link (workspace_id, id, material_version_id, material_id, material_key, locator, claim_version_ids) VALUES ('W_A', 't9', 'v1', 'card', 'rival.price.volume', 'ask', '{\"\"}')", checkFailed],
      ["second product row for the same product", "INSERT INTO ws.competitor (workspace_id, id, key, kind, product_id) VALUES ('W_A', 'c2', 'rival-2', 'product', 'prod-b')", duplicate],
      ["product competitor without a product", "INSERT INTO ws.competitor (workspace_id, id, key, kind) VALUES ('W_A', 'c3', 'ghost', 'product')", checkFailed],
      ["duplicate open gap", "INSERT INTO ws.topic_gap (workspace_id, id, competitor_id, topic, reason_code, reason) VALUES ('W_A', 'g2', 'c1', 'integrations', 'missing_data', 'again')", duplicate],
      ["feature on a non-feature gap", "INSERT INTO ws.topic_gap (workspace_id, id, competitor_id, topic, feature, reason_code, reason) VALUES ('W_A', 'g3', 'c1', 'price', 'hubspot', 'missing_data', 'x')", checkFailed],
      ["second version for one stage key", "INSERT INTO ws.material_version (workspace_id, id, material_id, n, content, basis, status) VALUES ('W_A', 'v5', 'card', 3, '{}', '{\"stageKey\": \"job-1:card:1\"}', 'draft')", duplicate],
      ["second release with one operation key", "INSERT INTO ws.release (workspace_id, n, operation_key, created_at, reason, content) VALUES ('W_A', 2, 'op-1', '2026-12-24T03:00:00Z', 'retry', '{}')", duplicate],
      ["not ready pair without a reason", "UPDATE ws.comparison SET state = 'not_ready' WHERE competitor_id = 'c1'", checkFailed],
    ];
    for (const [name, sql, error] of attempts) {
      await assert.rejects(withWorkspace(worker, "W_A", (client) => client.query(sql)), error, name);
    }
    // A repeated research link has no effect; a resolved gap can be reopened.
    await withWorkspace(worker, "W_A", async (client) => {
      const repeat = await client.query("INSERT INTO ws.research_request (workspace_id, question_id, purpose) VALUES ('W_A', 'q-1', 'gap:g1') ON CONFLICT DO NOTHING");
      assert.equal(repeat.rowCount, 0);
      await client.query("UPDATE ws.topic_gap SET resolved_at = opened_at WHERE id = 'g1'");
      await client.query("INSERT INTO ws.topic_gap (workspace_id, id, competitor_id, topic, reason_code, reason) VALUES ('W_A', 'g2', 'c1', 'integrations', 'missing_data', 'again')");
    });
    // Positive control: each material accepts its own locator kind.
    await withWorkspace(worker, "W_A", async (client) => {
      await client.query("INSERT INTO ws.material_version (workspace_id, id, material_id, n, content, basis, status) VALUES ('W_A', 'vd', 'doc', 1, '{}', '{}', 'draft'), ('W_A', 'vbr', 'brief', 1, '{}', '{}', 'draft')");
      for (const [id, version, material, key, locator] of [
        ["ok1", "vd", "doc", "rival", "s3.row:hubspot.create@0-12"],
        ["ok2", "vbr", "brief", "brief", "s8"],
        ["ok3", "v1", "card", "rival.price.volume", "points[2]@4-9"],
        ["ok4", "v1", "card", "rival.price.volume", "leadSays[9]"],
        ["ok5", "v1", "card", "rival.price.volume", "title"],
      ]) {
        await client.query(
          "INSERT INTO ws.thesis_link (workspace_id, id, material_version_id, material_id, material_key, locator, assumption) VALUES ('W_A', $1, $2, $3, $4, $5, 'x')",
          [id, version, material, key, locator],
        );
      }
    });
  });

  await t.test("a one-connection pool never carries context to the next transaction", async () => {
    const seen = async (id) => withWorkspace(worker, id, async (client) => {
      const { rows } = await client.query("SELECT DISTINCT workspace_id FROM ws.material");
      return rows.map(({ workspace_id: value }) => value);
    });
    assert.deepEqual(await seen("W_A"), ["W_A"]);
    assert.deepEqual(await seen("W_B"), ["W_B"]);

    await assert.rejects(withWorkspace(worker, "W_A", async (client) => {
      await client.query("INSERT INTO ws.competitor (workspace_id, id, key, kind) VALUES ('W_A', 'c5', 'temp', 'build')");
      throw new Error("abort after a write");
    }), /abort after a write/);
    assert.deepEqual(await seen("W_B"), ["W_B"]);
    // Without a context nothing is visible, even right after a failed W_A transaction.
    const { rows } = await worker.query("SELECT count(*)::int AS n FROM ws.material");
    assert.equal(rows[0].n, 0);
    assert.equal((await worker.query("SELECT ws.current_workspace_id() AS id")).rows[0].id, null);
    // The aborted write was rolled back.
    const left = await withWorkspace(worker, "W_A", (client) => client.query("SELECT 1 FROM ws.competitor WHERE id = 'c5'"));
    assert.equal(left.rowCount, 0);
  });

  await t.test("deleting a workspace removes all of its pair rows only", async () => {
    await withWorkspace(worker, "W_B", (client) => client.query("DELETE FROM ws.workspace WHERE id = 'W_B'"));
    for (const table of pairTables) {
      const { rows } = await owner.query(`SELECT DISTINCT workspace_id FROM ws.${table}`);
      assert.deepEqual(rows.map(({ workspace_id: id }) => id), ["W_A"], table);
    }
  });
});
