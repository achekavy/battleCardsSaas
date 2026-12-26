import assert from "node:assert/strict";
import test from "node:test";
import { seedCatalogTerms } from "../src/db/terms.mjs";
import { independentCases } from "../src/intake/events.mjs";
import { profileSnapshot } from "../src/profile/snapshot.mjs";
import { traceEvidence } from "../src/profile/trace.mjs";
import { lookupAlternative, lookupName, lookupUrl } from "../src/registry/lookup.mjs";
import { startTestPostgres } from "./helpers/postgres.mjs";
import { batches, deliverPreview, expected, pages, previewBatch, timeline } from "./helpers/preview.mjs";

const asOf = "2026-03-26";
const allFacts = (profile) => profile.sections.flatMap(({ facts }) => facts);

async function accept(kb, name, productId) {
  const delivery = await deliverPreview(kb, previewBatch(name, productId));
  assert.deepEqual(delivery.result.rejected, [], name);
  return delivery;
}

async function register(kb, name) {
  const { registry } = await accept(kb, name);
  assert.equal(registry.state, "registered", name);
  assert.equal(registry.products.length, 1, name);
  return registry.products[0].productId;
}

function assertFact(profile, key) {
  const proof = expected.proofs[key];
  const regions = proof.regions ?? [proof.region];
  const matching = allFacts(profile).filter((fact) => fact.predicate === proof.predicate
    && fact.evidence.some(({ url, quote }) => url === pages[proof.page].url && quote === proof.quote));
  assert.deepEqual(matching.map(({ conditions }) => conditions.region).sort(),
    regions.map((region) => region?.toLowerCase()).sort(), key);
  for (const fact of matching) {
    assert.deepEqual(fact.value, {
      type: "availability", state: proof.state, ...(proof.condition && { condition: proof.condition }),
    }, key);
    assert.equal(fact.subject.mode, proof.mode, key);
    assert.equal(fact.lastConfirmedAt, new Date(pages[proof.page].readAt).toISOString(), key);
    assert.deepEqual(fact.evidence.map(({ url, quote }) => ({ url, quote })), [
      { url: pages[proof.page].url, quote: proof.quote },
    ], key);
  }
}

async function assertEvent(kb, profiles, ids, story, { reprinted = false } = {}) {
  const event = profiles.A.events.find(({ customer }) => customer === story.customer);
  assert.ok(event, story.customer);
  assert.equal(event.kind, story.kind);
  assert.deepEqual(Object.fromEntries(event.participants.map(({ productId, role }) => [productId, role])),
    Object.fromEntries(Object.entries(story.participants).map(([key, role]) => [ids[key], role])));
  assert.equal(event.participants.length, Object.keys(story.participants).length);
  for (const key of Object.keys(story.participants)) {
    assert.deepEqual(profiles[key].events.filter(({ customer }) => customer === story.customer), [event]);
  }
  const traces = await Promise.all(event.evidenceIds.map((id) => traceEvidence(kb, id)));
  const [proof] = story.supports.map((key) => expected.proofs[key]);
  const urls = [pages[proof.page].url];
  if (reprinted) urls.push(pages["adacta-reprint"].url);
  assert.deepEqual(traces.map(({ url }) => url).sort(), urls.sort());
  assert.ok(traces.every(({ quote, stillOnPage }) => quote === proof.quote && stillOnPage));
  if (story.independentChoices) assert.equal(await independentCases(kb, event.eventId), story.independentChoices);
}

test("preview acceptance data links all six scenarios to local inputs and independent expectations", () => {
  for (const [key, page] of Object.entries(pages)) {
    assert.ok(new URL(page.url).hostname.endsWith(".example.com"), key);
    assert.ok(Number.isFinite(Date.parse(page.readAt)), key);
  }
  for (const [key, { lead, supports, conditions, forbidden }] of Object.entries(expected.pairs)) {
    assert.ok(lead.endsWith("?") && conditions.length && forbidden.length, key);
    assert.ok(supports.length >= expected.firstResult.minimumVerifiedArgumentsPerCard, key);
    for (const support of supports) {
      const proof = expected.proofs[support];
      assert.ok(pages[proof?.page]?.text.includes(proof.quote), support);
    }
  }
  const { firstResult, publicProfiles, snitcher, incomplete, concurrent, admission } = timeline;
  for (const [name, { product }] of Object.entries(batches)) previewBatch(name, product);
  const sequence = firstResult.batches.map(({ atMs }) => atMs);
  assert.deepEqual(sequence, [...new Set(sequence)].sort((a, b) => a - b));
  for (const name of [
    ...firstResult.batches.map(({ batch }) => batch), ...snitcher.arrivalOrders.flat(), snitcher.reverseSwitchBatch,
    ...incomplete.identifyBatches, ...incomplete.faultBatches, incomplete.knownFailureBatch, concurrent.concurrentPublicChange,
    ...admission.raceBatches,
  ]) {
    assert.ok(Object.hasOwn(batches, name), name);
  }
  assert.deepEqual(firstResult.thirdReleaseControls, [-1, 0, 1].map((offset) => ({
    elapsedMs: expected.firstResult.deadlineMs + offset, onTime: offset <= 0,
  })));
  assert.deepEqual(firstResult.releaseCheckpoints.map(({ product }) => product), expected.firstResult.firstProducts.slice(0, 2));
  for (const { product, atMs } of firstResult.releaseCheckpoints) {
    assert.ok(firstResult.batches.find(({ batch }) => batch === `facts-${product}`).atMs < atMs);
    assert.ok(atMs < expected.firstResult.deadlineMs);
  }
  assert.ok(firstResult.requestLatencyMs > 0 && firstResult.responseLatencyMs > 0 && firstResult.pollIntervalMs > 0);
  assert.ok(publicProfiles.disableSearchForReverse && publicProfiles.nightlyIncludes.includes("oneOff"));
  assert.equal(concurrent.probes.V, concurrent.probes.V_PRIME);
  assert.notEqual(concurrent.probes.V, concurrent.probes.V2);
  const markers = Object.values(expected.privateMarkers).flatMap(Object.values);
  assert.equal(new Set(markers).size, 20);
  for (const marker of markers) assert.ok(!JSON.stringify({ pages, batches }).includes(marker), marker);
  for (const variant of incomplete.variants) {
    assert.ok(expected.negative[variant]?.reason && expected.negative[variant]?.explanation, variant);
  }
  assert.ok(admission.restartWorker && admission.sameLinkAfterNight);
  assert.equal(new Date(admission.nextNightAt).getUTCHours(), 2);
  assert.equal(admission.raceDomains.length, 2);
  assert.equal(admission.immediateNewDomainStarts, 1);
});

test("real intake and snapshot retain distinct profiles, exact proofs and market conditions", async (t) => {
  const { pools } = await startTestPostgres(t);
  const kb = pools.kb_writer;
  await seedCatalogTerms(kb);
  const ids = {};
  const beforeRename = await register(kb, "identify-Dealfront");
  for (const key of timeline.publicProfiles.nightlyIncludes) ids[key] = await register(kb, `identify-${key}`);

  await t.test("an alias and former name resolve to the established IDs", async () => {
    assert.equal(ids.C, beforeRename);
    const { name, formerNames } = await profileSnapshot(kb, ids.C, asOf);
    assert.equal(name, expected.products.C.name);
    assert.deepEqual(formerNames, [expected.products.C.formerName]);
    const former = await lookupName(kb, expected.products.C.formerName);
    assert.deepEqual(former.candidates.map(({ productId }) => productId), [ids.C]);
    const { rows: [rename] } = await kb.query(
      "SELECT evidence_ids FROM kb.identity_decision WHERE kind = 'rename' AND product_ids[1] = $1", [ids.C],
    );
    assert.equal(rename.evidence_ids.length, 1);
    const trace = await traceEvidence(kb, rename.evidence_ids[0]);
    assert.equal(trace.quote, expected.proofs["C.former-name"].quote);
    assert.equal(trace.url, pages[expected.proofs["C.former-name"].page].url);
    assert.equal(await register(kb, "identify-alias"), ids.A);
    assert.deepEqual(await lookupUrl(kb, timeline.concurrent.alternateDomain), { state: "found", productId: ids.A });
  });

  await t.test("an on-topic quotation substituted from the wrong page breaks the positive check", async () => {
    const mutated = previewBatch("facts-A", ids.A);
    const key = "A.hubspot-manual";
    mutated.batch.events = [];
    mutated.batch.mentions = [];
    mutated.batch.evidence.find((item) => item.key === key).quote = expected.proofs["A.company-identification"].quote;
    const { result } = await deliverPreview(kb, mutated);
    assert.ok(result.rejected.some((item) => item.key === key && item.reason === "quote_not_found"));
    const profile = await profileSnapshot(kb, ids.A, asOf);
    assertFact(profile, "A.company-identification");
    assert.throws(() => assertFact(profile, key), { code: "ERR_ASSERTION" });
  });

  for (const key of ["A", "B", "C", "D", "E", "F"]) await accept(kb, `facts-${key}`, ids[key]);
  await accept(kb, "adacta-reprint", ids.B);
  await accept(kb, "reverse-switch", ids.C);
  const profiles = Object.fromEntries(await Promise.all(Object.entries(ids).map(async ([key, id]) => [
    key, await profileSnapshot(kb, id, asOf),
  ])));

  await t.test("the first three, fourth, reserve and reverse pair have their own accepted sources", () => {
    assert.equal(new Set(Object.values(ids)).size, timeline.publicProfiles.nightlyIncludes.length);
    for (const [key, profile] of Object.entries(profiles)) {
      assert.equal(profile.name, expected.products[key].name);
      assert.ok(profile.domains.includes(expected.products[key].url), key);
      assert.deepEqual(profile.sections.map(({ n }) => n), expected.quality.sections);
    }
    const claimProofs = new Set(Object.values(expected.pairs).flatMap(({ supports }) => supports)
      .filter((key) => expected.proofs[key].predicate));
    for (const key of claimProofs) assertFact(profiles[expected.proofs[key].product], key);
    const unqualifiedFacts = allFacts(profiles.D).filter(({ predicate }) => predicate === "feature.action");
    assert.equal(unqualifiedFacts.length, 5);
    assert.ok(unqualifiedFacts.every(({ conditions }) => conditions.region), "RB2B facts stay market-specific");
  });

  await t.test("one Adacta choice and two real switches retain roles from either side", async () => {
    await assertEvent(kb, profiles, ids, { ...expected.events.Adacta, customer: "Adacta" }, { reprinted: true });
    await assertEvent(kb, profiles, ids, { ...expected.events.Waylay, customer: "Waylay" });
    await assertEvent(kb, profiles, ids, expected.events.reverseSwitchControl);
    assert.equal(profiles.A.events.length, 3);
  });

  await t.test("mentions and failed inputs do not add product profiles", async () => {
    assert.equal(pages.blocked.httpStatus, 200);
    for (const batch of ["identify-blocked", "identify-unreachable", "identify-namesake"]) {
      const { registry } = await accept(kb, batch);
      assert.equal(registry.state, batch === "identify-namesake" ? "not_a_product" : "unreachable");
      assert.deepEqual(registry.products, []);
      assert.deepEqual(await lookupUrl(kb, batches[batch].target), { state: "unknown" });
    }
    for (const name of expected.negative.falseCandidates.names.slice(1)) {
      assert.deepEqual(await lookupName(kb, name), { state: "unknown" });
    }
    for (const kind of ["build", "status_quo"]) {
      assert.deepEqual(lookupAlternative(kind), { state: "alternative", kind });
    }
    const { rows } = await kb.query("SELECT id FROM kb.product");
    assert.deepEqual(rows.map(({ id }) => id).sort(), Object.values(ids).sort());
  });

  await t.test("a failed read, a lost quote, a contradiction and a proven closure stay distinct", async () => {
    await accept(kb, "known-site-failure", ids.A);
    const afterFailure = await profileSnapshot(kb, ids.A, asOf);
    assertFact(afterFailure, "A.hubspot-manual");
    assert.deepEqual(afterFailure.sections[3], profiles.A.sections[3]);

    await accept(kb, "missing-source", ids.A);
    const afterLoss = await profileSnapshot(kb, ids.A, asOf);
    assertFact(afterLoss, "A.hubspot-manual");
    const previous = afterLoss.sections[3].facts.find(({ predicate }) => predicate === "integration.action");
    const trace = await traceEvidence(kb, previous.evidence[0].evidenceId);
    assert.equal(trace.stillOnPage, false);
    assert.ok(afterLoss.sections[3].gaps.some(({ kind }) => kind === "not_found"));

    await accept(kb, timeline.concurrent.concurrentPublicChange, ids.A);
    const afterChange = await profileSnapshot(kb, ids.A, asOf);
    const current = afterChange.sections[3].facts.find(({ predicate }) => predicate === "integration.action");
    assert.equal(current.value.state, "excluded");
    assert.notEqual(current.versionId, previous.versionId);

    await accept(kb, "conflicting-source", ids.C);
    const afterConflict = await profileSnapshot(kb, ids.C, asOf);
    assert.equal(afterConflict.sections[2].conflicts.length, 1);
    assert.equal(afterConflict.sections[2].facts.length, 0);

    const closed = await register(kb, "identify-closed");
    await accept(kb, "close-product", closed);
    const { rows: [product] } = await kb.query("SELECT status, closed_at FROM kb.product WHERE id = $1", [closed]);
    assert.deepEqual(product, { status: "closed", closed_at: asOf });
  });
});

test("a fresh ambiguous site preserves both exact product paths and a reprint-first run keeps one choice", async (t) => {
  const { pools } = await startTestPostgres(t);
  const kb = pools.kb_writer;
  await seedCatalogTerms(kb);
  const { registry } = await accept(kb, "identify-ambiguous");
  assert.equal(registry.products.length, 2);
  const host = new URL(expected.products.A.url).hostname;
  const root = await lookupUrl(kb, host);
  assert.equal(root.state, "candidates");
  assert.deepEqual(root.candidates.flatMap(({ urls }) => urls).sort(), expected.negative.ambiguous.choices
    .map((key) => expected.products[key].url).sort());
  const ids = {};
  for (const key of expected.negative.ambiguous.choices) {
    const result = await lookupUrl(kb, expected.products[key].url);
    assert.equal(result.state, "found");
    ids[key] = result.productId;
  }
  assert.notEqual(ids.A, ids.API);
  assert.deepEqual(await lookupUrl(kb, new URL(expected.negative.ambiguous.selectedPath, expected.products.A.url).href),
    { state: "found", productId: ids.A });

  ids.B = await register(kb, "identify-B");
  const old = await register(kb, "identify-Dealfront");
  ids.C = await register(kb, "identify-C");
  assert.equal(old, ids.C);
  for (const name of timeline.snitcher.arrivalOrders[1]) await accept(kb, name, ids[batches[name].product]);
  const profiles = Object.fromEntries(await Promise.all(["A", "B", "C"].map(async (key) => [
    key, await profileSnapshot(kb, ids[key], asOf),
  ])));
  await assertEvent(kb, profiles, ids, { ...expected.events.Adacta, customer: "Adacta" }, { reprinted: true });
});
