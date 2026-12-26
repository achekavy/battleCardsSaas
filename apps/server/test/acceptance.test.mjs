import assert from "node:assert/strict";
import test from "node:test";
import { runCommand } from "../src/cli/profile.mjs";
import { withTransaction } from "../src/db/pool.mjs";
import { seedCatalogTerms } from "../src/db/terms.mjs";
import { acceptBatch } from "../src/intake/accept.mjs";
import { prepareEvidence, recordEvidence } from "../src/intake/evidence.mjs";
import { profileSnapshot } from "../src/profile/snapshot.mjs";
import { bindAddress, renameProduct } from "../src/registry/history.mjs";
import { lookupName, lookupUrl } from "../src/registry/lookup.mjs";
import { startTestPostgres } from "./helpers/postgres.mjs";
import { buildBatch, expected, fixtureBatch, fixturePages } from "./helpers/intake.mjs";

const lookup = async () => [{ address: "93.184.216.34", family: 4 }];
const tariff = { effectiveOn: "2026-01-01", inputUsdPerMillion: 3, outputUsdPerMillion: 15, cacheReadUsdPerMillion: 0.3, cacheWriteUsdPerMillion: 3.75, searchUsdPerThousand: 10 };
const blankSubject = { plan: "", module: "", capability: "", system: "", object: "", action: "", mode: "", method: "", meter: "", document: "", channel: "" };
const blankConditions = { region: "", customerType: "", billing: "", currency: "", volume: "" };
const quote = (key) => expected.evidence[key]?.quote;
const url = (key) => fixturePages[expected.evidence[key].page].url;

function draftEvidence(key, materialType = "docs", text = quote(key), at = url(key)) {
  return { key, url: at, locator: "", quote: text, authorType: "vendor", materialType, publishedAt: "" };
}
function draftClaim(key, { section, predicate, subject = {}, conditions = {}, value, kind = "rule", evidenceKeys = [key], ...rest }) {
  return {
    key: `c-${key}`, claimId: "", section, predicate, subject: { ...blankSubject, ...subject }, conditions: { ...blankConditions, ...conditions },
    value, vendorWording: quote(evidenceKeys[0]) ?? "", kind, effectiveFrom: "", effectiveTo: "", evidenceKeys, limitations: "", ...rest,
  };
}
const money = (amount, currency = "USD") => ({ type: "money", amount, currency, unit: "seat", period: "month" });
const availability = (state) => ({ type: "availability", state, condition: "" });
const text = (value) => ({ type: "text", text: value });

// The collector's answers for the control site: identify reads the product pages, research the docs.
const identifyDraft = {
  identity: [{
    vendor: { name: "Northstar Software", domain: "northstar.example.com" }, verdict: "several_products", evidenceKeys: ["initialPlatform", "api"],
    products: [
      { name: "Northstar Router", formerNames: [], urls: ["https://northstar.example.com/relay"], buyer: "", job: "", isMain: false },
      { name: "Relay API", formerNames: [], urls: ["https://northstar.example.com/api"], buyer: "", job: "", isMain: false },
    ],
  }],
  evidence: [draftEvidence("initialPlatform", "about"), draftEvidence("api", "about", fixturePages.api.text, fixturePages.api.url)],
  mentions: [],
};
const researchPages = ["price49", "features", "integration", "security", "implementation", "support"];
const researchDraft = {
  evidence: [
    draftEvidence("usAnnual49", "pricing"), draftEvidence("euAnnual55", "pricing"), draftEvidence("enterprise", "pricing"),
    draftEvidence("pdfStarter"), draftEvidence("pdfPro"), draftEvidence("hubspotManual"), draftEvidence("hosting", "security"),
    draftEvidence("setup"), draftEvidence("chat"),
    // A forged quote: not on the page it names.
    draftEvidence("forged", "pricing", "US Starter — USD 9 per seat per month, billed annually.", url("usAnnual49")),
  ],
  claims: [
    draftClaim("usAnnual49", { section: 2, predicate: "plan.price", subject: { plan: "Starter" }, conditions: { region: "US", currency: "USD", billing: "annual" }, value: money(49) }),
    draftClaim("euAnnual55", { section: 2, predicate: "plan.price", subject: { plan: "Starter" }, conditions: { region: "EU", currency: "EUR", billing: "annual" }, value: money(55, "EUR") }),
    draftClaim("enterprise", { section: 2, predicate: "plan.price", subject: { plan: "Enterprise" }, value: { type: "closed_price" } }),
    draftClaim("pdfStarter", { section: 3, predicate: "feature.action", subject: { plan: "Starter", capability: "PDF export", action: "export", mode: "automatic" }, value: availability("excluded") }),
    draftClaim("pdfPro", { section: 3, predicate: "feature.action", subject: { plan: "Pro", capability: "PDF export", action: "export", mode: "automatic" }, value: availability("yes") }),
    draftClaim("hubspotManual", { section: 4, predicate: "integration.action", subject: { plan: "Starter", system: "HubSpot", object: "contact", action: "send to", mode: "manual" }, value: availability("yes") }),
    draftClaim("hosting", { section: 5, predicate: "security.hosting", conditions: { region: "EU" }, value: text("Ireland") }),
    draftClaim("setup", { section: 6, predicate: "implementation.requirement", value: text("An account with administrator permissions") }),
    draftClaim("chat", { section: 7, predicate: "support.channel", subject: { plan: "Starter", channel: "chat" }, value: availability("yes") }),
    draftClaim("forged", { section: 2, predicate: "plan.price", subject: { plan: "Starter" }, conditions: { region: "US", currency: "USD", billing: "monthly" }, value: money(9), evidenceKeys: ["forged"], vendorWording: "US Starter — USD 9" }),
    // A label from a deal, not from the page.
    draftClaim("label", { section: 2, predicate: "plan.price", subject: { plan: "Acme renewal tier" }, conditions: { region: "US", currency: "USD", billing: "annual" }, value: money(49), evidenceKeys: ["usAnnual49"] }),
  ],
  events: [],
  gaps: [
    ...expected.standalone.gaps.filter(({ kind }) => kind === "not_found").map((item, index) => ({
      key: `gap-${index}`, section: item.n, predicate: item.predicate, subject: { ...blankSubject, ...item.subject, ...(item.subject?.system && { system: "HubSpot" }), ...(item.subject?.action && { action: item.subject.action === "create-in" ? "create in" : item.subject.action }) },
      conditions: blankConditions, kind: "not_found", text: item.text, checked: item.checked.map((page) => fixturePages[page].url), evidenceKeys: [],
    })),
    { key: "gap-enterprise-pdf", section: 3, predicate: "feature.action", subject: { ...blankSubject, plan: "Enterprise", capability: "PDF export", action: "export", mode: "automatic" },
      conditions: blankConditions, kind: "not_found", text: "PDF export is not mentioned for Enterprise.", checked: [fixturePages.features.url], evidenceKeys: [] },
  ],
  mentions: [],
};

function fixtureClient(time) {
  const client = { calls: [], requests: [], messages: {} };
  client.messages.create = async (request) => {
    const input = JSON.parse(request.messages[0].content);
    client.calls.push(input.mode);
    client.requests.push(JSON.stringify(request));
    // Each new product gets its own research; the API product has no pages in this control set.
    const api = input.mode !== "identify" && input.product.name === "Relay API";
    const keys = input.mode === "identify" ? ["home", "platform", "api"] : api ? [] : researchPages;
    const draft = input.mode === "identify" ? identifyDraft : api ? { evidence: [], claims: [], events: [], gaps: [], mentions: [] } : researchDraft;
    const content = keys.flatMap((key, index) => [
      { type: "server_tool_use", id: `${input.mode}-${index}`, name: "web_fetch", caller: { type: "direct" }, input: { url: fixturePages[key].url } },
      { type: "web_fetch_tool_result", tool_use_id: `${input.mode}-${index}`, content: {
        type: "web_fetch_result", url: fixturePages[key].url, retrieved_at: time.now().toISOString(),
        content: { type: "document", title: key, citations: null, source: { type: "text", media_type: "text/plain", data: fixturePages[key].text } },
      } },
    ]);
    content.push({ type: "text", text: JSON.stringify(draft) });
    return {
      id: `msg-${client.calls.length}`, type: "message", role: "assistant", model: request.model, content, stop_reason: "end_turn", stop_sequence: null,
      usage: { input_tokens: 2000, output_tokens: 800, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, server_tool_use: { web_search_requests: 0, web_fetch_requests: keys.length } },
    };
  };
  return client;
}

function clock(start) {
  let at = Date.parse(start);
  return { now: () => new Date(at += 100) };
}

const accept = (writer, { batch, run }) => acceptBatch(writer, batch, run, {
  lookup, now: () => new Date(Date.parse(batch.pages.at(-1)?.readAt ?? batch.attempts.at(-1).finishedAt) + 120_000),
});

test("acceptance: the five Definition of Done items of the PRD on the control site", async (t) => {
  const { pools } = await startTestPostgres(t, { maxConnections: 6 });
  const kb = pools.kb_writer;
  const ops = pools.ops_worker;
  await seedCatalogTerms(kb);
  const time = clock("2026-03-01T10:05:00Z");
  const client = fixtureClient(time);
  let platform;
  let snapshot;

  await t.test("1. one site without a pair gives a profile with sources, gaps and unchecked questions in all nine sections", async () => {
    const added = await runCommand(["add", expected.standalone.target, "--live", "--max-fetches", "12"], {
      kb, ops, client, lookup, now: time.now, config: { model: "claude-test", maxTokens: 8192, tariff },
    });
    assert.equal(added.state, "profile");
    platform = added.snapshot.productId;
    assert.equal((await kb.query("SELECT count(*)::int AS n FROM kb.product")).rows[0].n, expected.standalone.profileCount + 1);
    // Paid calls on the simulation: identify, then research of the requested product, each with its usage record.
    // One new domain, one initial research: the API found on the same site gets none automatically.
    assert.deepEqual(client.calls, ["identify", "research"]);
    assert.equal((await ops.query("SELECT count(*)::int AS n FROM ops.usage")).rows[0].n, 2);
    assert.equal((await ops.query("SELECT count(*)::int AS n FROM ops.job WHERE status = 'queued'")).rows[0].n, 0);
    const research = added.steps.find(({ intake }) => intake?.rejected.length);
    assert.deepEqual(Object.fromEntries(research.intake.rejected.map(({ key, reason }) => [key, reason])), {
      forged: "quote_not_found", "c-forged": "missing_evidence", "c-label": "plan_not_supported",
    });
    snapshot = await profileSnapshot(kb, platform, expected.standalone.asOf);
    assert.deepEqual(snapshot.sections.map(({ n }) => n), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
    const facts = snapshot.sections.flatMap(({ facts: list }) => list);
    // Every answer opens its evidence: URL and the exact quote.
    assert.equal(facts.filter(({ evidence }) => !evidence.length || evidence.some(({ url: at, quote: q }) => !at || !q)).length, expected.standalone.unsupportedAnswers);
    for (const example of expected.standalone.sectionExamples) {
      const section = snapshot.sections[example.n - 1];
      if (example.status === "unchecked") {
        assert.ok(section.gaps.some(({ kind }) => kind === "unchecked"), `section ${example.n}`);
        assert.ok(section.status.unchecked > 0);
        continue;
      }
      if (example.n === 9) {
        assert.ok(section.status.answered > 0);
        continue;
      }
      const fact = section.facts.find(({ predicate, value }) => predicate === example.predicate
        && JSON.stringify(value).includes(JSON.stringify(example.value).slice(1, -1).split(",")[1] ?? ""));
      assert.ok(fact, `section ${example.n} ${example.predicate}`);
      assert.deepEqual(fact.value.type, example.value.type);
      assert.ok(fact.evidence.some(({ quote: q }) => example.evidence.map(quote).includes(q)), `section ${example.n} evidence`);
      assert.ok(section.status[example.status] > 0, `section ${example.n} ${example.status}`);
    }
    for (const gap of expected.standalone.gaps) {
      assert.ok(snapshot.sections[gap.n - 1].gaps.some(({ kind, text: said }) => kind === gap.kind && (gap.kind === "unchecked" || said === gap.text)), gap.text);
    }
    // The same snapshot offline: nothing in it needs the network.
    assert.equal(JSON.stringify(await profileSnapshot(kb, platform, expected.standalone.asOf)), JSON.stringify(snapshot));
    assert.equal(expected.standalone.sameSnapshotOffline, true);
  });

  await t.test("2. the platform and its API stay apart; a second address and the old name lead to the platform; namesakes stay apart", async () => {
    for (const [page, key, name, at, vendor, domain] of [
      ["homonym", "homonym", "Relay", "https://evergreen.example.net/relay", "Evergreen Studio", "evergreen.example.net"],
      ["competitor", "competitor", "Beam", "https://lighthouse.example.org/beam", "Lighthouse Tools", "lighthouse.example.org"],
    ]) {
      const batch = fixtureBatch({ productId: undefined, pageKeys: [page], evidenceKeys: [key] });
      delete batch.batch.productId;
      batch.batch.evidence[0].materialType = "about";
      batch.batch.identity = { vendor: { name: vendor, domain }, verdict: "one_product", evidenceKeys: [key],
        products: [{ name, formerNames: [], urls: [at], buyer: "", job: "", isMain: true }] };
      batch.run.task = { taskId: batch.batch.taskId, mode: "identify", target: { url: at } };
      assert.equal((await accept(kb, batch)).registry.state, "registered");
    }
    const rename = buildBatch({ productId: platform, pages: [fixturePages.rename], quotes: [{ key: "rename", page: 0, quote: quote("rename"), materialType: "news" }] });
    const prepared = await prepareEvidence(rename.batch, rename.run, { lookup, vendorHosts: ["northstar.example.com"] });
    await withTransaction(kb, async (tx) => {
      const recorded = await recordEvidence(tx, prepared);
      const evidence = [recorded.evidence.get("rename")];
      await renameProduct(tx, { productId: platform, formerName: "Northstar Router", newName: "Relay", effectiveFrom: "2026-02-28", evidence, runId: rename.batch.runId, decidedAt: "2026-03-02T00:00:00Z" });
      await bindAddress(tx, { productId: platform, url: "https://relay.example.org/", evidence, runId: rename.batch.runId, decidedAt: "2026-03-02T00:00:00Z" });
    });
    const products = { platform, api: (await lookupUrl(kb, "https://northstar.example.com/api")).productId };
    for (const { input, product, candidates } of expected.identity.lookup) {
      if (!input.startsWith("https://")) {
        const found = await lookupName(kb, input);
        if (product) assert.deepEqual(found.candidates.map(({ productId }) => productId), [products[product]], input);
        if (candidates) assert.equal(found.candidates.length, candidates.length, input);
        continue;
      }
      const found = await lookupUrl(kb, input);
      if (product === null) assert.notEqual(found.state, "found", input);
      else if (product) assert.deepEqual(found, { state: "found", productId: products[product] }, input);
      else assert.deepEqual(found.candidates.map(({ productId }) => productId).sort(), candidates.map((key) => products[key]).sort(), input);
    }
    assert.equal(new Set(Object.values(products)).size, 2);
  });

  await t.test("3. two collectors, a repeat, a late reading and a one-plan update make no duplicates or false freshness", async () => {
    const support = await accept(kb, fixtureBatch({ productId: platform, pageKeys: ["support"], evidenceKeys: ["chat"], collector: expected.delivery.supportCollector,
      claims: [{ key: "chat", section: 7, predicate: "support.channel", subject: { plan: "Starter", channel: "chat" }, conditions: {}, value: { type: "availability", state: "yes" }, vendorWording: quote("chat"), kind: "rule", evidenceKeys: ["chat"] }] }));
    assert.deepEqual(support.result.changes, []);
    const price = (page, key, amount) => fixtureBatch({ productId: platform, pageKeys: [page], evidenceKeys: [key], collector: expected.delivery.pricingCollector,
      claims: [{ key: "p", section: 2, predicate: "plan.price", subject: { plan: "Starter" }, conditions: { region: "US", currency: "USD", billing: "annual" }, value: money(amount), vendorWording: quote(key), kind: "rule", evidenceKeys: [key] }] });
    const before = await profileSnapshot(kb, platform, "2026-03-05");
    const repeat = price("price49Repeat", "usAnnual49Repeat", 49);
    await accept(kb, repeat);
    const twice = await accept(kb, repeat);
    assert.equal(twice.repeated, true);
    const late = await accept(kb, price("priceLate", "usAnnual49Late", 49));
    assert.deepEqual(late.result.changes, []);
    const after = await profileSnapshot(kb, platform, "2026-03-05");
    const starter = (s) => s.sections[1].facts.filter(({ conditions }) => conditions.region === "us" && conditions.billing === "annual");
    assert.equal(starter(after).length, 1);
    assert.equal(starter(after)[0].lastConfirmedAt, "2026-03-02T09:00:00.000Z");
    // Support and the other plans are untouched by the price readings.
    const others = (s) => JSON.stringify(s.sections.filter(({ n }) => n !== 2 && n !== 9).map(({ facts }) => facts));
    assert.equal(others(after), others(before));
  });

  await t.test("4. regions, future and closed prices, an explicit absence, a non-mention and a resolved dispute, only what is provable on the date", async () => {
    for (const [page, key, amount, from] of [["price59", "usAnnual59", 59], ["priceFuture", "usAnnual69", 69, "2026-03-15"], ["priceConflict", "usAnnual79", 79, "2026-03-15"], ["priceCorrection", "correctedUsAnnual69", 69, "2026-03-15"]]) {
      const { result } = await accept(kb, fixtureBatch({ productId: platform, pageKeys: [page], evidenceKeys: [key],
        claims: [{ key: "p", section: 2, predicate: "plan.price", subject: { plan: "Starter" }, conditions: { region: "US", currency: "USD", billing: "annual" }, value: money(amount), vendorWording: quote(key), kind: "rule", evidenceKeys: [key], ...(from && { effectiveFrom: from }) }] }));
      assert.deepEqual(result.rejected, [], page);
    }
    const at = async (asOf) => profileSnapshot(kb, platform, asOf);
    const us = (s) => s.sections[1].facts.find(({ conditions }) => conditions.region === "us" && conditions.billing === "annual")?.value.amount ?? null;
    for (const asOf of ["2026-03-14", "2026-03-15", "2026-03-16", "2026-03-18"]) {
      const want = expected.dated.snapshots.find((item) => item.asOf === asOf);
      const s = await at(asOf);
      assert.equal(us(s), want.starterUsAnnual, asOf);
      assert.equal(s.sections[1].conflicts.length > 0, want.conflict, asOf);
    }
    const s = await at("2026-03-18");
    assert.ok(s.sections[1].facts.some(({ conditions }) => conditions.region === "eu"), "EU price beside US price");
    assert.ok(s.sections[1].facts.some(({ value }) => value.type === "closed_price"), "closed price");
    const pdf = s.sections[2].facts.filter(({ predicate }) => predicate === "feature.action");
    assert.deepEqual(pdf.map(({ value }) => value.state).sort(), ["excluded", "yes"]);
    // Enterprise is not mentioned: an open question, not an exclusion.
    assert.ok(s.sections[2].gaps.some(({ text: said }) => said === "PDF export is not mentioned for Enterprise."));
  });

  await t.test("5. Adacta chose and Waylay switched; one case from both sides counts once; its outcome is not a promise", async () => {
    await kb.query(`
      INSERT INTO kb.vendor (id, name, main_domain) VALUES ('v-sn', 'Snitcher', 'snitcher.example.com'), ('v-lf', 'Leadfeeder', 'leadfeeder.example.com');
      INSERT INTO kb.product (id, vendor_id, name) VALUES ('snitcher', 'v-sn', 'Snitcher'), ('leadfeeder', 'v-lf', 'Leadfeeder');
      INSERT INTO kb.product_name (product_id, name, valid_from, evidence_id) SELECT id, name, '2026-03-01', (SELECT id FROM kb.evidence LIMIT 1) FROM kb.product WHERE id IN ('snitcher', 'leadfeeder');
    `);
    const [adacta, waylay] = expected.customers.events;
    const events = (keys) => [
      { key: "adacta", customer: { name: "Adacta" }, kind: "chose", participants: adacta.participants, confirmation: "vendor_case", reason: adacta.reason, evidenceKeys: [keys[0], "adactaReason"].filter(Boolean) },
      { key: "waylay", customer: { name: "Waylay" }, kind: "switched", participants: waylay.participants, confirmation: "vendor_case", reason: waylay.reason, outcome: waylay.outcome, period: waylay.period, evidenceKeys: [keys[1], "waylayReason", "waylayOutcome"] },
    ];
    const side = (productId, pageKeys, keys, extra) => {
      const batch = fixtureBatch({ productId, pageKeys, evidenceKeys: [...keys, ...extra] });
      for (const item of batch.batch.evidence) item.materialType = "case_study";
      batch.batch.events = events(keys);
      return batch;
    };
    const first = await accept(kb, side("snitcher", ["adacta", "waylay"], ["adacta", "waylay"], ["adactaReason", "waylayReason", "waylayOutcome"]));
    assert.deepEqual(first.result.rejected, []);
    const mirror = side("leadfeeder", ["adactaMirror", "waylayMirror", "adacta", "waylay"], ["adactaMirror", "waylayMirror"], ["adactaReason", "waylayReason", "waylayOutcome"]);
    for (const item of mirror.batch.evidence.filter(({ key }) => key.endsWith("Mirror"))) item.authorType = "customer";
    await accept(kb, mirror);
    const s = await profileSnapshot(kb, "snitcher", "2026-03-20");
    assert.equal(s.events.length, expected.customers.eventCount);
    const kinds = Object.fromEntries(s.events.map(({ customer, kind }) => [customer, kind]));
    assert.deepEqual(kinds, { Adacta: "chose", Waylay: "switched" });
    const switched = s.events.find(({ customer }) => customer === "Waylay");
    assert.deepEqual(switched.participants.map(({ name, role }) => [role, name]), [["from", "Leadfeeder"], ["to", "Snitcher"]]);
    // The outcome belongs to Waylay's event only; no section 8 fact turns it into a promise.
    const { rows } = await kb.query("SELECT customer, outcome FROM kb.customer_event WHERE outcome IS NOT NULL");
    assert.deepEqual(rows, [{ customer: "Waylay", outcome: waylay.outcome }]);
    assert.equal(s.sections[7].facts.length, 0);
  });
});
