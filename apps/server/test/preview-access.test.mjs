import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { withTransaction } from "../src/db/pool.mjs";
import {
  createPreview,
  decodeAccessToken,
  newAccessSecret,
  PreviewNotFound,
  withPreviewAccess,
  workspaceIdForSecret,
} from "../src/preview/access.mjs";
import { readPreviewRun } from "../src/preview/store.mjs";
import { startTestPostgres } from "./helpers/postgres.mjs";

const receivedAt = "2026-12-24T10:00:00.000Z";
const day = 24 * 3_600_000;

async function notFound(promise) {
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof PreviewNotFound);
    assert.equal(error.message, "not_found");
    assert.equal(error.code, "not_found");
    return true;
  });
}

async function waitForBlockedLock(owner) {
  for (let i = 0; i < 250; i += 1) {
    const { rows: [{ blocked }] } = await owner.query("SELECT EXISTS (SELECT 1 FROM pg_locks WHERE NOT granted) AS blocked");
    if (blocked) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("The open never waited for a lock");
}

async function linkTimes(owner, workspaceId) {
  const { rows: [row] } = await owner.query(`
    SELECT l.created_at, l.last_used_at, l.expires_at, w.expires_at AS root_expires_at
    FROM ws.access_link AS l JOIN ws.workspace AS w ON w.id = l.workspace_id WHERE l.workspace_id = $1
  `, [workspaceId]);
  return row;
}

test("the workspace address and token decoding are deterministic and strict", () => {
  const secret = Buffer.alloc(32, 1);
  assert.equal(workspaceIdForSecret(secret), workspaceIdForSecret(Buffer.alloc(32, 1)));
  assert.notEqual(workspaceIdForSecret(secret), workspaceIdForSecret(Buffer.alloc(32, 2)));
  assert.match(workspaceIdForSecret(secret), /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);

  const token = secret.toString("base64url");
  assert.deepEqual(decodeAccessToken(token), secret);
  for (const bad of [`${token}=`, token.slice(1), `${token.slice(0, 42)}B`, token.replace(/^./, "+"), "", null, 42, `${token} `]) {
    assert.equal(decodeAccessToken(bad), null, String(bad));
  }

  const access = newAccessSecret();
  assert.equal(access.accessToken.length, 43);
  assert.equal(access.tokenHash.length, 32);
  assert.equal(access.workspaceId, workspaceIdForSecret(decodeAccessToken(access.accessToken)));
  assert.throws(() => newAccessSecret({ random: () => Buffer.alloc(16) }), /32 random bytes/);
});

test("a preview link opens only its own preview and fails identically otherwise", async (t) => {
  const { pools } = await startTestPostgres(t, { maxConnections: 2 });
  const { migration: owner, ws_worker: worker } = pools;
  const a = await createPreview(worker, { domain: "a.example", receivedAt });
  const b = await createPreview(worker, { domain: "b.example", receivedAt });

  await t.test("the database holds only the hash, never the token", async () => {
    const { rows } = await owner.query(`
      SELECT row_to_json(x)::text AS row FROM ws.workspace x
      UNION ALL SELECT row_to_json(x)::text FROM ws.access_link x
      UNION ALL SELECT row_to_json(x)::text FROM ws.preview_run x
    `);
    const dump = rows.map(({ row }) => row).join("\n");
    for (const access of [a, b]) {
      const secret = decodeAccessToken(access.accessToken);
      for (const form of [access.accessToken, secret.toString("hex"), secret.toString("base64")]) {
        assert.ok(!dump.includes(form), "raw secret stored");
      }
    }
  });

  await t.test("all combinations of two preview IDs and two tokens", async () => {
    let calls = 0;
    const read = (previewId, accessToken) => withPreviewAccess(worker, { previewId, accessToken }, {}, async (client, context) => {
      calls += 1;
      return { run: await readPreviewRun(client), context };
    });
    const own = await read(a.previewId, a.accessToken);
    assert.equal(own.run.domain, "a.example");
    assert.deepEqual(own.context, { workspaceId: a.workspaceId, previewId: a.previewId });
    assert.equal((await read(b.previewId, b.accessToken)).run.domain, "b.example");
    assert.equal(calls, 2);

    const random = randomBytes(32).toString("base64url");
    const failures = [
      [a.previewId, b.accessToken],
      [b.previewId, a.accessToken],
      [a.previewId, random],
      [randomUUID(), a.accessToken],
      [a.previewId, undefined],
      [a.previewId, ""],
      [a.previewId, `${a.accessToken}=`],
      [a.previewId, `${a.accessToken.slice(0, 42)}${a.accessToken.at(-1) === "A" ? "B" : "A"}`],
      [a.previewId.toUpperCase(), a.accessToken],
      [a.workspaceId, a.accessToken],
      ["", a.accessToken],
      [undefined, a.accessToken],
    ];
    for (const [previewId, accessToken] of failures) await notFound(read(previewId, accessToken));
    assert.equal(calls, 2, "callback ran for a refused link");
  });

  await t.test("polling never extends; opening extends link and root to now plus 30 days", async () => {
    const before = await linkTimes(owner, a.workspaceId);
    await withPreviewAccess(worker, a, {}, async () => {});
    assert.deepEqual(await linkTimes(owner, a.workspaceId), before);

    const openedAt = new Date(before.created_at.getTime() + 5 * day);
    await withPreviewAccess(worker, a, { open: true, now: openedAt }, async () => {});
    const after = await linkTimes(owner, a.workspaceId);
    assert.equal(after.last_used_at.getTime(), openedAt.getTime());
    assert.equal(after.expires_at.getTime(), openedAt.getTime() + 30 * day);
    assert.equal(after.root_expires_at.getTime(), after.expires_at.getTime());
    assert.equal(after.created_at.getTime(), before.created_at.getTime());

    // A failed open changes nothing.
    await notFound(withPreviewAccess(worker, { previewId: a.previewId, accessToken: b.accessToken }, { open: true }, async () => {}));
    assert.deepEqual(await linkTimes(owner, a.workspaceId), after);
  });

  await t.test("the expiry is strict: one millisecond before opens, exactly now does not", async () => {
    const { expires_at: expiresAt } = await linkTimes(owner, b.workspaceId);
    await withPreviewAccess(worker, b, { now: new Date(expiresAt.getTime() - 1) }, async () => {});
    await notFound(withPreviewAccess(worker, b, { now: expiresAt }, async () => {}));
    await notFound(withPreviewAccess(worker, b, { open: true, now: expiresAt }, async () => {}));
    assert.equal((await linkTimes(owner, b.workspaceId)).expires_at.getTime(), expiresAt.getTime());
  });

  await t.test("either expiry and revocation close the link", async () => {
    const c = await createPreview(worker, { domain: "c.example", receivedAt });
    await withPreviewAccess(worker, c, {}, async () => {});
    await owner.query("UPDATE ws.workspace SET expires_at = now() - interval '1 second' WHERE id = $1", [c.workspaceId]);
    await notFound(withPreviewAccess(worker, c, {}, async () => {}));

    const d = await createPreview(worker, { domain: "d.example", receivedAt });
    await owner.query(
      "UPDATE ws.access_link SET created_at = created_at - interval '31 days', last_used_at = last_used_at - interval '31 days', expires_at = expires_at - interval '31 days' WHERE workspace_id = $1",
      [d.workspaceId],
    );
    await notFound(withPreviewAccess(worker, d, { open: true }, async () => {}));

    const e = await createPreview(worker, { domain: "e.example", receivedAt });
    await owner.query("UPDATE ws.access_link SET revoked_at = now() WHERE workspace_id = $1", [e.workspaceId]);
    await notFound(withPreviewAccess(worker, e, { open: true }, async () => {}));
  });

  await t.test("a collision on creation retries with a new set and never attaches", async () => {
    const fixed = newAccessSecret();
    const fresh = newAccessSecret();
    await createPreview(worker, { domain: "f.example", receivedAt }, () => fixed);
    const sequence = [{ ...fixed, previewId: randomUUID() }, fresh];
    assert.equal(await createPreview(worker, { domain: "f2.example", receivedAt }, () => sequence.shift()), fresh);
    assert.equal(sequence.length, 0);
    // The colliding set did not change or join the first preview.
    await withPreviewAccess(worker, fixed, {}, async (client) => {
      assert.equal((await readPreviewRun(client)).domain, "f.example");
    });
    await withPreviewAccess(worker, fresh, {}, async (client) => {
      assert.equal((await readPreviewRun(client)).domain, "f2.example");
    });

    // Another preview's token hash under a new address also collides.
    const stolenHash = { ...newAccessSecret(), tokenHash: fixed.tokenHash };
    const replacement = newAccessSecret();
    const second = [stolenHash, replacement];
    const created = await createPreview(worker, { domain: "g.example", receivedAt }, () => second.shift());
    assert.equal(created, replacement);
    const { rowCount } = await owner.query("SELECT 1 FROM ws.workspace WHERE id = $1", [stolenHash.workspaceId]);
    assert.equal(rowCount, 0);

    await assert.rejects(createPreview(worker, { domain: "h.example", receivedAt }, () => ({ ...fixed, previewId: randomUUID() })), (error) => error.code === "23505");
    // Only a unique-key collision retries; any other failure stops at the first set.
    let generated = 0;
    await assert.rejects(createPreview(worker, { domain: "bad domain", receivedAt }, () => {
      generated += 1;
      return newAccessSecret();
    }), /Invalid domain/);
    assert.equal(generated, 1);
  });
});

test("one connection is reused safely after a refused link and a callback failure", async (t) => {
  const { pools } = await startTestPostgres(t, { maxConnections: 1 });
  const { ws_worker: worker } = pools;
  const a = await createPreview(worker, { domain: "a.example", receivedAt });
  const b = await createPreview(worker, { domain: "b.example", receivedAt });

  await notFound(withPreviewAccess(worker, { previewId: b.previewId, accessToken: a.accessToken }, {}, async () => {}));
  await assert.rejects(withPreviewAccess(worker, a, { open: true }, async () => {
    throw new Error("boom");
  }), /boom/);
  await withTransaction(worker, async (client) => {
    const { rows: [{ id }] } = await client.query("SELECT ws.current_workspace_id() AS id");
    assert.equal(id, null);
  });
  const run = await withPreviewAccess(worker, b, {}, (client) => readPreviewRun(client));
  assert.equal(run.domain, "b.example");
});

test("opening locks root before link and checks the expiry after the wait", async (t) => {
  const { pools } = await startTestPostgres(t, { maxConnections: 2 });
  const { migration: owner, ws_worker: worker } = pools;

  await t.test("an expiry committed while the open waits for the root is seen", async () => {
    const a = await createPreview(worker, { domain: "a.example", receivedAt });
    const holder = await owner.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT 1 FROM ws.workspace WHERE id = $1 FOR UPDATE", [a.workspaceId]);
      let ran = false;
      const opening = withPreviewAccess(worker, a, { open: true }, async () => {
        ran = true;
      });
      opening.catch(() => {});
      await waitForBlockedLock(owner);
      await holder.query(`
        UPDATE ws.access_link SET created_at = created_at - interval '31 days',
          last_used_at = last_used_at - interval '31 days', expires_at = expires_at - interval '31 days'
        WHERE workspace_id = $1
      `, [a.workspaceId]);
      await holder.query("UPDATE ws.workspace SET expires_at = expires_at - interval '31 days' WHERE id = $1", [a.workspaceId]);
      await holder.query("COMMIT");
      const expired = await linkTimes(owner, a.workspaceId);
      await notFound(opening);
      assert.equal(ran, false);
      assert.deepEqual(await linkTimes(owner, a.workspaceId), expired);
    } finally {
      await holder.query("ROLLBACK").catch(() => {});
      holder.release();
    }
  });

  await t.test("while the open waits for the link it holds the root and then sees a revocation", async () => {
    const b = await createPreview(worker, { domain: "b.example", receivedAt });
    const holder = await owner.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT 1 FROM ws.access_link WHERE workspace_id = $1 FOR UPDATE", [b.workspaceId]);
      const opening = withPreviewAccess(worker, b, { open: true }, async () => "opened");
      opening.catch(() => {});
      await waitForBlockedLock(owner);
      await assert.rejects(
        owner.query("SELECT 1 FROM ws.workspace WHERE id = $1 FOR UPDATE NOWAIT", [b.workspaceId]),
        (error) => error.code === "55P03",
      );
      await holder.query("UPDATE ws.access_link SET revoked_at = now() WHERE workspace_id = $1", [b.workspaceId]);
      await holder.query("COMMIT");
      const revoked = await linkTimes(owner, b.workspaceId);
      await notFound(opening);
      assert.deepEqual(await linkTimes(owner, b.workspaceId), revoked);
    } finally {
      await holder.query("ROLLBACK").catch(() => {});
      holder.release();
    }
  });
});
