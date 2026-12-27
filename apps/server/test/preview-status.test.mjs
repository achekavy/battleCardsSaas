import assert from "node:assert/strict";
import test from "node:test";
import { validatePreviewStatus } from "../src/contracts/preview.mjs";
import { withWorkspace } from "../src/db/workspace.mjs";
import { runComparisons } from "../src/pair/run.mjs";
import { createPreview } from "../src/preview/access.mjs";
import { preparePreviewFirst } from "../src/preview/first.mjs";
import { readPreviewStatus } from "../src/preview/status.mjs";
import { acceptPairBatch, buildBatch, loadPairFixtures } from "./helpers/pair.mjs";
import { datedNow, modelDouble, pairInput, smallPairWorld } from "./helpers/pair-run.mjs";
import { startTestPostgres } from "./helpers/postgres.mjs";

const domain = "https://submitted.example.com/";
const [bravo, charlie, delta] = ["bravo", "charlie", "delta"].map((key) => ({ key, kind: "product" }));

test("preview-status under the working role", async (t) => {
  const { pools } = await startTestPostgres(t);
  const { deps, productIds, create } = await smallPairWorld(pools);
  async function preview(receivedAt = new Date(+datedNow() - 8_000)) {
    const access = await createPreview(deps.ws, { domain, receivedAt });
    const query = (sql, values) => withWorkspace(deps.ws, access.workspaceId, (client) => client.query(sql, values));
    const status = async (at = datedNow()) => validatePreviewStatus(await readPreviewStatus(deps.ws, access, { now: at }));
    const identify = (state = "searching") => query(
      "UPDATE ws.preview_run SET state = $1, product_id = $2", [state, productIds.alpha],
    );
    const select = async ({ key }, rank, selection = "main") => {
      const productId = productIds[key];
      await query(`
        INSERT INTO ws.competitor (workspace_id,id,key,kind,product_id,rank,selection,reason)
        VALUES (ws.current_workspace_id(),$1,$2,'product',$3,$4,$5,$6)
      `, [`PRIVATE-COMPETITOR-${key}`, key, productId, rank, selection, selection === "main"
        ? "Buyers switched from Snitcher to this product." : "Consider when the lead needs EU coverage."]);
      return { key, productId };
    };
    const publish = async (pairs, call = modelDouble([]), now = datedNow) => {
      const first = await preparePreviewFirst(deps, access.workspaceId, { operationKey: "PRIVATE-OPERATION", call, now });
      for (const pair of pairs) await first.publishPair(pair);
    };
    return { access, query, identify, select, publish, status };
  }

  await t.test("identifying, deferred, needs_choice and failed have safe empty responses", async () => {
    const own = await preview();
    const identifying = await own.status();
    assert.deepEqual(identifying, {
      previewId: own.access.previewId, state: "identifying", competitors: [], reserve: [], reasons: [], timings: {},
    });
    await own.query(`
      UPDATE ws.preview_run SET state = 'deferred', deferred_until = '2026-12-24T02:00:00Z',
        reasons = ARRAY['deferred_until_night', 'PRIVATE-LOG']
    `);
    const deferred = await own.status();
    assert.equal(deferred.state, "deferred");
    assert.match(deferred.reasons.join(" "), /2026-12-24T02:00:00Z/);
    assert.doesNotMatch(JSON.stringify(deferred), /PRIVATE-LOG|submitted/);
    const choice = [{ name: "Public product", url: "https://one.example.com/app" }];
    await own.query("UPDATE ws.preview_run SET state = 'needs_choice', choices = $1::jsonb", [JSON.stringify(choice)]);
    assert.deepEqual(await own.status(), { ...identifying, state: "needs_choice", choice });
    await own.query("UPDATE ws.preview_run SET state = 'failed', reasons = ARRAY['site_unreachable', 'PRIVATE-LOG']");
    const failed = await own.status();
    assert.equal(failed.state, "failed");
    assert.match(failed.reasons.join(" "), /reach/i);
    assert.doesNotMatch(JSON.stringify(failed), /PRIVATE-LOG|submitted/);
    await own.query("UPDATE ws.preview_run SET reasons = ARRAY['site_blocked', 'PRIVATE-LOG']");
    assert.deepEqual((await own.status()).reasons, ["The product website blocked access."]);
  });

  await t.test("searching, building and exhausted search without a card", async () => {
    const own = await preview();
    await own.identify();
    const searching = await own.status();
    assert.equal(searching.state, "searching");
    assert.equal(searching.product.name, "Snitcher");
    assert.match(searching.product.url, /^https:\/\/snitcher\.example\.com\//);
    assert.deepEqual(searching.competitors, []);
    await own.select(bravo, 1);
    await own.query("UPDATE ws.preview_run SET state = 'building'");
    const building = await own.status();
    assert.equal(building.state, "building");
    assert.equal(building.competitors[0].state, "researching");
    assert.deepEqual(building.competitors[0].cards, []);
    await own.query("UPDATE ws.preview_run SET state = 'partial', stage = 'selection_complete', reasons = ARRAY['no_candidates']");
    const failed = await own.status();
    assert.equal(failed.state, "failed");
    assert.equal(failed.competitors[0].state, "not_ready");
    assert.ok(failed.competitors[0].reason);
    assert.match(failed.reasons.join(" "), /no verified comparison/i);
  });

  await t.test("a current first card beats a failed run marker and keeps an incomplete pair and reserve", async () => {
    const own = await preview();
    await own.identify("building");
    const main = await own.select(bravo, 2);
    await own.select(charlie, 1);
    await own.select(delta, null, "reserve");
    await own.publish([main]);
    await pools.kb_writer.query(`
      INSERT INTO kb.mention (id, name, domain) VALUES ('PRIVATE-MENTION', 'Catalog hypothesis', 'unverified.example.com')
    `);
    await own.query(`
      UPDATE ws.preview_run SET state = 'failed', awaiting_job_ids = ARRAY['PRIVATE-JOB'], reasons = ARRAY['PRIVATE-LOG'],
        outcome = '{"selectionHypotheses":[{"mentionId":"PRIVATE-MENTION","productId":null,"url":"https://unverified.example.com/","when":"PRIVATE-NOTE"}]}'
    `);
    await own.query("UPDATE ws.comparison SET state = 'partial', reason = 'PRIVATE-PAIR-REASON'");
    const partial = await own.status();
    assert.equal(partial.state, "partial");
    assert.deepEqual(partial.competitors.map(({ key }) => key), ["charlie", "bravo"]);
    const [missing, available] = partial.competitors;
    assert.equal(missing.state, "not_ready");
    assert.deepEqual(missing.cards, []);
    assert.equal(available.state, "ready");
    assert.ok(available.reason);
    assert.match(available.why, /from Snitcher to/);
    assert.equal(available.cards.length, 1);
    assert.equal(available.cards[0].sources.length, 2);
    assert.ok(available.cards[0].sources.every(({ kind }) => kind === "public"));
    assert.deepEqual(partial.timings, { firstCardMs: 8000 });
    assert.equal(partial.reserve.length, 2);
    assert.match(partial.reserve[0].when, /EU coverage/);
    assert.deepEqual(Object.keys(partial.reserve[1]).sort(), ["name", "when"]);
    assert.match(partial.reserve[1].when, /hypothesis/i);
    const { rows } = await own.query("SELECT id FROM ws.material_version");
    for (const secret of [...rows.map(({ id }) => id), own.access.workspaceId, own.access.accessToken]) {
      assert.ok(!JSON.stringify(partial).includes(secret));
    }
    assert.doesNotMatch(JSON.stringify(partial), /PRIVATE-|unverified|documentVersion|\[\[e:/);
  });

  await t.test("three current pairs need a completed checklist and finished continuation for done", async () => {
    const own = await preview();
    await own.identify("searching");
    await own.publish([await own.select(bravo, 1), await own.select(charlie, 2), await own.select(delta, 3)]);
    const first = await own.status();
    assert.equal(first.state, "partial");
    assert.equal(first.timings.threeCompetitorsMs, 8000);
    // A finished comparison can legitimately have one card and checked gaps for the other topics.
    await own.query(`
      UPDATE ws.release SET content = jsonb_set(content, '{competitors}', (
        SELECT jsonb_agg(jsonb_set(pair, '{state}', '"ready"'))
        FROM jsonb_array_elements(content->'competitors') AS pair
      )) WHERE n = (SELECT max(n) FROM ws.release)
    `);
    await own.query("UPDATE ws.comparison SET state = 'ready'");
    await own.query(`
      UPDATE ws.preview_run SET outcome = '{"completedAt":"2026-12-23T20:00:00Z","followUp":{"finishedAt":"2026-12-23T20:00:00Z","reason":"done"}}'
    `);
    const done = await own.status();
    assert.equal(done.state, "done");
    assert.deepEqual(done.timings, { firstCardMs: 8000, threeCompetitorsMs: 8000, completeMs: 8000 });
    await own.query("UPDATE ws.competitor SET status = 'removed' WHERE key = 'bravo'");
    const withdrawn = await own.status();
    assert.equal(withdrawn.state, "partial");
    assert.ok(!withdrawn.competitors.some(({ key }) => key === "bravo"));
    assert.equal(withdrawn.timings.threeCompetitorsMs, 8000);
  });

  await t.test("confirmed dates come from each current source and a revoked version yields no card", async () => {
    const own = await preview();
    await own.identify("building");
    await own.publish([await own.select(bravo, 1)]);
    const first = await own.status();
    const sources = first.competitors[0].cards[0].sources;
    const { profiles } = loadPairFixtures();
    assert.equal(sources[0].url, profiles.pages["b.about"].url);
    assert.deepEqual(sources.map(({ checkedAt }) => checkedAt), ["b.about", "a.about"]
      .map((key) => profiles.pages[key].readAt.slice(0, 10)));
    profiles.pages["b.about"].readAt = "2026-12-24T01:00:00Z";
    const claims = profiles.products.bravo.claims.filter((key) => profiles.claims[key].predicate === "product.job");
    const batch = buildBatch(profiles, {
      product: "bravo", pages: ["b.about"], evidence: ["b.job"], claims, events: [], gaps: [],
    }, { batchId: "preview-status-confirmation" });
    const rereadResult = await acceptPairBatch(deps.kb, { ...batch, productId: productIds.bravo, runId: "status-reread" });
    assert.deepEqual(rereadResult.result.rejected, []);
    const reread = await own.status(new Date("2026-12-24T02:00:00Z"));
    assert.deepEqual(reread.competitors[0].cards[0].sources.map(({ checkedAt }) => checkedAt), ["2026-12-24", sources[1].checkedAt]);
    await own.query("UPDATE ws.thesis_link SET current = false WHERE material_key LIKE 'bravo.%'");
    const unlinked = await own.status();
    assert.deepEqual(unlinked.competitors[0].cards, []);
    assert.doesNotMatch(JSON.stringify(unlinked), /checkedAt/);
    await own.query("UPDATE ws.thesis_link SET current = true WHERE material_key LIKE 'bravo.%'");
    await own.query(`
      UPDATE ws.material_version SET status = 'withdrawn' WHERE material_id IN (
        SELECT id FROM ws.material WHERE kind = 'card'
      )
    `);
    await own.query("UPDATE ws.preview_run SET state = 'done'");
    const withdrawn = await own.status();
    assert.equal(withdrawn.state, "failed");
    assert.deepEqual(withdrawn.competitors[0].cards, []);
    assert.doesNotMatch(JSON.stringify(withdrawn), /checkedAt/);
  });

  await t.test("a released answer supported only on the seller side cannot qualify for preview", async () => {
    const own = await preview();
    await own.identify("building");
    const model = modelDouble([]);
    await own.publish([await own.select(bravo, 1)], async (input) => {
      const answer = await model(input);
      if (input.stage === "pair" && answer.cards.length) {
        answer.cards[0].points[1].parts = [{ text: "How would you use the result?", supportKeys: [], calculationKey: "", assumption: "" }];
      }
      return answer;
    });
    const { rows: [release] } = await own.query("SELECT content FROM ws.release");
    assert.equal(release.content.competitors[0].cards.length, 1);
    const status = await own.status();
    assert.deepEqual(status.competitors[0].cards, []);
    assert.deepEqual(status.timings, {});
  });

  await t.test("foreign and revoked links never read or disclose another preview", async () => {
    const own = await preview();
    const other = await preview();
    await other.identify("building");
    await other.publish([await other.select(bravo, 1)]);
    assert.deepEqual((await own.status()).competitors, []);
    await assert.rejects(readPreviewStatus(deps.ws, {
      previewId: other.access.previewId, accessToken: own.access.accessToken,
    }), { code: "not_found" });
    await other.query("UPDATE ws.access_link SET revoked_at = clock_timestamp()");
    await assert.rejects(other.status(), { code: "not_found" });
  });

  await t.test("the 120-second milestone excludes a card inherited after its fact expired", async () => {
    const own = await preview(new Date("2026-12-23T23:58:50Z"));
    await own.identify("building");
    const pairs = [await own.select(bravo, 1), await own.select(charlie, 2), await own.select(delta, 3)];
    const publishAt = () => new Date("2026-12-24T00:00:10Z");
    const { rows: versions } = await pools.kb_writer.query(`
      UPDATE kb.claim_version SET effective_to = '2026-12-23'
      WHERE claim_id IN (SELECT id FROM kb.claim WHERE product_id = $1 AND predicate = 'product.job')
      RETURNING id
    `, [productIds.bravo]);
    assert.ok(versions.length > 0);
    try {
      await own.publish(pairs.slice(0, 1), undefined, () => new Date("2026-12-23T23:59:50Z"));
      await own.publish(pairs.slice(1), undefined, publishAt);
      const { rows: [release] } = await own.query("SELECT content FROM ws.release ORDER BY n DESC LIMIT 1");
      assert.equal(release.content.competitors.filter(({ cards }) => cards.length > 0).length, 3);
      const status = await own.status(publishAt());
      assert.equal(status.competitors.filter(({ cards }) => cards.length > 0).length, 2);
      assert.deepEqual(status.timings, { firstCardMs: 60_000 });
    } finally {
      await pools.kb_writer.query("UPDATE kb.claim_version SET effective_to = NULL WHERE id = ANY($1)", [versions.map(({ id }) => id)]);
    }
  });

  await t.test("a published reserve card does not complete the visible trio", async () => {
    const own = await preview();
    await own.identify("building");
    // A challenger can be built before the next selection promotes it.
    await own.publish([await own.select(bravo, 1), await own.select(charlie, 2), await own.select(delta, 3, "reserve")]);
    const status = await own.status();
    assert.equal(status.competitors.filter(({ cards }) => cards.length > 0).length, 2);
    assert.equal(status.reserve.length, 1);
    assert.deepEqual(status.timings, { firstCardMs: 8000 });
  });

  await t.test("authorization and projection share a snapshot across a concurrent commit", async () => {
    const own = await preview();
    await own.identify("building");
    await own.publish([await own.select(bravo, 1)]);
    const expected = await own.status();
    assert.equal(expected.competitors[0].cards.length, 1);
    const pool = {
      async connect() {
        const client = await deps.ws.connect();
        return {
          async query(sql, params) {
            const result = await client.query(sql, params);
            if (sql.includes("clock.at AS checked_at")) {
              assert.equal(result.rowCount, 1);
              await own.query(`
                UPDATE ws.access_link SET revoked_at = clock_timestamp();
                UPDATE ws.competitor SET status = 'removed';
              `);
            }
            return result;
          },
          release: (discard) => client.release(discard),
        };
      },
    };
    assert.deepEqual(await readPreviewStatus(pool, own.access, { now: datedNow() }), expected);
    await assert.rejects(own.status(), { code: "not_found" });
  });

  await t.test("role, expiry and workspace type gate the result and polling preserves the term", async () => {
    const own = await preview();
    for (const pool of [pools.kb_writer, pools.ops_worker, pools.impact_reader, pools.migration]) {
      await assert.rejects(readPreviewStatus(pool, own.access), /require the ws_worker login role/);
    }
    const linkTimes = async () => (await own.query(`
      SELECT w.expires_at AS root_expires_at, l.expires_at, l.last_used_at
      FROM ws.workspace w JOIN ws.access_link l ON l.workspace_id = w.id
    `)).rows[0];
    const before = await linkTimes();
    await own.status(new Date(+before.expires_at - 1));
    await assert.rejects(own.status(before.expires_at), { code: "not_found" });
    assert.deepEqual(await linkTimes(), before);
    await own.query("UPDATE ws.workspace SET expires_at = expires_at - interval '1 day'");
    const { root_expires_at: rootExpiry } = await linkTimes();
    await assert.rejects(own.status(rootExpiry), { code: "not_found" });

    await create("PRIVATE-COMPANY");
    await runComparisons(deps, "PRIVATE-COMPANY", [pairInput(productIds.bravo)], {
      operationKey: "PRIVATE-COMPANY-RUN", call: modelDouble([]), now: datedNow,
    });
    await withWorkspace(deps.ws, "PRIVATE-COMPANY", async (client) => {
      const { rows: [row] } = await client.query("SELECT content FROM ws.release");
      assert.equal(row.content.competitors[0].cards.length, 1);
      await client.query("UPDATE ws.competitor SET selection = 'main', reason = 'PRIVATE-COMPANY-RIVAL'");
    });
    await own.identify();
    assert.deepEqual((await own.status()).competitors, []);
    await assert.rejects(own.query("UPDATE ws.workspace SET kind = 'company', expires_at = NULL"), { code: "23503" });
  });
});
