import assert from "node:assert/strict";
import test from "node:test";
import { runCommand } from "../src/cli/profile.mjs";
import { withTransaction } from "../src/db/pool.mjs";
import { seedCatalogTerms } from "../src/db/terms.mjs";
import { acceptBatch } from "../src/intake/accept.mjs";
import { prepareEvidence, recordEvidence } from "../src/intake/evidence.mjs";
import { independentCases } from "../src/intake/events.mjs";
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
      { name: "Northstar Router", formerNames: [], urls: ["https://northstar.example.com/relay"], buyer: "sales operations teams", job: "route inbound leads", isMain: false },
      { name: "Relay API", formerNames: [], urls: ["https://northstar.example.com/api"], buyer: "", job: "", isMain: false },
    ],
  }],
  evidence: [draftEvidence("initialPlatform", "about"), draftEvidence("api", "about", fixturePages.api.text, fixturePages.api.url)],
  mentions: [],
};
const researchPages = ["price49", "features", "integration", "security", "implementation", "support"];
const researchDraft = {
  evidence: [
    draftEvidence("usAnnual49", "pricing"), draftEvidence("usMonthly65", "pricing"), draftEvidence("euAnnual55", "pricing"),
    draftEvidence("enterprise", "pricing"), draftEvidence("proExpiring", "pricing"),
    draftEvidence("pdfStarter"), draftEvidence("pdfPro"), draftEvidence("hubspotManual"), draftEvidence("hosting", "security"),
    draftEvidence("setup"), draftEvidence("chat"),
    // A forged quote: not on the page it names.
    draftEvidence("forged", "pricing", "US Starter — USD 9 per seat per month, billed annually.", url("usAnnual49")),
  ],
  claims: [
    draftClaim("usAnnual49", { section: 2, predicate: "plan.price", subject: { plan: "Starter" }, conditions: { region: "US", currency: "USD", billing: "annual" }, value: money(49) }),
    draftClaim("usMonthly65", { section: 2, predicate: "plan.price", subject: { plan: "Starter" }, conditions: { region: "US", currency: "USD", billing: "monthly" }, value: money(65) }),
    draftClaim("euAnnual55", { section: 2, predicate: "plan.price", subject: { plan: "Starter" }, conditions: { region: "EU", currency: "EUR", billing: "annual" }, value: money(55, "EUR") }),
    draftClaim("enterprise", { section: 2, predicate: "plan.price", subject: { plan: "Enterprise" }, value: { type: "closed_price" } }),
    draftClaim("proExpiring", { section: 2, predicate: "plan.price", subject: { plan: "Pro" }, conditions: { region: "US", currency: "USD", billing: "annual" }, value: money(99), effectiveTo: "2026-03-20" }),
    draftClaim("pdfStarter", { section: 3, predicate: "feature.action", subject: { plan: "Starter", capability: "PDF export", action: "export", mode: "automatic" }, value: availability("excluded") }),
    draftClaim("pdfPro", { section: 3, predicate: "feature.action", subject: { plan: "Pro", capability: "PDF export", action: "export", mode: "automatic" }, value: availability("yes") }),
    draftClaim("hubspotManual", { section: 4, predicate: "integration.action", subject: { plan: "Starter", system: "HubSpot", object: "contact", action: "send to", mode: "manual" }, value: availability("yes") }),
    draftClaim("hosting", { section: 5, predicate: "security.hosting", conditions: { region: "EU" }, value: text("Ireland") }),
    draftClaim("setup", { section: 6, predicate: "implementation.requirement", value: text("An account with administrator permissions") }),
    draftClaim("chat", { section: 7, predicate: "support.channel", subject: { plan: "Starter", channel: "chat" }, value: availability("yes") }),
    draftClaim("forged", { section: 2, predicate: "plan.price", subject: { plan: "Starter" }, conditions: { region: "US", currency: "USD", billing: "monthly" }, value: money(9), evidenceKeys: ["forged"], vendorWording: "US Starter — USD 9" }),
    draftClaim("wrong-billing", { section: 2, predicate: "plan.price", subject: { plan: "Starter" }, conditions: { region: "US", currency: "USD", billing: "monthly" }, value: money(49), evidenceKeys: ["usAnnual49"] }),
    draftClaim("wrong-action", { section: 4, predicate: "integration.action", subject: { plan: "Starter", system: "HubSpot", object: "company", action: "create in", mode: "automatic" }, value: availability("yes"), evidenceKeys: ["hubspotManual"] }),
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

async function identify(kb, page, name, vendor = name) {
  const fixture = fixtureBatch({ pageKeys: [page], evidenceKeys: [page] });
  const at = fixturePages[page].url;
  delete fixture.batch.productId;
  fixture.batch.evidence[0].materialType = "about";
  fixture.batch.identity = {
    vendor: { name: vendor, domain: new URL(at).hostname }, verdict: "one_product", evidenceKeys: [page],
    products: [{ name, formerNames: [], urls: [at], buyer: "", job: "", isMain: true }],
  };
  fixture.run.task = { taskId: fixture.batch.taskId, mode: "identify", target: { url: at } };
  const { registry, result } = await accept(kb, fixture);
  assert.deepEqual(result.rejected, [], page);
  assert.equal(registry.state, "registered");
  assert.equal(registry.products.length, 1);
  return registry.products[0].productId;
}

function matches(actual, expectedFields) {
  return Object.entries(expectedFields).every(([key, value]) => actual[key] === value);
}

function assertProofs(fact, keys) {
  const proof = ({ url, quote }) => `${url}\n${quote}`;
  const expectedProofs = keys.map((key) => proof({ url: url(key), quote: quote(key) }));
  assert.deepEqual(fact.evidence.map(proof).sort(), [...new Set(expectedProofs)].sort());
}

test("acceptance: the five Definition of Done items of the PRD on the control site", async (t) => {
  const { pools } = await startTestPostgres(t, { maxConnections: 6 });
  const kb = pools.kb_writer;
  const ops = pools.ops_worker;
  await seedCatalogTerms(kb);
  const time = clock("2026-03-01T10:05:00Z");
  const client = fixtureClient(time);
  let platform;
  let plans;
  const isStarterAnnual = ({ predicate, subject, conditions }) => predicate === "plan.price"
    && subject.plan === plans.Starter && matches(conditions, expected.dated.starterUsAnnual.conditions);

  await t.test("1. one site without a pair gives a profile with sources, gaps and unchecked questions in all nine sections", async () => {
    const added = await runCommand(["add", expected.standalone.target, "--live", "--max-fetches", "12"], {
      kb, ops, client, lookup, now: time.now, config: { model: "claude-test", maxTokens: 8192, tariff },
    });
    assert.equal(added.state, "profile");
    platform = added.snapshot.productId;
    const { rows } = await kb.query("SELECT id, name FROM kb.plan WHERE product_id = $1", [platform]);
    plans = Object.fromEntries(rows.map(({ id, name }) => [name, id]));
    assert.equal((await kb.query("SELECT count(*)::int AS n FROM kb.product")).rows[0].n, expected.standalone.profileCount + 1);
    // Paid calls on the simulation: identify, then research of the requested product, each with its usage record.
    // One new domain, one initial research: the API found on the same site gets none automatically.
    assert.deepEqual(client.calls, ["identify", "research"]);
    const { rows: usage } = await ops.query("SELECT record FROM ops.usage ORDER BY at");
    assert.deepEqual(usage.map(({ record }) => [record.searches, record.fetches]), [[0, 3], [0, 6]]);
    for (const { record } of usage) assert.ok(Math.abs(record.costUsd - 0.018) < 1e-9);
    assert.equal((await ops.query("SELECT count(*)::int AS n FROM ops.job WHERE status = 'queued'")).rows[0].n, 0);
    const research = added.steps.find(({ intake }) => intake?.rejected.length);
    assert.deepEqual(Object.fromEntries(research.intake.rejected.map(({ key, reason }) => [key, reason])), {
      forged: "quote_not_found", "c-forged": "missing_evidence", "c-label": "plan_not_supported",
      "c-wrong-billing": "billing_not_supported", "c-wrong-action": "subject_not_supported",
    });
    const snapshot = await profileSnapshot(kb, platform, expected.standalone.asOf);
    assert.deepEqual(snapshot.sections.map(({ n }) => n), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
    assert.deepEqual(snapshot.sections[0].facts.map(({ predicate, kind }) => [predicate, kind]), [
      ["product.buyer", "vendor_claim"], ["product.job", "vendor_claim"],
      ["product.name", "vendor_claim"], ["product.vendor", "vendor_claim"],
    ]);
    assert.equal(snapshot.sections[0].status.answered, 2);
    assert.equal(snapshot.sections[0].status.limited, 2);
    const facts = snapshot.sections.flatMap(({ facts: list }) => list);
    const counted = snapshot.sections.map(({ status, gaps, conflicts }) => {
      assert.equal(status.unchecked, gaps.filter(({ kind }) => kind === "unchecked").length);
      assert.equal(status.conflicts, conflicts.length);
      return [status.answered, status.limited, status.gaps, status.conflicts];
    });
    assert.deepEqual(counted, [
      [2, 2, 0, 0], [4, 1, 0, 0], [1, 1, 1, 0], [1, 0, 1, 0], [1, 0, 0, 0],
      [1, 0, 0, 0], [1, 0, 1, 0], [0, 0, 0, 0], [4 * facts.length, 0, 0, 0],
    ]);
    assert.equal(facts.filter(({ evidence }) => !evidence.length).length, expected.standalone.unsupportedAnswers);
    for (const fact of facts) {
      for (const evidence of fact.evidence) {
        const { trace } = await runCommand(["trace", evidence.evidenceId], { kb, now: time.now });
        assert.equal(trace.url, evidence.url);
        assert.equal(trace.quote, evidence.quote);
        assert.equal(trace.authorType, evidence.authorType);
        assert.equal(trace.materialType, evidence.materialType);
        assert.ok(trace.supports.some(({ claimId, versionId }) => claimId === fact.claimId && versionId === fact.versionId));
        assert.ok(trace.readings.some(({ readAt }) => readAt === fact.firstConfirmedAt));
        assert.ok(Object.values(fixturePages).some((page) => page.url === trace.url && page.text?.includes(trace.quote)), trace.url);
      }
    }
    for (const example of expected.standalone.sectionExamples) {
      const section = snapshot.sections[example.n - 1];
      if (example.status === "unchecked") {
        const { rows: [question] } = await kb.query("SELECT id FROM kb.question WHERE product_id = $1 AND predicate = $2", [platform, example.predicate]);
        assert.ok(section.gaps.some(({ questionId, kind }) => questionId === question.id && kind === "unchecked"));
        continue;
      }
      if (example.n === 9) {
        assert.deepEqual(section.status, { answered: 4 * facts.reduce((n, fact) => n + fact.evidence.length, 0), limited: 0, gaps: 0, conflicts: 0, unchecked: 0 });
        continue;
      }
      const expectedSubject = { ...example.subject };
      if (expectedSubject.plan) expectedSubject.plan = plans[expectedSubject.plan];
      if (expectedSubject.capability === "PDF export") expectedSubject.capability = "pdf-export";
      const fact = section.facts.find(({ predicate, subject, conditions }) => predicate === example.predicate
        && matches(subject, expectedSubject) && matches(conditions, example.conditions ?? {}));
      assert.ok(fact, `section ${example.n} ${example.predicate}: ${JSON.stringify(section.facts.map(({ subject, conditions }) => ({ subject, conditions })))}`);
      assert.deepEqual(fact.value, example.value);
      assertProofs(fact, example.evidence);
      assert.ok(section.status[example.status] > 0, `section ${example.n} ${example.status}`);
    }
    for (const gap of expected.standalone.gaps) {
      const found = snapshot.sections[gap.n - 1].gaps.find(({ kind, text }) => kind === gap.kind && text === gap.text);
      assert.ok(found, gap.text);
      assert.deepEqual(found.checked, gap.checked.map((page) => fixturePages[page].url));
    }
    const offline = await runCommand(["show", platform, "--as-of", expected.standalone.asOf], { kb });
    assert.equal(JSON.stringify(offline.snapshot), JSON.stringify(snapshot));
    assert.equal(client.calls.length, 2);
  });

  await t.test("2. the platform and its API stay apart; a second address and the old name lead to the platform; namesakes stay apart", async () => {
    const homonym = await identify(kb, "homonym", "Relay", "Evergreen Studio");
    const competitor = await identify(kb, "competitor", "Beam", "Lighthouse Tools");
    const rename = buildBatch({ productId: platform, pages: [fixturePages.rename], quotes: [{ key: "rename", page: 0, quote: quote("rename"), materialType: "news" }] });
    const prepared = await prepareEvidence(rename.batch, rename.run, { lookup, vendorHosts: ["northstar.example.com"] });
    await withTransaction(kb, async (tx) => {
      const recorded = await recordEvidence(tx, prepared);
      const evidence = [recorded.evidence.get("rename")];
      await renameProduct(tx, { productId: platform, formerName: "Northstar Router", newName: "Relay", effectiveFrom: "2026-02-28", evidence, runId: rename.batch.runId, decidedAt: "2026-03-02T00:00:00Z" });
      await bindAddress(tx, { productId: platform, url: "https://relay.example.org/", evidence, runId: rename.batch.runId, decidedAt: "2026-03-02T00:00:00Z" });
    });
    const products = { platform, homonym, competitor, api: (await lookupUrl(kb, "https://northstar.example.com/api")).productId };
    for (const { input, product, candidates } of expected.identity.lookup) {
      if (!input.startsWith("https://")) {
        const found = await lookupName(kb, input);
        if (product) assert.deepEqual(found.candidates.map(({ productId }) => productId), [products[product]], input);
        if (candidates) assert.deepEqual(found.candidates.map(({ productId }) => productId).sort(), candidates.map((key) => products[key]).sort(), input);
        continue;
      }
      const found = await lookupUrl(kb, input);
      if (product === null) assert.notEqual(found.state, "found", input);
      else if (product) assert.deepEqual(found, { state: "found", productId: products[product] }, input);
      else assert.deepEqual(found.candidates.map(({ productId }) => productId).sort(), candidates.map((key) => products[key]).sort(), input);
    }
    assert.ok(Object.values(products).every(Boolean));
    assert.equal(new Set(Object.values(products)).size, expected.identity.distinctProducts.length);
  });

  await t.test("3. two collectors, a repeat, a late reading and a one-plan update make no duplicates or false freshness", async () => {
    const support = await accept(kb, fixtureBatch({ productId: platform, pageKeys: ["support"], evidenceKeys: ["chat"], collector: expected.delivery.supportCollector,
      claims: [{ key: "chat", section: 7, predicate: "support.channel", subject: { plan: "Starter", channel: "chat" }, conditions: {}, value: { type: "availability", state: "yes" }, vendorWording: quote("chat"), kind: "rule", evidenceKeys: ["chat"] }] }));
    assert.deepEqual(support.result.changes, []);
    const price = (page, key, amount) => fixtureBatch({ productId: platform, pageKeys: [page], evidenceKeys: [key], collector: expected.delivery.pricingCollector,
      claims: [{ key: "p", section: 2, predicate: "plan.price", subject: { plan: "Starter" }, conditions: { region: "US", currency: "USD", billing: "annual" }, value: money(amount), vendorWording: quote(key), kind: "rule", evidenceKeys: [key] }] });
    const before = await profileSnapshot(kb, platform, "2026-03-01");
    const repeat = price("price49Repeat", "usAnnual49Repeat", 49);
    const deliveries = await Promise.all([accept(kb, repeat), accept(kb, repeat)]);
    assert.deepEqual(deliveries.map(({ repeated }) => repeated).sort(), [false, true]);
    assert.deepEqual(deliveries[0].result, deliveries[1].result);
    const updated = await accept(kb, price("price59", "usAnnual59", 59));
    assert.equal(updated.result.changes.filter(({ predicate, kind }) => predicate === "plan.price" && kind === "changed").length, 1);
    await accept(kb, price("price59Repeat", "usAnnual59Repeat", 59));
    const late = await accept(kb, price("priceLate", "usAnnual49Late", 49));
    assert.deepEqual(late.result.changes, []);
    const after = await profileSnapshot(kb, platform, "2026-03-05");
    const starter = (s) => s.sections[1].facts.filter(isStarterAnnual);
    assert.equal(starter(after).length, 1);
    assert.deepEqual(starter(after)[0].value, money(59));
    assert.equal(starter(after)[0].lastConfirmedAt, "2026-03-05T09:00:00.000Z");
    assertProofs(starter(after)[0], ["usAnnual59", "usAnnual59Repeat"]);
    const { trace } = await runCommand(["trace", starter(after)[0].evidence[0].evidenceId], { kb });
    assert.deepEqual(trace.readings.map(({ readAt }) => readAt), ["2026-03-04T09:00:00.000Z", "2026-03-05T09:00:00.000Z"]);
    const others = (s) => s.sections.flatMap(({ facts }) => facts).filter((fact) => !isStarterAnnual(fact));
    assert.deepEqual(others(after), others(before));
  });

  await t.test("4. regions, future and closed prices, an explicit absence, a non-mention and a resolved dispute, only what is provable on the date", async () => {
    for (const [page, key, amount, from] of [["priceFuture", "usAnnual69", 69, "2026-03-15"], ["priceConflict", "usAnnual79", 79, "2026-03-15"], ["priceCorrection", "correctedUsAnnual69", 69, "2026-03-15"]]) {
      const { result } = await accept(kb, fixtureBatch({ productId: platform, pageKeys: [page], evidenceKeys: [key],
        claims: [{ key: "p", section: 2, predicate: "plan.price", subject: { plan: "Starter" }, conditions: { region: "US", currency: "USD", billing: "annual" }, value: money(amount), vendorWording: quote(key), kind: "rule", evidenceKeys: [key], ...(from && { effectiveFrom: from }) }] }));
      assert.deepEqual(result.rejected, [], page);
      if (page === "priceFuture") await accept(kb, fixtureBatch({ productId: platform, pageKeys: ["priceMissing"] }));
    }
    const at = async (asOf) => profileSnapshot(kb, platform, asOf);
    for (const asOf of ["2026-03-04", "2026-03-08", "2026-03-14", "2026-03-15", "2026-03-16", "2026-03-17", "2026-03-18", "2026-03-20", "2026-03-21"]) {
      const want = expected.dated.snapshots.find((item) => item.asOf === asOf);
      const s = await at(asOf);
      const { facts, conflicts, gaps } = s.sections[1];
      const starter = facts.find(isStarterAnnual);
      assert.deepEqual(starter?.value ?? null, want.starterUsAnnual === null ? null : money(want.starterUsAnnual), asOf);
      if (starter) {
        assertProofs(starter, want.evidence);
        assert.equal(starter.firstConfirmedAt, new Date(want.firstConfirmedAt).toISOString(), asOf);
        assert.equal(starter.lastConfirmedAt, new Date(want.lastConfirmedAt).toISOString(), asOf);
      }
      const pro = facts.find(({ subject }) => subject.plan === plans.Pro);
      assert.equal(pro?.value.amount ?? null, want.proRate, asOf);
      assert.equal(conflicts.length, Number(want.conflict), asOf);
      if (want.needsNewEvidence) assert.ok(gaps.some(({ kind, checked, text }) => kind === "not_found"
        && checked.includes(fixturePages.priceMissing.url) && text.includes("another source")), asOf);
      if (want.conflict) {
        const { rows } = await kb.query(`
          SELECT DISTINCT e.id, s.url, e.quote FROM kb.observation o JOIN kb.evidence e ON e.id = o.evidence_id
          JOIN kb.source s ON s.id = e.source_id WHERE o.version_id = ANY($1) AND o.recorded_at < $2
        `, [conflicts[0].versionIds, `${asOf}T23:59:59.999Z`]);
        assertProofs({ evidence: rows }, want.disputedEvidence);
      }
    }
    const s = await at("2026-03-18");
    for (const rate of expected.dated.otherRates) {
      const fact = s.sections[1].facts.find(({ subject, conditions }) => subject.plan === plans[rate.plan] && matches(conditions, rate.conditions));
      assert.deepEqual(fact?.value, rate.value);
      assertProofs(fact, rate.evidence);
      assert.equal(fact.effectiveTo, rate.effectiveTo);
    }
    const pdf = s.sections[2].facts.filter(({ predicate }) => predicate === "feature.action");
    assert.deepEqual(pdf.map(({ value }) => value.state).sort(), ["excluded", "yes"]);
    // Enterprise is not mentioned: an open question, not an exclusion.
    assert.ok(s.sections[2].gaps.some(({ text: said }) => said === "PDF export is not mentioned for Enterprise."));
  });

  await t.test("5. Adacta chose and Waylay switched; one case from both sides counts once; its outcome is not a promise", async () => {
    const snitcher = await identify(kb, "snitcher", "Snitcher");
    const leadfeeder = await identify(kb, "leadfeeder", "Leadfeeder");
    const [adacta, waylay] = expected.customers.events;
    const events = (keys) => [
      { key: "adacta", customer: { name: "Adacta" }, kind: "chose", participants: adacta.participants, confirmation: "vendor_case", reason: adacta.reason, evidenceKeys: [keys[0], "adactaReason"].filter(Boolean) },
      { key: "waylay", customer: { name: "Waylay" }, kind: "switched", participants: waylay.participants, confirmation: "vendor_case", reason: waylay.reason, outcome: waylay.outcome, period: waylay.period, evidenceKeys: [keys[1], "waylayReason", "waylayOutcome"] },
    ];
    const side = (productId, pageKeys, keys, extra) => {
      const batch = fixtureBatch({ productId, pageKeys, evidenceKeys: [...keys, ...extra] });
      for (const item of batch.batch.evidence) item.materialType = "case_study";
      batch.batch.events = events(keys);
      if (!extra.length) {
        for (const event of batch.batch.events) event.evidenceKeys = [event.evidenceKeys[0]];
      }
      return batch;
    };
    const first = await accept(kb, side(snitcher, ["adacta", "waylay"], ["adacta", "waylay"], ["adactaReason", "waylayReason", "waylayOutcome"]));
    assert.deepEqual(first.result.rejected, []);
    assert.equal(first.result.accepted.events, 2);
    const before = await profileSnapshot(kb, snitcher, "2026-03-10");
    const considering = before.events.find(({ customer }) => customer === "Adacta");
    assert.deepEqual(considering.participants.find(({ name }) => name === "Lead Forensics"), { name: "Lead Forensics", role: "considered" });
    const mirror = side(leadfeeder, ["adactaMirror", "waylayMirror"], ["adactaMirror", "waylayMirror"], []);
    for (const event of mirror.batch.events) {
      delete event.reason;
      delete event.outcome;
    }
    for (const item of mirror.batch.evidence.filter(({ key }) => key.endsWith("Mirror"))) item.authorType = "customer";
    const second = await accept(kb, mirror);
    assert.deepEqual(second.result.rejected, []);
    assert.deepEqual(second.result.changes, []);
    assert.equal(second.result.accepted.events, 0);
    const forensics = await identify(kb, "leadforensics", "Lead Forensics");
    const registered = await profileSnapshot(kb, snitcher, "2026-03-20");
    assert.deepEqual(registered.events.find(({ customer }) => customer === "Adacta").participants
      .find(({ name }) => name === "Lead Forensics"), { name: "Lead Forensics", role: "considered" });

    const withAddress = fixtureBatch({ productId: snitcher, pageKeys: ["adacta"], evidenceKeys: ["adacta"] });
    const address = fixturePages.leadforensics.url;
    const explicitLink = `[Lead Forensics](${address})`;
    const [caseEvidence] = withAddress.batch.evidence;
    caseEvidence.quote = caseEvidence.quote.replace("Lead Forensics", explicitLink);
    caseEvidence.materialType = "case_study";
    withAddress.batch.pages[0].text = withAddress.batch.pages[0].text.replace("Lead Forensics", explicitLink);
    const [sameCase] = events(["adacta"]);
    withAddress.batch.events = [{
      ...sameCase, evidenceKeys: ["adacta"],
      participants: sameCase.participants.map((side) => side.name === "Lead Forensics" ? { ...side, domain: address } : side),
    }];
    const replay = await accept(kb, withAddress);
    assert.deepEqual(replay.result.rejected, []);
    assert.equal(replay.result.accepted.events, 0);
    const s = await profileSnapshot(kb, snitcher, "2026-03-20");
    const otherSide = await profileSnapshot(kb, leadfeeder, "2026-03-20");
    assert.deepEqual(otherSide.events, s.events);
    assert.equal(s.events.length, expected.customers.eventCount);
    const kinds = Object.fromEntries(s.events.map(({ customer, kind }) => [customer, kind]));
    assert.deepEqual(kinds, { Adacta: "chose", Waylay: "switched" });
    const switched = s.events.find(({ customer }) => customer === "Waylay");
    assert.deepEqual(switched.participants.map(({ name, role }) => [role, name]), [["from", "Leadfeeder"], ["to", "Snitcher"]]);
    for (const event of s.events) {
      const { rows } = await kb.query(`
        SELECT s.url FROM kb.event_evidence ev JOIN kb.evidence e ON e.id = ev.evidence_id
        JOIN kb.source s ON s.id = e.source_id WHERE ev.event_id = $1
      `, [event.eventId]);
      const fixture = expected.customers.events.find(({ customer }) => customer === event.customer);
      const productIds = { Snitcher: snitcher, Leadfeeder: leadfeeder, "Lead Forensics": forensics };
      assert.deepEqual(event.participants.map((participant) => JSON.stringify(participant)).sort(),
        fixture.participants.map(({ name, role }) => JSON.stringify({ productId: productIds[name], name, role })).sort());
      assert.deepEqual([...new Set(rows.map(({ url }) => url))].sort(), [...new Set(fixture.evidence.map(url))].sort());
      assert.equal(await independentCases(kb, event.eventId), fixture.independentCases);
    }
    // The outcome belongs to Waylay's event only; no section 8 fact turns it into a promise.
    const { rows } = await kb.query("SELECT customer, outcome FROM kb.customer_event WHERE outcome IS NOT NULL");
    assert.deepEqual(rows, [{ customer: "Waylay", outcome: waylay.outcome }]);
    assert.equal(s.sections[7].facts.length, 0);
  });
});
