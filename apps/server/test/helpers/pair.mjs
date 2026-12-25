import { readFileSync } from "node:fs";
import { validateFindingBatch } from "../../src/contracts/validate.mjs";

const read = (name) => JSON.parse(readFileSync(new URL(`../fixtures/pair/${name}.json`, import.meta.url), "utf8"));

export function loadPairFixtures() {
  return { profiles: read("profiles"), scenarios: read("scenarios"), expected: read("expected") };
}

const PREFIX = { a: "alpha", b: "bravo", c: "charlie", d: "delta" };
export const productOfKey = (key) => PREFIX[key.split(".")[0]];

// Compact product or batch spec → FindingBatch in the architecture format.
// Every page is one successful read; evidence points at the attempt of its page.
export function buildBatch(profiles, spec, { batchId, removeClaims = [], removeEvidence = [] } = {}) {
  const productKey = spec.product ?? spec.productKey;
  const product = profiles.products[productKey];
  const dropEvidence = new Set(removeEvidence);
  const dropClaims = new Set(removeClaims);
  const evidenceKeys = spec.evidence.filter((key) => !dropEvidence.has(key));
  const kept = new Set(evidenceKeys);
  const attemptOf = (pageKey) => `att:${pageKey}`;

  const claims = spec.claims
    .filter((key) => !dropClaims.has(key))
    .map((key) => ({ key, ...profiles.claims[key], evidenceKeys: profiles.claims[key].evidenceKeys.filter((ref) => kept.has(ref)) }))
    .filter((claim) => claim.evidenceKeys.length > 0);
  const events = spec.events
    .map((key) => ({ key, ...profiles.events[key], evidenceKeys: profiles.events[key].evidenceKeys.filter((ref) => kept.has(ref)) }))
    .filter((event) => event.evidenceKeys.length > 0);

  const sectionsOfPage = new Map(spec.pages.map((pageKey) => [pageKey, new Set()]));
  for (const claim of claims) {
    for (const ref of claim.evidenceKeys) sectionsOfPage.get(profiles.evidence[ref].page)?.add(String(claim.section));
  }
  for (const event of events) {
    for (const ref of event.evidenceKeys) sectionsOfPage.get(profiles.evidence[ref].page)?.add("8");
  }

  const batch = {
    batchId: batchId ?? `batch:${productKey}`,
    taskId: `task:${productKey}`,
    runId: `run:${productKey}`,
    collector: "checklist@1",
    productId: product.productId,
    pages: spec.pages.map((pageKey) => ({ ...profiles.pages[pageKey] })),
    attempts: spec.pages.map((pageKey) => {
      const page = profiles.pages[pageKey];
      const scope = [...sectionsOfPage.get(pageKey)].sort();
      return {
        key: attemptOf(pageKey),
        url: page.url,
        scope: scope.length > 0 ? scope : ["1"],
        startedAt: page.readAt,
        finishedAt: page.readAt,
        outcome: "read",
      };
    }),
    evidence: evidenceKeys.map((key) => {
      const { page, quote, authorType, materialType } = profiles.evidence[key];
      return { key, url: profiles.pages[page].url, quote, authorType, materialType, attemptKey: attemptOf(page) };
    }),
    claims,
    events,
    gaps: spec.gaps.map((key) => ({ key, ...profiles.gaps[key] })),
    mentions: [],
  };
  return validateFindingBatch(batch);
}

export function productBatch(profiles, productKey, options) {
  return buildBatch(profiles, { product: productKey, ...profiles.products[productKey] }, options);
}

export function variantBatch(profiles, variantKey) {
  const variant = profiles.variants[variantKey];
  return productBatch(profiles, variant.product, { batchId: `batch:${variantKey}`, removeClaims: variant.removeClaims, removeEvidence: variant.removeEvidence });
}

// Supports of one situation, resolved against the claims and events of the
// given batches. Returns the problems found; an empty list means every
// support exists, belongs to a product of the pair and still has evidence.
export function situationProblems(situation, batches, pairProducts) {
  const problems = [];
  const claims = new Map(batches.flatMap((batch) => batch.claims.map((claim) => [claim.key, claim])));
  const events = new Map(batches.flatMap((batch) => batch.events.map((event) => [event.key, event])));
  const supports = Object.entries(situation.supports ?? {});
  if (supports.length === 0 && !(situation.events ?? []).length) problems.push("no supports");
  for (const [product, keys] of supports) {
    if (!pairProducts.includes(product)) problems.push(`support from a product outside the pair: ${product}`);
    if (keys.length === 0) problems.push(`empty support list for ${product}`);
    for (const key of keys) {
      if (productOfKey(key) !== product) problems.push(`claim ${key} is not about ${product}`);
      if (!claims.has(key)) problems.push(`missing claim ${key}`);
    }
  }
  for (const key of situation.events ?? []) if (!events.has(key)) problems.push(`missing event ${key}`);
  for (const field of ["meaning", "falseConclusion"]) {
    if (typeof situation[field] !== "string" || !situation[field].trim()) problems.push(`no ${field}`);
  }
  return problems;
}

// Approximate ProfileSnapshot built straight from fixture claims, for unit tests
// of pure pair code until the profile intake exists. Acceptance uses the real
// intake instead. IDs: claim "c:<key>", version "v:<key>", evidence "e:<key>".
export function fixtureSnapshot(profiles, productKey, { claims, events, asOf = profiles.asOf } = {}) {
  const product = profiles.products[productKey];
  const productIds = Object.fromEntries(Object.values(profiles.products).map(({ name, productId }) => [name, productId]));
  const claimKeys = claims ?? product.claims;
  const sections = Array.from({ length: 9 }, (_, index) => ({
    n: index + 1,
    status: { answered: 0, limited: 0, gaps: 0, conflicts: 0, unchecked: 0 },
    facts: [],
    gaps: [],
    conflicts: [],
  }));
  for (const key of claimKeys) {
    const claim = profiles.claims[key];
    sections[claim.section - 1].facts.push({
      claimId: `c:${key}`,
      versionId: `v:${key}`,
      predicate: claim.predicate,
      subject: claim.subject,
      conditions: claim.conditions,
      value: claim.value,
      vendorWording: claim.vendorWording,
      kind: claim.kind,
      firstConfirmedAt: `${asOf}T00:00:00Z`,
      lastConfirmedAt: `${asOf}T00:00:00Z`,
      evidence: claim.evidenceKeys.map((ref) => {
        const { page, quote, authorType, materialType } = profiles.evidence[ref];
        return { evidenceId: `e:${ref}`, url: profiles.pages[page].url, quote, authorType, materialType };
      }),
    });
  }
  return {
    productId: product.productId,
    name: product.name,
    formerNames: product.formerNames,
    vendor: { id: `vendor:${productKey}`, name: product.vendor.name },
    domains: [product.vendor.domain],
    asOf,
    sections,
    events: (events ?? product.events).map((key) => {
      const event = profiles.events[key];
      return {
        eventId: `ev:${key}`,
        kind: event.kind,
        customer: event.customer.name,
        confirmation: event.confirmation,
        evidenceIds: event.evidenceKeys.map((ref) => `e:${ref}`),
        participants: event.participants.map(({ name, role }) => ({ ...(productIds[name] ? { productId: productIds[name] } : {}), name, role })),
      };
    }),
  };
}

export function fixtureEvidence(profiles) {
  return new Map(Object.entries(profiles.evidence).map(([key, { quote }]) => [`e:${key}`, { quote }]));
}
