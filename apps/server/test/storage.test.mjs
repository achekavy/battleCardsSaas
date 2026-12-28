import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { migrate } from "../src/db/migrate.mjs";
import { withTransaction } from "../src/db/pool.mjs";
import { ensureTerm, findTerm, seedCatalogTerms, TermConflictError } from "../src/db/terms.mjs";
import { startTestPostgres } from "./helpers/postgres.mjs";

const tables = [
  "batch_receipt", "check_attempt", "claim", "claim_version", "conflict",
  "customer_event", "event_evidence", "event_participant", "evidence", "evidence_attempt",
  "fact_change", "identity_decision", "mention", "mention_address", "observation", "plan", "product",
  "product_domain", "product_name", "question", "question_history", "source", "term", "vendor",
];
const denied = { code: "42501" };

const design = readFileSync(new URL("../../../docs/design/product-profile.md", import.meta.url), "utf8");
const dictionarySection = design.split("\n## Начальный словарь\n")[1];
const approvedDictionary = JSON.parse(dictionarySection.match(/```json\n([\s\S]*?)\n```/u)[1]);

async function insertExample(writers) {
  await writers.query(`
    INSERT INTO kb.vendor (id, name, main_domain) VALUES
      ('vendor', 'Example', 'example.org'), ('vendor2', 'Another vendor', 'example.org');
    INSERT INTO kb.product (id, vendor_id, name) VALUES
      ('product', 'vendor', 'Example Platform'), ('product2', 'vendor2', 'Example Platform');
    INSERT INTO kb.source (id, url, last_text, last_text_hash, last_read_at,
                           last_read_outcome, last_outcome, last_outcome_at)
    VALUES ('source', 'https://example.org/plans', 'Starter costs 49 USD.', 'first-page',
            '2026-03-01T12:00:00Z', 'read', 'read', '2026-03-01T12:00:00Z');
    INSERT INTO kb.evidence (id, source_id, quote, quote_hash, author_type, material_type, origin_key)
    VALUES ('evidence', 'source', 'Starter costs 49 USD.', 'starter-49', 'vendor', 'pricing', 'official-price');
    INSERT INTO kb.product_domain (host, path_prefix, product_id, url, evidence_id, valid_from)
    VALUES ('example.org', '/', 'product', 'https://example.org/', 'evidence', '2026-03-01T00:00:00Z'),
           ('example.org', '/', 'product2', 'https://example.org/', 'evidence', '2026-03-01T00:00:00Z');
    INSERT INTO kb.check_attempt
      (id, run_id, batch_id, key, source_id, scope, started_at, finished_at, read_at, outcome)
    VALUES
      ('attempt', 'run', 'batch', 'price', 'source', '{2}',
       '2026-03-01T11:59:00Z', '2026-03-01T12:00:00Z', '2026-03-01T12:00:00Z', 'read');
    INSERT INTO kb.evidence_attempt (evidence_id, check_attempt_id) VALUES ('evidence', 'attempt');
    INSERT INTO kb.claim (id, product_id, section, predicate, subject, conditions, identity_key)
    VALUES ('claim', 'product', 2, 'plan.price', '{}', '{"region":"us"}', 'claim-key');
    INSERT INTO kb.observation
      (id, claim_id, evidence_id, check_attempt_id, observed_at, value, vendor_wording, kind)
    VALUES ('observation', 'claim', 'evidence', 'attempt', '2026-03-01T12:00:00Z',
      '{"type":"money","amount":49,"currency":"USD","unit":"seat","period":"month"}',
      'Starter costs 49 USD.', 'rule');
    INSERT INTO kb.mention (id, name) VALUES ('mention', 'Other product');
    INSERT INTO kb.customer_event (id, customer, kind, confirmation, dedup_key)
    VALUES ('event', 'Example customer', 'chose', 'vendor_case', 'event-key');
  `);
}

test("public knowledge migrations and queries work against PostgreSQL", async (t) => {
  const { pools } = await startTestPostgres(t);
  const { migration: owner, kb_writer: writer, ws_worker: workspace, impact_reader: impact, ops_worker: ops } = pools;

  await t.test("all public tables are migrated once without cross-zone foreign keys", async () => {
    const { rows: migrations } = await owner.query("SELECT name FROM ops.schema_migration ORDER BY version");
    assert.deepEqual(migrations.map(({ name }) => name).slice(0, 4), [
      "001-access.sql", "002-ops.sql", "003-kb.sql", "004-intake.sql",
    ]);
    assert.deepEqual(await migrate(owner), []);

    const { rows: tableRows } = await owner.query(
      "SELECT tablename FROM pg_catalog.pg_tables WHERE schemaname = 'kb' ORDER BY tablename",
    );
    assert.deepEqual(tableRows.map(({ tablename }) => tablename), tables);
    const { rows: privateColumns } = await owner.query(`
      SELECT table_name
      FROM information_schema.columns
      WHERE table_schema = 'kb' AND column_name = 'workspace_id'
    `);
    assert.deepEqual(privateColumns, []);

    const { rows: foreignKeys } = await owner.query(`
      SELECT from_table.relname AS referring, to_table.relname AS referenced,
        to_schema.nspname AS target_schema
      FROM pg_catalog.pg_constraint AS c
      JOIN pg_catalog.pg_class AS from_table ON from_table.oid = c.conrelid
      JOIN pg_catalog.pg_namespace AS from_schema ON from_schema.oid = from_table.relnamespace
      JOIN pg_catalog.pg_class AS to_table ON to_table.oid = c.confrelid
      JOIN pg_catalog.pg_namespace AS to_schema ON to_schema.oid = to_table.relnamespace
      WHERE c.contype = 'f' AND from_schema.nspname = 'kb'
    `);
    assert.ok(foreignKeys.every(({ target_schema: schema }) => schema === "kb"));
    const edges = new Set(foreignKeys.map(({ referring, referenced }) => `${referring}:${referenced}`));
    for (const relationship of [
      "product:vendor", "product_domain:product", "product_name:evidence", "evidence:source",
      "check_attempt:source", "check_attempt:question", "claim:product", "claim_version:claim",
      "evidence_attempt:evidence", "evidence_attempt:check_attempt", "observation:claim",
      "observation:evidence", "observation:check_attempt", "observation:claim_version",
      "question:product", "question_history:question", "fact_change:claim_version",
      "event_participant:customer_event", "event_participant:product", "event_participant:mention",
      "event_evidence:customer_event", "event_evidence:evidence", "event_evidence:check_attempt",
    ]) {
      assert.ok(edges.has(relationship), relationship);
    }
  });

  await t.test("catalog load is repeatable and concurrent terms preserve a single ID", async () => {
    await seedCatalogTerms(writer);
    const { rows: seeded } = await writer.query("SELECT kind, key, label, synonyms, parent_id FROM kb.term");
    assert.equal(seeded.length, 69);
    const seededTerms = new Map(seeded.map((term) => [`${term.kind}:${term.key}`, term]));
    for (const [kind, entries] of Object.entries(approvedDictionary)) {
      for (const [key, [label, ...synonyms]] of Object.entries(entries)) {
        assert.deepEqual(seededTerms.get(`${kind}:${key}`), {
          kind, key, label, synonyms, parent_id: null,
        });
      }
    }
    const hubspot = await findTerm(writer, "system", "  ＨｕｂＳｐｏｔ  CRM ");
    assert.equal(hubspot.key, "hubspot");

    const proposals = ["Video conference", "  Ｖｉｄｅｏ  conference "];
    const [left, right] = await Promise.all(proposals.map((label) => withTransaction(
      writer,
      (tx) => ensureTerm(tx, "channel", label, { synonyms: ["Live video channel"] }),
    )));
    assert.equal(left.id, right.id);
    assert.equal(left.key, "video-conference");
    assert.equal((await findTerm(writer, "channel", "live video channel")).id, left.id);
    assert.equal(await findTerm(writer, "system", "live video channel"), undefined);

    await assert.rejects(
      withTransaction(writer, (tx) => ensureTerm(tx, "channel", "Video—conference")),
      TermConflictError,
    );
    await assert.rejects(
      withTransaction(writer, (tx) => ensureTerm(tx, "channel", "Webinar", { synonyms: [" Ｌｉｖｅ video channel "] })),
      TermConflictError,
    );
    assert.equal(await findTerm(writer, "channel", "Webinar"), undefined);
    await withTransaction(writer, (tx) => ensureTerm(tx, "system", "HubSpot", { synonyms: ["Sales CRM"] }));
    await seedCatalogTerms(writer);
    assert.equal((await findTerm(writer, "system", "Sales CRM")).id, hubspot.id);
    assert.equal((await findTerm(writer, "channel", "video conference")).id, left.id);
    const { rows: [count] } = await writer.query("SELECT count(*)::int AS n FROM kb.term");
    assert.equal(count.n, 70);
  });

  await t.test("blank term labels are refused even with a valid explicit key", async () => {
    await assert.rejects(
      withTransaction(writer, (tx) => ensureTerm(tx, "channel", " \u3000 ", { key: "blank-label" })),
      TermConflictError,
    );
    assert.equal(await findTerm(writer, "channel", "blank-label"), undefined);
  });

  await insertExample(writer);

  await t.test("the intake role can append observations and cannot rewrite or delete history", async () => {
    await assert.rejects(writer.query(`
      UPDATE kb.observation SET vendor_wording = 'Changed wording' WHERE id = 'observation'
    `), denied);
    await assert.rejects(writer.query("DELETE FROM kb.observation WHERE id = 'observation'"), denied);
    const { rows } = await writer.query(
      "SELECT vendor_wording FROM kb.observation WHERE id = 'observation'",
    );
    assert.deepEqual(rows, [{ vendor_wording: "Starter costs 49 USD." }]);
  });

  await t.test("duplicates and impossible event participants are rejected by SQL", async () => {
    await assert.rejects(writer.query(`
      INSERT INTO kb.source (id, url) VALUES ('copy', 'https://example.org/plans')
    `), { code: "23505" });
    await assert.rejects(writer.query(`
      INSERT INTO kb.product_domain (host, path_prefix, product_id, url, evidence_id, valid_from)
      VALUES ('example.org', '/', 'product', 'https://example.org/', 'evidence', '2026-04-01T00:00:00Z')
    `), { code: "23505" });
    await assert.rejects(writer.query(`
      INSERT INTO kb.claim (id, product_id, section, predicate, subject, conditions, identity_key)
      VALUES ('copy', 'product', 2, 'plan.price', '{}', '{"region":"us"}', 'claim-key')
    `), { code: "23505" });
    await writer.query(`
      INSERT INTO kb.question (id, product_id, section, text, question_key)
      VALUES ('question', 'product', 2, 'What is the price?', 'price-question')
    `);
    await assert.rejects(writer.query(`
      INSERT INTO kb.question (id, product_id, section, text, question_key)
      VALUES ('copy', 'product', 2, 'What is the price?', 'price-question')
    `), { code: "23505" });
    await assert.rejects(writer.query(`
      INSERT INTO kb.customer_event (id, customer, kind, confirmation, dedup_key)
      VALUES ('copy', 'Example customer', 'chose', 'vendor_case', 'event-key')
    `), { code: "23505" });
    await assert.rejects(writer.query(`
      INSERT INTO kb.observation
        (id, claim_id, evidence_id, check_attempt_id, observed_at, value, vendor_wording, kind)
      SELECT 'copy', claim_id, evidence_id, check_attempt_id, observed_at, value, vendor_wording, kind
      FROM kb.observation WHERE id = 'observation'
    `), { code: "23505" });
    await assert.rejects(writer.query(`
      INSERT INTO kb.evidence (id, source_id, quote, quote_hash, author_type, material_type, origin_key)
      VALUES ('copy', 'source', 'Starter costs 49 USD.', 'starter-49', 'vendor', 'pricing', 'official-price')
    `), { code: "23505" });
    await assert.rejects(writer.query(`
      INSERT INTO kb.check_attempt
        (id, run_id, batch_id, key, source_id, scope, started_at, finished_at, outcome)
      SELECT 'copy', run_id, batch_id, key, source_id, scope, started_at, finished_at, outcome
      FROM kb.check_attempt WHERE id = 'attempt'
    `), { code: "23505" });

    for (const targets of [[null, null], ["product", "mention"]]) {
      await assert.rejects(writer.query(`
        INSERT INTO kb.event_participant (id, event_id, product_id, mention_id, name, role)
        VALUES ('invalid', 'event', $1, $2, 'Example Platform', 'chosen')
      `, targets), { code: "23514" });
    }
    await writer.query(`
      INSERT INTO kb.event_participant (id, event_id, product_id, mention_id, name, role)
      VALUES ('one', 'event', 'product', NULL, 'Example Platform', 'chosen'),
             ('two', 'event', NULL, 'mention', 'Other product', 'considered')
    `);
    const { rows } = await writer.query("SELECT id FROM kb.event_participant ORDER BY id");
    assert.deepEqual(rows, [{ id: "one" }, { id: "two" }]);
  });

  await t.test("prior evidence and successful read state survive source replacement and an outage", async () => {
    await writer.query(`
      UPDATE kb.source
      SET last_text = 'Starter costs 59 USD.', last_text_hash = 'second-page',
          last_read_at = '2026-03-04T12:00:00Z', last_read_outcome = 'partial',
          last_outcome = 'partial', last_outcome_at = '2026-03-04T12:00:00Z'
      WHERE id = 'source';
      UPDATE kb.source
      SET last_outcome = 'unreachable', last_outcome_at = '2026-03-06T12:00:00Z'
      WHERE id = 'source'
    `);
    const { rows: [state] } = await writer.query(`
      SELECT s.last_text, s.last_text_hash, s.last_read_outcome, s.last_outcome,
        s.last_read_at, s.last_outcome_at, e.quote, a.read_at, a.product_id
      FROM kb.source s JOIN kb.evidence e ON e.source_id = s.id
      JOIN kb.evidence_attempt ea ON ea.evidence_id = e.id
      JOIN kb.check_attempt a ON a.id = ea.check_attempt_id
      WHERE e.id = 'evidence'
    `);
    assert.deepEqual(state, {
      last_text: "Starter costs 59 USD.", last_text_hash: "second-page",
      last_read_outcome: "partial", last_outcome: "unreachable",
      last_read_at: new Date("2026-03-04T12:00:00Z"), last_outcome_at: new Date("2026-03-06T12:00:00Z"),
      quote: "Starter costs 49 USD.", read_at: new Date("2026-03-01T12:00:00Z"), product_id: null,
    });
  });

  await t.test("public read and service roles cannot cross the configured data boundary", async () => {
    const { rows } = await workspace.query(`
      SELECT s.url, e.quote FROM kb.source s JOIN kb.evidence e ON e.source_id = s.id
    `);
    assert.deepEqual(rows, [{ url: "https://example.org/plans", quote: "Starter costs 49 USD." }]);
    // The pair dates each source by the last confirmed read of its observations and evidence.
    const { rows: confirmations } = await workspace.query(`
      SELECT o.id, a.read_at FROM kb.observation o
      JOIN kb.evidence_attempt ea ON ea.evidence_id = o.evidence_id
      JOIN kb.check_attempt a ON a.id = ea.check_attempt_id
    `);
    assert.deepEqual(confirmations, [{ id: "observation", read_at: new Date("2026-03-01T12:00:00Z") }]);
    for (const table of ["mention", "identity_decision", "question_history", "fact_change", "event_evidence"]) {
      await workspace.query(`SELECT * FROM kb.${table}`);
    }
    await assert.rejects(workspace.query("SELECT last_text FROM kb.source"), denied);
    await assert.rejects(workspace.query("SELECT * FROM kb.batch_receipt"), denied);
    await assert.rejects(workspace.query("UPDATE kb.product SET name = 'Other'"), denied);
    await assert.rejects(workspace.query(`
      INSERT INTO kb.question (id, product_id, section, text, question_key)
      VALUES ('private', 'product', 2, 'Private question', 'private-question')
    `), denied);
    await assert.rejects(writer.query("SELECT * FROM ws.workspace"), denied);
    await assert.rejects(writer.query("SELECT * FROM ops.job"), denied);
    await assert.rejects(impact.query("SELECT id FROM kb.product"), denied);
    await assert.rejects(ops.query("SELECT id FROM kb.product"), denied);
  });
});
