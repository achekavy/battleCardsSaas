import assert from "node:assert/strict";
import test from "node:test";
import { withTransaction } from "../src/db/pool.mjs";
import { seedCatalogTerms } from "../src/db/terms.mjs";
import { prepareEvidence, recordEvidence } from "../src/intake/evidence.mjs";
import { applyIdentity, saveMentions } from "../src/registry/identify.mjs";
import { lookupAlternative, lookupName, lookupUrl, requestProduct, resolveDomainBindings } from "../src/registry/lookup.mjs";
import { startTestPostgres } from "./helpers/postgres.mjs";
import expected from "./fixtures/expected.json" with { type: "json" };
import fixturePages from "./fixtures/pages.json" with { type: "json" };

const readAt = "2026-03-01T10:00:00Z";
let runNumber = 0;

async function lookup() {
  return [{ address: "93.184.216.34", family: 4 }];
}

// One identify batch: pages with their texts, quotes on those pages, and the collector's Identity.
function identifyBatch({ pages, quotes, identity, mentions = [] }) {
  runNumber += 1;
  const id = `run-${runNumber}`;
  const attempts = pages.map(({ url }, index) => ({
    key: `read-${index}`, url, scope: ["1"], outcome: "read",
    startedAt: "2026-03-01T09:59:00Z", finishedAt: "2026-03-01T10:01:00Z",
  }));
  const evidence = quotes.map(({ key, url, quote, authorType = "vendor" }) => ({
    key, url, quote, authorType, materialType: "about",
    attemptKey: attempts[pages.findIndex((page) => page.url === url)].key,
  }));
  const batch = {
    batchId: `batch-${runNumber}`, taskId: `task-${runNumber}`, runId: id, collector: "checklist@1",
    identity, pages: pages.map((page) => ({ ...page, readAt })), attempts, evidence,
    claims: [], events: [], gaps: [], mentions,
  };
  const run = {
    id, batch_id: batch.batchId, collector: "checklist@1",
    task: { taskId: batch.taskId, mode: "identify", target: { url: pages[0]?.url ?? "https://x.example.org/" } },
  };
  return { batch, run };
}

async function intake(writer, { batch, run }, vendorHosts) {
  const prepared = await prepareEvidence(batch, run, { lookup, vendorHosts });
  return withTransaction(writer, async (tx) => {
    const recorded = await recordEvidence(tx, prepared);
    const identity = await applyIdentity(tx, batch, recorded);
    const mentions = await saveMentions(tx, batch, recorded);
    return { ...identity, mentionIds: mentions.ids, recorded };
  });
}

const product = (name, urls, extra = {}) => ({ name, formerNames: [], urls, buyer: "", job: "", isMain: false, ...extra });

const relaySite = {
  pages: [
    { url: "https://relay.example.org/", text: "Relay Platform helps sales teams route leads." },
    { url: "https://relay.example.org/api", text: "Relay API gives developers programmatic access." },
  ],
  quotes: [
    { key: "platform", url: "https://relay.example.org/", quote: "Relay Platform helps sales teams route leads." },
    { key: "api", url: "https://relay.example.org/api", quote: "Relay API gives developers programmatic access." },
  ],
};

test("registry finds products and registers only proven ones", async (t) => {
  const { pools } = await startTestPostgres(t, { maxConnections: 6 });
  const writer = pools.kb_writer;
  await seedCatalogTerms(writer);
  const count = async (table, where = "true") => (await writer.query(`SELECT count(*)::int AS n FROM kb.${table} WHERE ${where}`)).rows[0].n;

  await t.test("two requests for one new domain create one identify job", async () => {
    const options = (taskId) => ({
      lookup, taskId, priority: "interactive", reason: "preview", now: new Date("2026-03-01T09:00:00Z"),
      budget: { maxSearches: 2, maxFetches: 5, deadline: "2026-03-01T10:00:00Z" },
    });
    const [left, right] = await Promise.all([
      requestProduct({ kb: writer, ops: pools.ops_worker }, "Relay.example.org", options("request-a")),
      requestProduct({ kb: writer, ops: pools.ops_worker }, "https://relay.example.org/?utm_source=ad", options("request-b")),
    ]);
    assert.equal(left.state, "identifying");
    assert.equal(left.jobId, right.jobId);
    const { rows } = await pools.ops_worker.query("SELECT count(*)::int AS n FROM ops.job");
    assert.equal(rows[0].n, 1);
    await assert.rejects(requestProduct({ kb: writer, ops: pools.ops_worker }, "http://10.0.0.1/", options("c")),
      { code: "non_public_url" });
  });

  let platform;
  let api;
  await t.test("a platform and its API on one domain stay apart; no main means a choice", async () => {
    const result = await intake(writer, identifyBatch({
      ...relaySite,
      identity: {
        vendor: { name: "Relay Inc", domain: "relay.example.org" }, verdict: "several_products",
        evidenceKeys: ["platform", "api"],
        products: [
          product("Relay Platform", ["https://relay.example.org/"], { buyer: "Sales teams", job: "Route leads" }),
          product("Relay API", ["https://relay.example.org/api"]),
        ],
      },
    }), ["relay.example.org"]);
    assert.equal(result.state, "registered");
    [platform, api] = result.products.map(({ productId }) => productId);
    assert.notEqual(platform, api);
    assert.deepEqual(await lookupUrl(writer, "https://relay.example.org/api"), { state: "found", productId: api });
    assert.deepEqual(await lookupUrl(writer, "https://relay.example.org/api/v2/docs"), { state: "found", productId: api });
    for (const path of ["/", "/apiary", "/pricing"]) {
      const found = await lookupUrl(writer, `https://relay.example.org${path}`);
      assert.equal(found.state, "candidates", path);
      assert.deepEqual(found.candidates.map(({ productId }) => productId).sort(), [platform, api].sort());
    }
    // Each product has its own questions; nothing about plans is shared.
    assert.equal(await count("question", `product_id = '${platform}'`), 77);
    assert.equal(await count("question", `product_id = '${api}'`), 77);
    assert.equal(await count("plan"), 0);
    // Section 1 facts are candidates for claim intake, per product and backed only by its own quotes.
    assert.deepEqual(result.products.map(({ productId, claims }) => [productId, claims.map(({ predicate, evidenceKeys }) => [predicate, evidenceKeys])]), [
      [platform, [["product.vendor", ["platform"]], ["product.name", ["platform"]], ["product.buyer", ["platform"]], ["product.job", ["platform"]]]],
      [api, [["product.vendor", ["api"]], ["product.name", ["api"]]]],
    ]);
    assert.deepEqual(result.products[0].claims[3], {
      key: "identity:job", section: 1, predicate: "product.job", subject: {}, conditions: {},
      value: { type: "text", text: "Route leads" }, vendorWording: "Route leads", kind: "vendor_claim", evidenceKeys: ["platform"],
    });
    assert.equal(await count("claim"), 0);
    assert.equal(await count("claim_version"), 0);
  });

  await t.test("a confirmed main product answers the root, but not an unknown path", async () => {
    const result = await intake(writer, identifyBatch({
      pages: [
        { url: "https://beacon.example.org/", text: "Beacon CRM is our main product." },
        { url: "https://beacon.example.org/mail", text: "Beacon Mail sends campaigns." },
      ],
      quotes: [
        { key: "crm", url: "https://beacon.example.org/", quote: "Beacon CRM is our main product." },
        { key: "mail", url: "https://beacon.example.org/mail", quote: "Beacon Mail sends campaigns." },
      ],
      identity: {
        vendor: { name: "Beacon", domain: "beacon.example.org" }, verdict: "several_products", evidenceKeys: ["crm", "mail"],
        products: [
          product("Beacon CRM", ["https://beacon.example.org/"], { isMain: true }),
          product("Beacon Mail", ["https://beacon.example.org/mail"]),
        ],
      },
    }), ["beacon.example.org"]);
    const [crm, mail] = result.products.map(({ productId }) => productId);
    assert.deepEqual(await lookupUrl(writer, "https://beacon.example.org/"), { state: "found", productId: crm });
    assert.deepEqual(await lookupUrl(writer, "https://beacon.example.org/mail/x"), { state: "found", productId: mail });
    assert.equal((await lookupUrl(writer, "https://beacon.example.org/mailbox")).state, "candidates");
  });

  await t.test("a repeated identify reuses the registered products", async () => {
    const before = [await count("product"), await count("vendor"), await count("question")];
    const result = await intake(writer, identifyBatch({
      ...relaySite,
      identity: {
        vendor: { name: "Relay Inc", domain: "relay.example.org" }, verdict: "several_products",
        evidenceKeys: ["platform", "api"],
        products: [product("Relay Platform", ["https://relay.example.org/"]), product("Relay API", ["https://relay.example.org/api"])],
      },
    }), ["relay.example.org"]);
    assert.deepEqual(result.products.map(({ productId, created }) => ({ productId, created })),
      [{ productId: platform, created: false }, { productId: api, created: false }]);
    assert.deepEqual([await count("product"), await count("vendor"), await count("question")], before);
  });

  await t.test("two concurrent identify runs of one new site register one product", async () => {
    // Different page URLs with one binding: only the host lock orders the two registrations.
    const site = (url) => identifyBatch({
      pages: [{ url, text: "Twice Board plans sprints." }],
      quotes: [{ key: "t", url, quote: "Twice Board plans sprints." }],
      identity: {
        vendor: { name: "Twice", domain: "twice.example.com" }, verdict: "one_product", evidenceKeys: ["t"],
        products: [product("Twice Board", [url])],
      },
    });
    const [left, right] = await Promise.all(["https://twice.example.com/board", "https://twice.example.com/board/"]
      .map((url) => intake(writer, site(url), ["twice.example.com"])));
    assert.equal(left.products[0].productId, right.products[0].productId);
    assert.deepEqual([left.products[0].created, right.products[0].created].sort(), [false, true]);
    assert.equal(await count("product", "name = 'Twice Board'"), 1);
    assert.equal(await count("vendor", "main_domain = 'twice.example.com'"), 1);
  });

  await t.test("two products with one name from different vendors stay different", async () => {
    const result = await intake(writer, identifyBatch({
      pages: [{ url: "https://relay.example.net/", text: "Relay Platform is a freight tracking tool." }],
      quotes: [{ key: "p", url: "https://relay.example.net/", quote: "Relay Platform is a freight tracking tool." }],
      identity: {
        vendor: { name: "Relay Logistics", domain: "relay.example.net" }, verdict: "one_product", evidenceKeys: ["p"],
        products: [product("Relay Platform", ["https://relay.example.net/"])],
      },
    }), ["relay.example.net"]);
    const [namesake] = result.products.map(({ productId }) => productId);
    assert.notEqual(namesake, platform);
    const byName = await lookupName(writer, "relay platform");
    assert.equal(byName.state, "candidates");
    assert.deepEqual(byName.candidates.map(({ productId }) => productId).sort(), [platform, namesake].sort());
  });

  await t.test("a redirect binds only the page that was actually read", async () => {
    const result = await intake(writer, identifyBatch({
      pages: [{ url: "https://signal.example.com/", text: "Signal Desk answers customer tickets." }],
      quotes: [{ key: "s", url: "https://signal.example.com/", quote: "Signal Desk answers customer tickets." }],
      identity: {
        vendor: { name: "Signal", domain: "signal.example.com" }, verdict: "one_product", evidenceKeys: ["s"],
        products: [product("Signal Desk", [
          "https://signal.example.com/", "https://old-signal.example.com/", "https://signal.example.com/unread",
        ])],
      },
    }), ["signal.example.com", "old-signal.example.com"]);
    assert.equal(result.state, "registered");
    assert.deepEqual(await lookupUrl(writer, "https://old-signal.example.com/"), { state: "unknown" });
    assert.equal((await lookupUrl(writer, "https://signal.example.com/")).state, "found");
    const { rows } = await writer.query(
      "SELECT host, path_prefix FROM kb.product_domain WHERE product_id = $1", [result.products[0].productId],
    );
    assert.deepEqual(rows, [{ host: "signal.example.com", path_prefix: "/" }]);
  });

  await t.test("a partner page does not create the partner's product", async () => {
    const before = [await count("product"), await count("vendor")];
    const result = await intake(writer, identifyBatch({
      pages: [{ url: "https://agency.example.com/partners", text: "We resell Orbit Analytics by Orbit Labs." }],
      quotes: [{
        key: "partner", url: "https://agency.example.com/partners", quote: "We resell Orbit Analytics by Orbit Labs.",
        authorType: "other",
      }],
      identity: {
        vendor: { name: "Orbit Labs", domain: "orbit.example.com" }, verdict: "one_product", evidenceKeys: ["partner"],
        products: [product("Orbit Analytics", ["https://orbit.example.com/"])],
      },
    }), ["agency.example.com"]);
    assert.equal(result.state, "unknown");
    assert.deepEqual(result.rejected, [{ key: "identity", reason: "vendor_site_not_read" }]);
    assert.deepEqual([await count("product"), await count("vendor")], before);
    assert.equal(result.mentions.length, 1);
    const { rows } = await writer.query("SELECT name, candidate_ids FROM kb.mention WHERE id = $1", [result.mentions[0]]);
    assert.deepEqual(rows, [{ name: "Orbit Analytics", candidate_ids: [] }]);
  });

  await t.test("an unestablished site creates nothing", async () => {
    const before = [await count("product"), await count("vendor"), await count("mention")];
    for (const verdict of ["not_a_product", "unreachable"]) {
      const result = await intake(writer, identifyBatch({
        pages: [{ url: "https://parked.example.com/", text: "This domain is for sale." }], quotes: [],
        identity: { vendor: { name: "Parked", domain: "parked.example.com" }, verdict, evidenceKeys: [], products: [] },
      }), ["parked.example.com"]);
      assert.equal(result.state, verdict);
    }
    const missing = identifyBatch({ pages: [], quotes: [], identity: undefined });
    delete missing.batch.identity;
    missing.batch.attempts = [{
      key: "a", url: "https://down.example.com/", scope: ["1"], outcome: "unreachable",
      startedAt: "2026-03-01T09:59:00Z", finishedAt: "2026-03-01T10:01:00Z",
    }];
    assert.equal((await intake(writer, missing, ["down.example.com"])).state, "unreachable");
    assert.deepEqual([await count("product"), await count("vendor"), await count("mention")], before);
  });

  await t.test("a verdict that contradicts its products is rejected", async () => {
    const result = await intake(writer, identifyBatch({
      pages: [{ url: "https://twin.example.com/", text: "Twin One and Twin Two." }],
      quotes: [{ key: "t", url: "https://twin.example.com/", quote: "Twin One and Twin Two." }],
      identity: {
        vendor: { name: "Twin", domain: "twin.example.com" }, verdict: "one_product", evidenceKeys: ["t"],
        products: [product("Twin One", ["https://twin.example.com/"]), product("Twin Two", ["https://twin.example.com/"])],
      },
    }), ["twin.example.com"]);
    assert.equal(result.state, "unknown");
    assert.deepEqual(result.rejected, [{ key: "identity", reason: "invalid_identity" }]);
    assert.equal(await count("vendor", "main_domain = 'twin.example.com'"), 0);
  });

  await t.test("mentions keep their context and get candidates, never a product", async () => {
    const before = await count("product");
    const result = await intake(writer, identifyBatch({
      pages: [{ url: "https://beacon.example.org/compare", text: "Unlike Relay Platform, Beacon CRM is simple." }],
      quotes: [{ key: "m", url: "https://beacon.example.org/compare", quote: "Unlike Relay Platform, Beacon CRM is simple." }],
      identity: { vendor: { name: "Beacon", domain: "beacon.example.org" }, verdict: "unreachable", evidenceKeys: [], products: [] },
      mentions: [
        { key: "m1", name: "Relay Platform", context: "comparison page", evidenceKeys: ["m"] },
        { key: "m2", name: "Ghost", context: "no proof", evidenceKeys: ["missing"] },
      ],
    }), ["beacon.example.org"]);
    assert.equal(result.mentionIds.length, 1);
    const { rows } = await writer.query("SELECT name, context, candidate_ids FROM kb.mention WHERE id = $1", [result.mentionIds[0]]);
    assert.equal(rows[0].context, "comparison page");
    assert.equal(rows[0].candidate_ids.length, 2);
    assert.equal(await count("product"), before);
  });

  await t.test("task 1 control site: platform and API on one domain, a namesake elsewhere", async () => {
    // Pages and quotes come from the task 1 fixtures; expectations from expected.identity.lookup.
    const at = (page, key) => ({ key, url: fixturePages[page].url, quote: expected.evidence[key].quote });
    const { batch, run } = identifyBatch({
      pages: ["home", "platform", "api"].map((name) => fixturePages[name]),
      quotes: [
        at("home", "initialPlatformAddress"), at("home", "apiAddress"),
        { key: "platformPage", url: fixturePages.platform.url, quote: fixturePages.platform.text },
        { key: "apiPage", url: fixturePages.api.url, quote: fixturePages.api.text },
      ],
      identity: {
        vendor: { name: "Northstar Software", domain: "northstar.example.com" }, verdict: "several_products",
        evidenceKeys: ["initialPlatformAddress", "apiAddress", "platformPage", "apiPage"],
        products: [
          // The collector wrongly lists the platform page for the API as well.
          product("Northstar Router", [fixturePages.platform.url]),
          product("Relay API", [fixturePages.api.url, fixturePages.platform.url]),
        ],
      },
    });
    const result = await intake(writer, { batch, run }, ["northstar.example.com"]);
    const [router, relayApi] = result.products.map(({ productId }) => productId);
    const homonym = (await intake(writer, identifyBatch({
      pages: [fixturePages.homonym],
      quotes: [at("homonym", "homonym")],
      identity: {
        vendor: { name: "Evergreen Studio", domain: "evergreen.example.net" }, verdict: "one_product",
        evidenceKeys: ["homonym"], products: [product("Relay", [fixturePages.homonym.url])],
      },
    }), ["evergreen.example.net"])).products[0].productId;
    const ids = { platform: router, api: relayApi, homonym };
    for (const item of expected.identity.lookup) {
      // Second domain, former name and the platform's current name "Relay" need the history of task 11.
      if (["https://relay.example.org/", "Northstar Router", "Relay"].includes(item.input) || item.redirectPage) continue;
      const found = await lookupUrl(writer, item.input);
      if (item.candidates) {
        assert.equal(found.state, "candidates", item.input);
        assert.deepEqual(found.candidates.map(({ productId }) => productId).sort(),
          item.candidates.map((key) => ids[key]).sort(), item.input);
      } else if (item.product) {
        assert.deepEqual(found, { state: "found", productId: ids[item.product] }, item.input);
      } else {
        assert.notEqual(found.state, "found", item.input);
      }
    }
    // The API is bound only where its own quote names it; the platform page stays the platform's.
    const { rows } = await writer.query("SELECT path_prefix FROM kb.product_domain WHERE product_id = $1", [relayApi]);
    assert.deepEqual(rows, [{ path_prefix: "/api" }]);
    // Each product's section 1 claims carry its ID and only quotes from its own pages.
    assert.deepEqual(result.products.map(({ productId, claims }) => [productId, [...new Set(claims.flatMap(({ evidenceKeys }) => evidenceKeys))]]), [
      [router, ["platformPage"]], [relayApi, ["apiPage"]],
    ]);
  });

  await t.test("a name inside a longer word does not name the product", async () => {
    const before = await count("product");
    const result = await intake(writer, identifyBatch({
      pages: [{ url: "https://haul.example.com/", text: "Relayer moves freight between depots." }],
      quotes: [{ key: "q", url: "https://haul.example.com/", quote: "Relayer moves freight between depots." }],
      identity: {
        vendor: { name: "Haul", domain: "haul.example.com" }, verdict: "one_product", evidenceKeys: ["q"],
        products: [product("Relay", ["https://haul.example.com/"])],
      },
    }), ["haul.example.com"]);
    assert.equal(result.state, "unknown");
    assert.equal(await count("product"), before);
    assert.deepEqual(result.mentions, []);
  });

  await t.test("former names are mentions with their own quote until task 11", async () => {
    const result = await intake(writer, identifyBatch({
      pages: [{ url: "https://pivot.example.com/", text: "Pivot Desk, formerly Pivot Inbox, answers tickets." }],
      quotes: [{ key: "p", url: "https://pivot.example.com/", quote: "Pivot Desk, formerly Pivot Inbox, answers tickets." }],
      identity: {
        vendor: { name: "Pivot", domain: "pivot.example.com" }, verdict: "one_product", evidenceKeys: ["p"],
        products: [product("Pivot Desk", ["https://pivot.example.com/"], { formerNames: ["Pivot Inbox", "Pivot Mail"] })],
      },
    }), ["pivot.example.com"]);
    const [{ productId }] = result.products;
    const { rows: names } = await writer.query("SELECT name FROM kb.product_name WHERE product_id = $1", [productId]);
    assert.deepEqual(names, [{ name: "Pivot Desk" }]);
    const { rows: mentions } = await writer.query(
      "SELECT name, candidate_ids, cardinality(evidence_ids) AS proofs FROM kb.mention WHERE $1 = ANY(candidate_ids)", [productId],
    );
    assert.deepEqual(mentions, [{ name: "Pivot Inbox", candidate_ids: [productId], proofs: 1 }]);
    assert.deepEqual(await lookupName(writer, "Pivot Inbox"), { state: "candidates", candidates: [{ productId, name: "Pivot Desk" }] });
    assert.deepEqual(await lookupName(writer, "Pivot Mail"), { state: "unknown" });
  });

  await t.test("an address on the claimed vendor domain but off the task's hosts is not bound", async () => {
    const result = await intake(writer, identifyBatch({
      pages: [
        { url: "https://nova.example.com/", text: "Nova CRM keeps deals in one place." },
        { url: "https://shop.example.com/nova", text: "Nova CRM keeps deals in one place." },
      ],
      quotes: [
        { key: "own", url: "https://nova.example.com/", quote: "Nova CRM keeps deals in one place." },
        { key: "shop", url: "https://shop.example.com/nova", quote: "Nova CRM keeps deals in one place.", authorType: "other" },
      ],
      identity: {
        vendor: { name: "Nova", domain: "example.com" }, verdict: "one_product", evidenceKeys: ["own", "shop"],
        products: [product("Nova CRM", ["https://nova.example.com/", "https://shop.example.com/nova"])],
      },
    }), ["nova.example.com"]);
    const { rows } = await writer.query("SELECT host FROM kb.product_domain WHERE product_id = $1", [result.products[0].productId]);
    assert.deepEqual(rows, [{ host: "nova.example.com" }]);
  });

  await t.test("build and keep-as-is are alternatives without a vendor", async () => {
    const before = await count("vendor");
    assert.deepEqual(lookupAlternative("build"), { state: "alternative", kind: "build" });
    assert.deepEqual(lookupAlternative("status_quo"), { state: "alternative", kind: "status_quo" });
    assert.throws(() => lookupAlternative("vendor"));
    assert.equal(await count("vendor"), before);
  });
});

test("domain bindings use whole path segments", () => {
  const bindings = [
    { host: "a.example.com", path_prefix: "/", product_id: "p", url: "https://a.example.com/", name: "P", is_main: true },
    { host: "a.example.com", path_prefix: "/api", product_id: "q", url: "https://a.example.com/api", name: "Q", is_main: true },
  ];
  assert.deepEqual(resolveDomainBindings("https://a.example.com/api/x", bindings), { state: "found", productId: "q" });
  assert.equal(resolveDomainBindings("https://a.example.com/apiary", bindings).state, "candidates");
  assert.deepEqual(resolveDomainBindings("https://b.example.com/", bindings), { state: "unknown" });
});
