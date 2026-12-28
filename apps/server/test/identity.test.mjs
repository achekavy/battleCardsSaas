import assert from "node:assert/strict";
import test from "node:test";
import { withTransaction } from "../src/db/pool.mjs";
import { acceptBatch } from "../src/intake/accept.mjs";
import { seedCatalogTerms } from "../src/db/terms.mjs";
import { prepareEvidence, recordEvidence } from "../src/intake/evidence.mjs";
import {
  bindAddress, closeProduct, identityAt, mergeProducts, renameProduct, unmergeProducts,
} from "../src/registry/history.mjs";
import { applyIdentity } from "../src/registry/identify.mjs";
import { lookupName, lookupUrl } from "../src/registry/lookup.mjs";
import { startTestPostgres } from "./helpers/postgres.mjs";
import { buildBatch, expected, fixturePages } from "./helpers/intake.mjs";

const lookup = async () => [{ address: "93.184.216.34", family: 4 }];

// Pages and quotes of task 1 recorded in one transaction; returns verified evidence by key.
async function withEvidence(writer, { pageKeys, evidenceKeys, vendorHosts, identity }, work) {
  const pages = pageKeys.map((key) => (typeof key === "string" ? fixturePages[key] : key));
  const quotes = evidenceKeys.map((key) => (typeof key === "string"
    ? { key, page: pageKeys.indexOf(expected.evidence[key].page), quote: expected.evidence[key].quote, materialType: "about" }
    : key));
  const { batch, run } = buildBatch({ productId: undefined, pages, quotes });
  delete batch.productId;
  if (identity) {
    batch.identity = identity;
    run.task = { taskId: batch.taskId, mode: "identify", target: { url: pages[0].url } };
  }
  const prepared = await prepareEvidence(batch, run, { lookup, vendorHosts });
  return withTransaction(writer, async (tx) => {
    const recorded = await recordEvidence(tx, prepared);
    assert.deepEqual(recorded.rejected, []);
    const evidence = Object.fromEntries([...recorded.evidence].map(([key, item]) => [key, item]));
    return work(tx, { batch, recorded, evidence, runId: batch.runId });
  });
}

const product = (name, urls, extra = {}) => ({ name, formerNames: [], urls, buyer: "", job: "", isMain: false, ...extra });

async function register(writer, { pageKey, evidenceKey, name, url, vendor = "Northstar Software", domain = "northstar.example.com" }) {
  return withEvidence(writer, {
    pageKeys: [pageKey], evidenceKeys: [evidenceKey], vendorHosts: [new URL(url).hostname],
    identity: {
      vendor: { name: vendor, domain }, verdict: "one_product", evidenceKeys: [evidenceKey.key ?? evidenceKey], products: [product(name, [url])],
    },
  }, async (tx, { batch, recorded }) => {
    const result = await applyIdentity(tx, batch, recorded);
    assert.equal(result.state, "registered", name);
    return result.products[0].productId;
  });
}

test("identity history keeps one product through renames, addresses, closure and corrections", async (t) => {
  const { pools } = await startTestPostgres(t);
  const writer = pools.kb_writer;
  await seedCatalogTerms(writer);
  const count = async (sql) => (await writer.query(sql)).rows[0].n;

  const platform = await register(writer, { pageKey: "platform", evidenceKey: "initialPlatform", name: "Northstar Router", url: "https://northstar.example.com/relay" });
  const homonym = await register(writer, {
    pageKey: "homonym", evidenceKey: "homonym", name: "Relay", url: "https://evergreen.example.net/relay",
    vendor: "Evergreen Studio", domain: "evergreen.example.net",
  });
  const classic = await register(writer, {
    pageKey: "classic", evidenceKey: "classic", name: "Relay Classic", url: "https://classic.example.org/", domain: "classic.example.org",
  });
  const flowPage = { ...fixturePages.successor };
  const flow = await register(writer, {
    pageKey: flowPage, evidenceKey: { key: "flow", page: 0, quote: "Northstar Flow is Northstar Software's separate inbound routing product for sales teams.", materialType: "about" },
    name: "Northstar Flow", url: "https://northstar.example.com/flow",
  });

  await t.test("a documented rename continues the same product and keeps the former name", async () => {
    const decision = await withEvidence(writer, { pageKeys: ["rename"], evidenceKeys: ["rename"], vendorHosts: ["northstar.example.com"] },
      (tx, { evidence, runId }) => renameProduct(tx, {
        productId: platform, formerName: "Northstar Router", newName: "Relay", effectiveFrom: "2026-02-28",
        evidence: [evidence.rename], runId, decidedAt: "2026-02-28T09:05:00Z",
      }));
    assert.equal(decision.repeated, false);
    assert.deepEqual(decision.changes.map(({ kind, productId }) => [kind, productId]), [["identity_changed", platform]]);
    for (const { asOf, name } of expected.identity.nameHistory) {
      assert.equal((await identityAt(writer, platform, `${asOf}T12:00:00Z`)).name, name, asOf);
    }
    assert.deepEqual((await identityAt(writer, platform, "2026-03-01T00:00:00Z")).formerNames, ["Northstar Router"]);
    assert.deepEqual((await lookupName(writer, "Northstar Router")).candidates.map(({ productId }) => productId), [platform]);
    const byName = await lookupName(writer, "Relay");
    assert.deepEqual(byName.candidates.map(({ productId }) => productId).sort(), [platform, homonym].sort());
    // Repeating the decision transfers nothing.
    const again = await withEvidence(writer, { pageKeys: ["rename"], evidenceKeys: ["rename"], vendorHosts: ["northstar.example.com"] },
      (tx, { evidence, runId }) => renameProduct(tx, {
        productId: platform, formerName: "Northstar Router", newName: "Relay", effectiveFrom: "2026-02-28",
        evidence: [evidence.rename], runId, decidedAt: "2026-02-28T09:06:00Z",
      }));
    assert.equal(again.repeated, true);
    assert.equal(await count("SELECT count(*)::int AS n FROM kb.identity_decision WHERE kind = 'rename'"), 1);
  });

  await t.test("a second official site leads to the same ID; a redirect does not", async () => {
    // The new site's own claim is not enough; the known official site must name it.
    await assert.rejects(withEvidence(writer, { pageKeys: ["secondDomain"], evidenceKeys: ["secondDomain"], vendorHosts: ["relay.example.org"] },
      (tx, { evidence, runId }) => bindAddress(tx, {
        productId: platform, url: "https://relay.example.org/", evidence: [evidence.secondDomain], runId, decidedAt: "2026-02-28T09:10:00Z",
      })), { code: "address_not_supported" });
    const decision = await withEvidence(writer, {
      pageKeys: ["secondDomain", "rename"], evidenceKeys: ["secondDomain", "rename"], vendorHosts: ["relay.example.org", "northstar.example.com"],
    }, (tx, { evidence, runId }) => bindAddress(tx, {
      productId: platform, url: "https://relay.example.org/", evidence: [evidence.secondDomain, evidence.rename], runId, decidedAt: "2026-02-28T09:10:00Z",
    }));
    assert.equal(decision.repeated, false);
    for (const { input, product: key, candidates } of expected.identity.lookup.filter(({ input }) => input.startsWith("https://relay"))) {
      assert.deepEqual(await lookupUrl(writer, input), { state: "found", productId: key === "platform" ? platform : null }, input);
      assert.equal(candidates, undefined);
    }
    await assert.rejects(withEvidence(writer, {
      pageKeys: ["redirect"], evidenceKeys: [{ key: "r", page: 0, quote: fixturePages.redirect.text, materialType: "about", authorType: "other" }],
      vendorHosts: ["evergreen.example.net"],
    }, (tx, { evidence, runId }) => bindAddress(tx, {
      productId: platform, url: fixturePages.redirect.url, evidence: [evidence.r], runId, decidedAt: "2026-03-09T10:00:00Z",
    })), { code: "address_not_supported" });
    assert.deepEqual(await lookupUrl(writer, fixturePages.redirect.url), { state: "unknown" });
  });

  await t.test("closure keeps the vendor's date; the successor gets no terms", async () => {
    await writer.query("INSERT INTO kb.plan (id, product_id, name) VALUES ('relay-starter', $1, 'Starter')", [platform]);
    await writer.query(`
      INSERT INTO kb.claim (id, product_id, section, predicate, subject, conditions, identity_key)
      VALUES ('relay-price', $1, 2, 'plan.price', '{"plan":"relay-starter"}', '{}', 'relay-price-key')
    `, [platform]);
    const decision = await withEvidence(writer, { pageKeys: ["closure"], evidenceKeys: ["closure", "successor"], vendorHosts: ["northstar.example.com"] },
      (tx, { evidence, runId }) => closeProduct(tx, {
        productId: platform, effectiveFrom: expected.identity.closure.effectiveFrom, successorId: flow,
        evidence: [evidence.closure, evidence.successor], runId, decidedAt: "2026-03-22T09:05:00Z",
      }));
    assert.deepEqual(decision.changes.map(({ productId }) => productId).sort(), [platform, flow].sort());
    const { rows: [closed] } = await writer.query("SELECT status, closed_at, successor_id FROM kb.product WHERE id = $1", [platform]);
    assert.deepEqual(closed, { status: "closed", closed_at: expected.identity.closure.effectiveFrom, successor_id: flow });
    assert.equal(expected.identity.closure.carriesTerms, false);
    assert.equal(await count(`SELECT count(*)::int AS n FROM kb.plan WHERE product_id = '${flow}'`), 0);
    assert.equal(await count(`SELECT count(*)::int AS n FROM kb.claim WHERE product_id = '${flow}'`), 0);
    assert.deepEqual(decision.affected.claimIds, ["relay-price"]);
  });

  await t.test("a mistaken merge is reversed with the list of what it touched", async () => {
    await writer.query(`
      INSERT INTO kb.claim (id, product_id, section, predicate, subject, conditions, identity_key)
      VALUES ('classic-name', $1, 1, 'product.name', '{}', '{}', 'classic-name-key')
    `, [classic]);
    const bindingsBefore = (await writer.query("SELECT * FROM kb.product_domain WHERE product_id = $1", [classic])).rows;
    const merge = await withEvidence(writer, { pageKeys: ["mistakenListing"], evidenceKeys: ["mistakenListing"], vendorHosts: ["northstar.example.com"] },
      (tx, { evidence, runId }) => mergeProducts(tx, {
        sourceId: classic, targetId: platform, evidence: [evidence.mistakenListing], runId, decidedAt: "2026-03-18T09:05:00Z",
      }));
    assert.deepEqual(merge.affected.claimIds.sort(), ["classic-name", "relay-price"]);
    assert.deepEqual(await lookupUrl(writer, "https://classic.example.org/"), { state: "found", productId: platform });
    assert.equal((await identityAt(writer, classic, "2026-03-18T12:00:00Z")).mergedInto, platform);
    // A merge back would make a cycle.
    await assert.rejects(withEvidence(writer, { pageKeys: ["mistakenListing"], evidenceKeys: ["mistakenListing"], vendorHosts: ["northstar.example.com"] },
      (tx, { evidence, runId }) => mergeProducts(tx, {
        sourceId: platform, targetId: classic, evidence: [evidence.mistakenListing], runId, decidedAt: "2026-03-18T09:06:00Z",
      })), { code: "merge_cycle" });

    const split = await withEvidence(writer, { pageKeys: ["listingCorrection"], evidenceKeys: ["listingCorrection"], vendorHosts: ["northstar.example.com"] },
      (tx, { evidence, runId }) => unmergeProducts(tx, {
        sourceId: classic, targetId: platform, evidence: [evidence.listingCorrection], runId, decidedAt: "2026-03-19T09:05:00Z",
      }));
    assert.deepEqual(split.affected.claimIds.sort(), ["classic-name", "relay-price"]);
    assert.deepEqual(await lookupUrl(writer, "https://classic.example.org/"), { state: "found", productId: classic });
    assert.equal((await identityAt(writer, classic, "2026-03-18T12:00:00Z")).mergedInto, platform);
    assert.equal((await identityAt(writer, classic, "2026-03-19T12:00:00Z")).mergedInto, null);
    assert.equal(expected.identity.correction.automaticallyCopyFacts, false);
    assert.equal(await count(`SELECT count(*)::int AS n FROM kb.claim WHERE product_id = '${classic}'`), 1);
    assert.deepEqual((await writer.query("SELECT * FROM kb.product_domain WHERE product_id = $1", [classic])).rows, bindingsBefore);
    assert.equal((await writer.query("SELECT status FROM kb.product WHERE id = $1", [classic])).rows[0].status, "active");
  });

  await t.test("unproven or ambiguous bindings are refused", async () => {
    await assert.rejects(withEvidence(writer, { pageKeys: ["homonym"], evidenceKeys: ["homonym"], vendorHosts: ["evergreen.example.net"] },
      (tx, { evidence, runId }) => bindAddress(tx, {
        productId: platform, url: "https://evergreen.example.net/relay", evidence: [evidence.homonym], runId, decidedAt: "2026-03-20T00:00:00Z",
      })), { code: "address_not_supported" });
    await assert.rejects(withEvidence(writer, { pageKeys: ["rename"], evidenceKeys: ["rename"], vendorHosts: ["northstar.example.com"] },
      (tx, { evidence, runId }) => renameProduct(tx, {
        productId: homonym, formerName: "Northstar Router", newName: "Relay Next", evidence: [evidence.rename], runId, decidedAt: "2026-03-20T00:00:00Z",
      })), { code: "rename_not_supported" });
    await assert.rejects(withEvidence(writer, { pageKeys: ["classic"], evidenceKeys: ["classic"], vendorHosts: ["classic.example.org"] },
      (tx, { evidence, runId }) => mergeProducts(tx, {
        sourceId: classic, targetId: platform, evidence: [evidence.classic], runId, decidedAt: "2026-03-20T00:00:00Z",
      })), { code: "merge_not_supported" });
    assert.notEqual(platform, homonym);
  });

  await t.test("identify continues a known product named in its own page as formerly something else", async () => {
    const old = await register(writer, {
      pageKey: { url: "https://beacon.example.org/", readAt: "2026-03-01T09:00:00Z", text: "Beacon Old routes support tickets." },
      evidenceKey: { key: "old", page: 0, quote: "Beacon Old routes support tickets.", materialType: "about" },
      name: "Beacon Old", url: "https://beacon.example.org/", vendor: "Beacon", domain: "beacon.example.org",
    });
    const page = { url: "https://beacon.example.org/", readAt: "2026-04-01T09:00:00Z", text: "Beacon Desk, formerly Beacon Old, routes support tickets." };
    const result = await withEvidence(writer, {
      pageKeys: [page], evidenceKeys: [{ key: "new", page: 0, quote: page.text, materialType: "about" }], vendorHosts: ["beacon.example.org"],
      identity: {
        vendor: { name: "Beacon", domain: "beacon.example.org" }, verdict: "one_product", evidenceKeys: ["new"],
        products: [product("Beacon Desk", ["https://beacon.example.org/"], { formerNames: ["Beacon Old"] })],
      },
    }, (tx, { batch, recorded }) => applyIdentity(tx, batch, recorded));
    assert.deepEqual(result.products.map(({ productId, created }) => [productId, created]), [[old, false]]);
    assert.deepEqual(result.changes.map(({ kind }) => kind), ["identity_changed"]);
    assert.equal((await writer.query("SELECT name FROM kb.product WHERE id = $1", [old])).rows[0].name, "Beacon Desk");
  });
});

test("identity decisions refuse reversed, negated, self-declared and look-alike statements", async (t) => {
  const { pools } = await startTestPostgres(t);
  const writer = pools.kb_writer;
  await seedCatalogTerms(writer);
  const northstar = ["northstar.example.com"];
  const page = (url, text, readAt = "2026-03-20T09:00:00Z") => ({ url, readAt, text });
  const quote = (text, extra = {}) => ({ key: "q", page: 0, quote: text, materialType: "about", ...extra });
  // One vendor quote on one page -> the decision function's result.
  const decideOn = (url, text, hosts, decision, extra) => withEvidence(writer, {
    pageKeys: [page(url, text)], evidenceKeys: [quote(text, extra)], vendorHosts: hosts,
  }, (tx, { evidence, runId }) => decision(tx, { evidence: [evidence.q], runId, decidedAt: "2026-03-20T09:05:00Z" }));
  const announcement = "https://northstar.example.com/relay/announcements/note";

  const platform = await register(writer, { pageKey: "platform", evidenceKey: "initialPlatform", name: "Northstar Router", url: "https://northstar.example.com/relay" });
  const classic = await register(writer, {
    pageKey: "classic", evidenceKey: "classic", name: "Relay Classic", url: "https://classic.example.org/", domain: "classic.example.org",
  });
  const flow = await register(writer, {
    pageKey: { ...fixturePages.successor }, evidenceKey: { key: "flow", page: 0, quote: "Northstar Flow is Northstar Software's separate inbound routing product for sales teams.", materialType: "about" },
    name: "Northstar Flow", url: "https://northstar.example.com/flow",
  });
  await withEvidence(writer, { pageKeys: ["rename"], evidenceKeys: ["rename"], vendorHosts: northstar },
    (tx, { evidence, runId }) => renameProduct(tx, {
      productId: platform, formerName: "Northstar Router", newName: "Relay", effectiveFrom: "2026-02-28",
      evidence: [evidence.rename], runId, decidedAt: "2026-02-28T09:05:00Z",
    }));
  const nameOf = async (id) => (await writer.query("SELECT name, status, merged_into_id FROM kb.product WHERE id = $1", [id])).rows[0];

  await t.test("a rename quote read backwards does not undo the rename", async () => {
    await assert.rejects(withEvidence(writer, { pageKeys: ["rename"], evidenceKeys: ["rename"], vendorHosts: northstar },
      (tx, { evidence, runId }) => renameProduct(tx, {
        productId: platform, formerName: "Relay", newName: "Northstar Router", evidence: [evidence.rename], runId, decidedAt: "2026-03-20T00:00:00Z",
      })), { code: "rename_not_supported" });
    assert.equal((await nameOf(platform)).name, "Relay");
  });

  await t.test("a site cannot declare itself a second official site of a known product", async () => {
    const lookalike = "https://relay-hub.example.io/";
    const text = "This is the second official site for Relay by Northstar Software, the same platform at https://northstar.example.com/relay.";
    await assert.rejects(decideOn(lookalike, text, ["relay-hub.example.io"],
      (tx, rest) => bindAddress(tx, { productId: platform, url: lookalike, ...rest })), { code: "address_not_supported" });
    assert.deepEqual(await lookupUrl(writer, lookalike), { state: "unknown" });
    // Identify of the same page registers a separate product instead of continuing the known one.
    const result = await withEvidence(writer, {
      pageKeys: [page(lookalike, text)], evidenceKeys: [quote(text)], vendorHosts: ["relay-hub.example.io"],
      identity: {
        vendor: { name: "Northstar Software", domain: "relay-hub.example.io" }, verdict: "one_product", evidenceKeys: ["q"],
        products: [product("Relay", [lookalike])],
      },
    }, (tx, { batch, recorded }) => applyIdentity(tx, batch, recorded));
    assert.equal(result.products[0].created, true);
    assert.notEqual(result.products[0].productId, platform);
  });

  await t.test("identify of a second site continues the known product when its official site names that site", async () => {
    const result = await withEvidence(writer, {
      pageKeys: ["secondDomain", "rename"], evidenceKeys: ["secondDomain", "rename"], vendorHosts: ["relay.example.org", ...northstar],
      identity: {
        vendor: { name: "Northstar Software", domain: "relay.example.org" }, verdict: "one_product", evidenceKeys: ["secondDomain", "rename"],
        products: [product("Relay", ["https://relay.example.org/"])],
      },
    }, (tx, { batch, recorded }) => applyIdentity(tx, batch, recorded));
    assert.deepEqual(result.products.map(({ productId, created }) => [productId, created]), [[platform, false]]);
    assert.deepEqual(result.changes.map(({ kind, productId }) => [kind, productId]), [["identity_changed", platform]]);
    assert.deepEqual(await lookupUrl(writer, "https://relay.example.org/"), { state: "found", productId: platform });
  });

  await t.test("a denial, a bundle or a sales phrase is not a merge or a closure", async () => {
    for (const text of [
      "Relay Classic at https://classic.example.org/ is not the same product as Relay at https://northstar.example.com/relay.",
      "Relay Classic is now part of Relay.",
    ]) {
      await assert.rejects(decideOn(announcement, text, northstar,
        (tx, rest) => mergeProducts(tx, { sourceId: classic, targetId: platform, ...rest })), { code: "merge_not_supported" }, text);
    }
    await assert.rejects(decideOn(announcement, "Relay helps sales teams close deals faster.", northstar,
      (tx, rest) => closeProduct(tx, { productId: platform, effectiveFrom: "2026-04-01", ...rest })), { code: "closure_not_supported" });
    assert.deepEqual(await nameOf(platform), { name: "Relay", status: "active", merged_into_id: null });
    assert.deepEqual(await nameOf(classic), { name: "Relay Classic", status: "active", merged_into_id: null });
  });

  await t.test("a successor needs the vendor's own statement in the right direction", async () => {
    const closure = expected.evidence.closure.quote;
    for (const [successorQuote, authorType] of [
      ["Its successor is Northstar Flow at https://northstar.example.com/flow.", "other"],
      ["Relay is the successor to Northstar Flow.", "vendor"],
    ]) {
      const text = `${closure} ${successorQuote}`;
      await assert.rejects(withEvidence(writer, {
        pageKeys: [page(announcement, text)],
        evidenceKeys: [quote(closure, { key: "c" }), quote(successorQuote, { key: "s", authorType })], vendorHosts: northstar,
      }, (tx, { evidence, runId }) => closeProduct(tx, {
        productId: platform, effectiveFrom: "2026-04-01", successorId: flow, evidence: [evidence.c, evidence.s], runId, decidedAt: "2026-03-22T09:05:00Z",
      })), { code: "successor_not_supported" }, successorQuote);
    }
    assert.equal((await nameOf(platform)).status, "active");
  });

  await t.test("a merged product is not silently re-pointed to another product", async () => {
    await withEvidence(writer, { pageKeys: ["mistakenListing"], evidenceKeys: ["mistakenListing"], vendorHosts: northstar },
      (tx, { evidence, runId }) => mergeProducts(tx, {
        sourceId: classic, targetId: platform, evidence: [evidence.mistakenListing], runId, decidedAt: "2026-03-18T09:05:00Z",
      }));
    await assert.rejects(decideOn(announcement, "Relay Classic is the same product as Northstar Flow.", northstar,
      (tx, rest) => mergeProducts(tx, { sourceId: classic, targetId: flow, ...rest })), { code: "already_merged" });
    assert.equal((await nameOf(classic)).merged_into_id, platform);
  });
});

test("a shared site supports only the named product and section of a reading", async (t) => {
  const { pools } = await startTestPostgres(t);
  const writer = pools.kb_writer;
  await writer.query(`
    INSERT INTO kb.vendor (id, name, main_domain) VALUES ('suite', 'Suite Corp', 'suite.example.org');
    INSERT INTO kb.product (id, vendor_id, name) VALUES ('relay', 'suite', 'Relay'), ('beacon', 'suite', 'Beacon');
  `);
  const deliver = (productId, host, pages, quotes, events = []) => {
    const delivery = buildBatch({
      productId, pages: pages.map((text, index) => ({
        url: `https://${host}/cases/index-${index}`, text, readAt: "2026-03-14T09:00:00Z",
      })),
      quotes: quotes.map(([key, page, quote]) => ({ key, page, quote, materialType: "case_study" })),
      claims: [1, 2].map((number) => ({
        key: `fact-${number}`, section: 1, predicate: "product.job", subject: {}, conditions: {},
        value: { type: "text", text: number === 1 ? "Routes requests" : "Enriches contacts" },
        vendorWording: number === 1 ? "Routes requests" : "Enriches contacts",
        kind: "customer_experience",
        evidenceKeys: quotes.filter(([key]) => !key.startsWith("case-") && key.endsWith(String(number))).map(([key]) => key),
      })).filter(({ evidenceKeys }) => evidenceKeys.length),
    });
    delivery.batch.events = events;
    return acceptBatch(writer, delivery.batch, delivery.run, { lookup });
  };
  const events = ["Relay", "Beacon"].map((name, i) => ({
    key: `event-${i}`, customer: { name: i ? "Cedar" : "Harbor" }, kind: "uses",
    participants: [{ name, role: "used" }], confirmation: "vendor_case", evidenceKeys: [`case-${i}`],
  }));
  const page = "Harbor uses Relay. Routes requests.\n\nCedar uses Beacon. Enriches contacts.";
  const { result: relay } = await deliver("relay", "suite.example.org", [page], [
    ["q1", 0, "Harbor uses Relay. Routes requests."],
    ["q2", 0, "Cedar uses Beacon. Enriches contacts."],
    ["case-0", 0, "Harbor uses Relay."], ["case-1", 0, "Cedar uses Beacon."],
  ], events);
  assert.equal(relay.accepted.observations, 1, JSON.stringify(relay.rejected));
  assert.equal(relay.accepted.events, 1);
  assert.ok(relay.rejected.some(({ key }) => key === "fact-2"));
  assert.ok(relay.rejected.some(({ key }) => key === "event-1"));

  const supportPage = "## Relay case\n### Result\nHarbor uses Relay. Routes requests.\n\n## Beacon case\n### Result\nCedar uses Beacon. Enriches contacts.";
  const { result: beacon } = await deliver("beacon", "stories.suite.example.org", [supportPage], [
    ["job1", 0, "Routes requests."], ["heading1", 0, "## Relay case"],
    ["job2", 0, "Enriches contacts."], ["heading2", 0, "## Beacon case"],
    ["case-0", 0, "Harbor uses Relay."], ["case-1", 0, "Cedar uses Beacon."],
  ], events);
  assert.equal(beacon.accepted.observations, 2, JSON.stringify(beacon.rejected));
  assert.equal(beacon.accepted.events, 1);
  assert.deepEqual(beacon.rejected.map(({ key }) => key), ["fact-1", "event-0"]);
  const { result: misplaced } = await deliver("relay", "stories.suite.example.org", [
    "## Relay case\nOther material.\n\n## Beacon case\n### Result\nRoutes requests.",
    "## Relay case\n### Result\nRoutes requests.",
  ], [["job1", 0, "Routes requests."], ["wrong-section1", 0, "## Relay case"], ["neighbor1", 1, "## Relay case"]]);
  assert.equal(misplaced.accepted.observations, 0);
  await writer.query(`
    INSERT INTO kb.product_domain (host, path_prefix, product_id, url, evidence_id, valid_from)
    SELECT 'stories.suite.example.org', '/cases', 'relay',
      'https://stories.suite.example.org/cases', e.id, '2026-03-14'
    FROM kb.evidence e JOIN kb.source s ON s.id = e.source_id
    WHERE s.url = 'https://stories.suite.example.org/cases/index-0' AND e.quote = '## Relay case'
  `);
  const { result: onBoundPath } = await deliver("relay", "stories.suite.example.org", [supportPage], [
    ["q1", 0, "Harbor uses Relay. Routes requests."],
    ["q2", 0, "Cedar uses Beacon. Enriches contacts."],
    ["case-1", 0, "Cedar uses Beacon."],
  ], [events[1]]);
  assert.deepEqual(onBoundPath.rejected.map(({ key }) => key), ["fact-2", "event-1"]);
  assert.deepEqual((await writer.query(`
    SELECT c.product_id, o.value->>'text' AS value FROM kb.claim c JOIN kb.observation o ON o.claim_id = c.id
    GROUP BY c.product_id, o.value ORDER BY c.product_id
  `)).rows, [{ product_id: "beacon", value: "Enriches contacts" }, { product_id: "relay", value: "Routes requests" }]);
});
