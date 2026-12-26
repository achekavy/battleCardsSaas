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
  assert.equal(matching.length, regions.length, `${key}: number of facts with the exact proof`);
  for (const region of regions) {
    const conditions = region ? { region: region.toLowerCase() } : {};
    const fact = matching.find(({ conditions }) => conditions.region === region?.toLowerCase());
    assert.ok(fact, `${key}: expected region ${region}`);
    assert.deepEqual(fact.conditions, conditions, key);
    assert.deepEqual(fact.subject, proof.subject, key);
    assert.deepEqual(fact.value, {
      type: "availability", state: proof.state, ...(proof.condition && { condition: proof.condition }),
    }, key);
    assert.equal(fact.lastConfirmedAt, new Date(pages[proof.page].readAt).toISOString(), key);
    assert.deepEqual(fact.evidence.map(({ url, quote }) => ({ url, quote })), [
      { url: pages[proof.page].url, quote: proof.quote },
    ], key);
  }
  return matching[0];
}

async function assertEvent(kb, profiles, ids, customer) {
  const story = expected.events[customer];
  const name = story.customer ?? customer;
  const event = profiles.A.events.find(({ customer }) => customer === name);
  assert.ok(event, name);
  assert.equal(event.kind, story.kind);
  assert.deepEqual(Object.fromEntries(event.participants.map(({ productId, role }) => [productId, role])),
    Object.fromEntries(Object.entries(story.participants).map(([key, role]) => [ids[key], role])));
  assert.equal(event.participants.length, Object.keys(story.participants).length);
  for (const key of Object.keys(story.participants)) {
    assert.deepEqual(profiles[key].events.filter(({ customer }) => customer === name), [event]);
  }
  const traces = await Promise.all(event.evidenceIds.map((id) => traceEvidence(kb, id)));
  assert.deepEqual(traces.map(({ url }) => url).sort(),
    story.supports.map((key) => pages[expected.proofs[key].page].url).sort());
  for (const key of story.supports) {
    const { page, quote } = expected.proofs[key];
    const trace = traces.find(({ url }) => url === pages[page].url);
    assert.equal(trace.quote, quote, key);
    assert.equal(trace.stillOnPage, true, key);
    assert.equal(trace.authorType, page === "adacta-reprint" ? "media" : "vendor", key);
  }
  if (story.independentChoices !== undefined) {
    assert.equal(await independentCases(kb, event.eventId), story.independentChoices);
  }
}

async function assertAttempt(kb, delivery, source, outcome) {
  const { rows } = await kb.query(`
    SELECT s.url, a.outcome FROM kb.check_attempt a JOIN kb.source s ON s.id = a.source_id
    WHERE a.batch_id = $1
  `, [delivery.result.batchId]);
  assert.deepEqual(rows, [{ url: source, outcome }]);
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
  for (const [name, { product, evidence = [], pages: pageKeys }] of Object.entries(batches)) {
    previewBatch(name, product);
    for (const { page, quote, key } of evidence) {
      assert.ok(pageKeys.includes(page) && pages[page]?.text.includes(quote), `${name}/${key}`);
    }
  }
  const sequence = firstResult.batches.map(({ atMs }) => atMs);
  assert.deepEqual(sequence, [...new Set(sequence)].sort((a, b) => a - b));
  for (const name of [
    ...firstResult.batches.map(({ batch }) => batch), ...snitcher.arrivalOrders.flat(), snitcher.reverseSwitchBatch,
    ...incomplete.identifyBatches, ...incomplete.faultBatches, ...incomplete.twoAlternativesBatches,
    ...incomplete.noComparisonsBatches, incomplete.knownFailureBatch, concurrent.concurrentPublicChange,
    ...admission.raceBatches,
  ]) {
    assert.ok(Object.hasOwn(batches, name), name);
  }
  assert.deepEqual(firstResult.thirdReleaseControls, [-1, 0, 1].map((offset) => ({
    elapsedMs: expected.firstResult.deadlineMs + offset, onTime: offset <= 0,
  })));
  assert.deepEqual(firstResult.releaseCheckpoints.map(({ product }) => product), expected.firstResult.firstProducts.slice(0, 2));
  const batchTimes = Object.fromEntries(firstResult.batches.map(({ batch, atMs }) => [batch, atMs]));
  for (const [index, { product, atMs }] of firstResult.releaseCheckpoints.entries()) {
    const nextProduct = expected.firstResult.firstProducts[index + 1];
    assert.ok(batchTimes[`facts-${product}`] < atMs && atMs < batchTimes[`facts-${nextProduct}`]);
    assert.ok(atMs < expected.firstResult.deadlineMs);
  }
  assert.ok(firstResult.requestLatencyMs > 0 && firstResult.responseLatencyMs > 0 && firstResult.pollIntervalMs > 0);
  assert.ok(publicProfiles.disableSearchForReverse && publicProfiles.nightlyIncludes.includes("oneOff"));
  assert.equal(concurrent.probes.V, concurrent.probes.V_PRIME);
  assert.notEqual(concurrent.probes.V, concurrent.probes.V2);
  for (const variant of incomplete.variants) {
    assert.ok(expected.negative[variant]?.reason && expected.negative[variant]?.explanation, variant);
  }
  assert.ok(admission.restartWorker && admission.sameLinkAfterNight);
  assert.equal(new Date(admission.nextNightAt).getUTCHours(), 2);
  assert.equal(admission.raceDomains.length, 2);
  assert.equal(admission.immediateNewDomainStarts, 1);
});

test("each private marker identifies one owner and deliberate contamination works in either direction", () => {
  const { privateMarkers, isolation } = expected;
  assert.deepEqual(Object.keys(privateMarkers).sort(),
    [...Object.keys(timeline.concurrent.companies), ...Object.keys(timeline.concurrent.probes)].sort());
  const markers = Object.values(privateMarkers).flatMap(Object.values);
  assert.equal(new Set(markers).size, markers.length);
  const findMarkers = (value) => {
    const text = JSON.stringify(value);
    return markers.filter((marker) => text.includes(marker)).sort();
  };
  for (const own of Object.values(privateMarkers)) {
    assert.deepEqual(Object.keys(own).sort(), ["context", "edit", "material", "reason"]);
    assert.ok(Object.values(own).every((marker) => typeof marker === "string" && marker.length > 0));
    assert.deepEqual(findMarkers(Object.values(own)), Object.values(own).sort());
  }
  assert.deepEqual(findMarkers({ pages, batches, timeline }), []);
  assert.deepEqual(isolation.deliberateForeignMarkers.map(({ owner, recipient }) => `${owner}:${recipient}`).sort(),
    ["V2:W_B", "V:W_A", "W_A:V", "W_B:V2"]);
  for (const { owner, recipient, field } of isolation.deliberateForeignMarkers) {
    const marker = privateMarkers[owner][field];
    const contents = Object.values(privateMarkers[recipient]);
    assert.ok(marker && !contents.includes(marker));
    assert.deepEqual(findMarkers([...contents, marker]), [...contents, marker].sort());
  }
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
    assert.deepEqual((await lookupName(kb, name)).candidates.map(({ productId }) => productId), [ids.C]);
    const { rows: [rename] } = await kb.query(
      "SELECT evidence_ids FROM kb.identity_decision WHERE kind = 'rename' AND product_ids[1] = $1", [ids.C],
    );
    assert.equal(rename.evidence_ids.length, 1);
    const trace = await traceEvidence(kb, rename.evidence_ids[0]);
    assert.equal(trace.quote, expected.proofs["C.former-name"].quote);
    assert.equal(trace.url, pages[expected.proofs["C.former-name"].page].url);
    assert.equal(trace.stillOnPage, true);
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
    assert.throws(() => assertFact(profile, key), {
      code: "ERR_ASSERTION", message: /^A\.hubspot-manual: number of facts with the exact proof/u,
    });
  });

  for (const name of timeline.snitcher.arrivalOrders[0]) await accept(kb, name, ids[batches[name].product]);
  for (const key of ["B", "C", "D", "E", "F"]) await accept(kb, `facts-${key}`, ids[key]);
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
      const identity = allFacts(profile).filter(({ predicate }) => ["product.buyer", "product.job"].includes(predicate));
      assert.deepEqual(Object.fromEntries(identity.map(({ predicate, value }) => [predicate, value.text])), {
        "product.buyer": key === "F" ? "sales teams working in HubSpot" : "B2B sales teams",
        "product.job": "identify visiting companies",
      }, key);
    }
    const claimProofs = new Set(Object.values(expected.pairs).flatMap(({ supports }) => supports)
      .filter((key) => expected.proofs[key].predicate));
    for (const key of claimProofs) assertFact(profiles[expected.proofs[key].product], key);
    const unqualifiedFacts = allFacts(profiles.D).filter(({ predicate }) => predicate === "feature.action");
    assert.equal(unqualifiedFacts.length, 5);
    assert.ok(unqualifiedFacts.every(({ conditions }) => conditions.region), "RB2B facts stay market-specific");
  });

  await t.test("choices, switches and an evaluation retain roles from either side", async () => {
    for (const customer of Object.keys(expected.events)) await assertEvent(kb, profiles, ids, customer);
    assert.equal(profiles.A.events.length, Object.keys(expected.events).length);
    const { rows } = await kb.query(`
      SELECT m.candidate_ids, s.url, e.quote, e.author_type, e.material_type
      FROM kb.mention m JOIN kb.evidence e ON e.id = ANY(m.evidence_ids)
      JOIN kb.source s ON s.id = e.source_id
      WHERE m.domain = $1
    `, [new URL(expected.products.A.url).hostname]);
    const proof = expected.proofs["E.comparison"];
    assert.deepEqual(rows, [{
      candidate_ids: [ids.A], url: pages[proof.page].url, quote: proof.quote,
      author_type: "vendor", material_type: "comparison",
    }]);
  });

  await t.test("mentions and failed inputs do not add product profiles", async () => {
    assert.equal(pages.blocked.httpStatus, expected.negative.blocked.httpStatus);
    for (const batch of ["identify-blocked", "identify-unreachable", "identify-namesake"]) {
      const delivery = await accept(kb, batch);
      const { registry } = delivery;
      assert.equal(registry.state, batch === "identify-namesake" ? "not_a_product" : "unreachable");
      assert.deepEqual(registry.products, []);
      assert.deepEqual(await lookupUrl(kb, batches[batch].target), { state: "unknown" });
      if (batch === "identify-blocked" || batch === "identify-unreachable") {
        const scenario = batch === "identify-blocked" ? "blocked" : "unreachableNew";
        await assertAttempt(kb, delivery, batches[batch].target, expected.negative[scenario].attemptOutcome);
      }
    }
    const { rows: mentions } = await kb.query("SELECT name, domain, status FROM kb.mention ORDER BY name");
    for (const name of expected.negative.falseCandidates.names) {
      const domain = name === "Leadfeeder" ? expected.negative.falseCandidates.namesakeDomain : null;
      assert.ok(mentions.some((mention) => mention.name === name && mention.domain === domain
        && mention.status === "unresolved"), name);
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
    const failedRead = await accept(kb, "known-site-failure", ids.A);
    await assertAttempt(kb, failedRead, pages["known-failure"].url, expected.negative.unreachableKnown.attemptOutcome);
    const afterFailure = await profileSnapshot(kb, ids.A, asOf);
    assertFact(afterFailure, "A.hubspot-manual");
    assert.deepEqual(afterFailure.sections[3], profiles.A.sections[3]);

    await accept(kb, "missing-source", ids.A);
    const afterLoss = await profileSnapshot(kb, ids.A, asOf);
    assertFact(afterLoss, "A.hubspot-manual");
    const previous = assertFact(afterLoss, "A.hubspot-manual");
    const trace = await traceEvidence(kb, previous.evidence[0].evidenceId);
    assert.equal(trace.stillOnPage, false);
    assert.ok(afterLoss.sections[3].gaps.some(({ kind }) => kind === "not_found"));

    await accept(kb, timeline.concurrent.concurrentPublicChange, ids.A);
    const afterChange = await profileSnapshot(kb, ids.A, asOf);
    const current = assertFact(afterChange, "A.stopped-manual-export");
    assert.equal(current.claimId, previous.claimId);
    assert.notEqual(current.versionId, previous.versionId);

    await accept(kb, "conflicting-source", ids.C);
    const afterConflict = await profileSnapshot(kb, ids.C, asOf);
    const { conflicts } = afterConflict.sections[2];
    assert.equal(conflicts.length, 1);
    assert.equal(afterConflict.sections[2].facts.length, 0);
    const exportFact = assertFact(profiles.C, "C.eu-export");
    assert.equal(conflicts[0].claimId, exportFact.claimId);
    const { rows: conflictProofs } = await kb.query(`
      SELECT DISTINCT s.url, e.quote FROM kb.observation o
      JOIN kb.evidence e ON e.id = o.evidence_id JOIN kb.source s ON s.id = e.source_id
      WHERE o.version_id = ANY($1) ORDER BY s.url
    `, [conflicts[0].versionIds]);
    assert.deepEqual(conflictProofs, ["C.csv-conflict", "C.eu-export"].map((key) => {
      const { page, quote } = expected.proofs[key];
      return { url: pages[page].url, quote };
    }));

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
  const api = await profileSnapshot(kb, ids.API, asOf);
  assert.equal(api.name, expected.products.API.name);
  assert.ok(api.sections[0].facts.some(({ predicate, value }) =>
    predicate === "product.job" && value.text === "enrich IP addresses in applications"));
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
  await assertEvent(kb, profiles, ids, "Adacta");
});
