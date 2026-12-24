import assert from "node:assert/strict";
import test from "node:test";
import { assignSituationIds, competitorKey, situationKey } from "../src/pair/situations.mjs";

const cardIdPattern = /^[a-z0-9]+(-[a-z0-9]+)*\.[a-z]+\.[a-z0-9]+(-[a-z0-9]+)*$/;

const fullSet = [
  { topic: "summary" },
  { topic: "price", priceKind: "free" },
  { topic: "price", priceKind: "volume", subject: { plan: "scale", meter: "identified-company" } },
  { topic: "price", priceKind: "renewal" },
  { topic: "feature", subject: { capability: "known-visitors" } },
  { topic: "feature", subject: { capability: "contact-reveal" } },
  { topic: "feature", subject: { capability: "display-ads" } },
  { topic: "feature", subject: { capability: "personalization" } },
  { topic: "integrations", subject: { system: "hubspot", object: "company", action: "create-in", mode: "automatic", plan: "activate" } },
  { topic: "security", subject: { document: "iso-27001" } },
  { topic: "implementation", subject: { action: "install" }, predicate: "implementation.owner" },
  { topic: "support", predicate: "support.staffing" },
  { topic: "reputation", predicate: "event.switched" },
];

const ids = (result) => Object.fromEntries(result.map(({ key, id }) => [key, id]));

test("competitor keys are normalised once and never collide", () => {
  assert.equal(competitorKey("Customer.io"), "customerio");
  assert.equal(competitorKey("Leadfeeder by Dealfront"), "leadfeeder-by-dealfront");
  assert.equal(competitorKey("  Söhne & Co  "), "sohne-co");
  assert.equal(competitorKey("Customer.io", ["customerio"]), "customerio-2");
  assert.equal(competitorKey("Customer.io", ["customerio", "customerio-2"]), "customerio-3");
  assert.equal(competitorKey("Битрикс"), "product-1");
  assert.equal(competitorKey("...", ["product-1"]), "product-2");
  for (const key of ["customerio", "sohne-co", "product-2"]) assert.match(key, /^[a-z0-9]+(-[a-z0-9]+)*$/);
});

test("the full control set gets thirteen distinct valid IDs", () => {
  const result = assignSituationIds({ competitorKey: "leadfeeder", situations: fullSet });
  assert.equal(result.length, 13);
  assert.equal(new Set(result.map(({ id }) => id)).size, 13);
  for (const { id } of result) assert.match(id, cardIdPattern);
  assert.deepEqual(result.map(({ id }) => id), [
    "leadfeeder.summary.shortlist",
    "leadfeeder.price.free",
    "leadfeeder.price.volume",
    "leadfeeder.price.renewal",
    "leadfeeder.feature.known-visitors",
    "leadfeeder.feature.contact-reveal",
    "leadfeeder.feature.display-ads",
    "leadfeeder.feature.personalization",
    "leadfeeder.integrations.hubspot",
    "leadfeeder.security.iso-27001",
    "leadfeeder.implementation.install",
    "leadfeeder.support.staffing",
    "leadfeeder.reputation.switched",
  ]);
  assert.deepEqual(result.filter(({ feature }) => feature).map(({ feature }) => feature),
    ["known-visitors", "contact-reveal", "display-ads", "personalization"]);
  assert.ok(result.filter(({ topic }) => topic !== "feature").every((entry) => !("feature" in entry)));
});

test("Customer.io pair IDs use the normalised competitor key", () => {
  const key = competitorKey("Customer.io");
  const [summary] = assignSituationIds({ competitorKey: key, situations: [{ topic: "summary" }] });
  assert.equal(summary.id, "customerio.summary.shortlist");
});

test("plan names, amounts, modes and methods do not change the situation", () => {
  const before = situationKey({ topic: "price", priceKind: "volume", subject: { plan: "scale" } });
  const after = situationKey({ topic: "price", priceKind: "volume", subject: { plan: "growth" } });
  assert.equal(before.key, after.key);

  const manual = situationKey({ topic: "integrations", subject: { system: "hubspot", object: "company", action: "create-in", mode: "manual", method: "native" } });
  const automatic = situationKey({ topic: "integrations", subject: { system: "hubspot", object: "company", action: "create-in", mode: "automatic", method: "api", plan: "scale" } });
  assert.equal(manual.key, automatic.key);

  const history = assignSituationIds({ competitorKey: "rival", situations: [{ topic: "price", priceKind: "volume", subject: { plan: "scale" }, value: { amount: 99, currency: "EUR" } }] });
  const renamed = assignSituationIds({
    competitorKey: "rival",
    situations: [{ topic: "price", priceKind: "volume", subject: { plan: "growth-2027" }, value: { amount: 149, currency: "EUR" } }],
    history: history.map(({ key, id }) => ({ key, id })),
  });
  assert.equal(renamed[0].id, history[0].id);
});

test("input order does not change new IDs", () => {
  const situations = [
    { topic: "integrations", subject: { system: "hubspot", object: "contact", action: "send-to" } },
    { topic: "integrations", subject: { system: "hubspot", object: "company", action: "create-in" } },
    { topic: "integrations", subject: { system: "hubspot", object: "deal", action: "create-in" } },
    { topic: "summary" },
  ];
  const forward = ids(assignSituationIds({ competitorKey: "rival", situations }));
  const backward = ids(assignSituationIds({ competitorKey: "rival", situations: [...situations].reverse() }));
  const shuffled = ids(assignSituationIds({ competitorKey: "rival", situations: [situations[2], situations[0], situations[3], situations[1]] }));
  assert.deepEqual(backward, forward);
  assert.deepEqual(shuffled, forward);
});

test("different actions in one system get separate IDs, refined by action", () => {
  const result = ids(assignSituationIds({
    competitorKey: "rival",
    situations: [
      { topic: "integrations", subject: { system: "hubspot", object: "company", action: "create-in" } },
      { topic: "integrations", subject: { system: "hubspot", object: "contact", action: "send-to" } },
      { topic: "integrations", subject: { system: "hubspot", object: "deal", action: "create-in" } },
    ],
  }));
  assert.deepEqual(result, {
    "integrations:hubspot/company/create-in": "rival.integrations.hubspot",
    "integrations:hubspot/deal/create-in": "rival.integrations.hubspot-create-in",
    "integrations:hubspot/contact/send-to": "rival.integrations.hubspot-send-to",
  });
});

test("two similar keys stay apart and fall back to a numeric suffix", () => {
  // Design: the short name is the system, refined by the action, then by a numeric suffix.
  const history = [
    { key: "integrations:hubspot/company/create-in", id: "rival.integrations.hubspot" },
    { key: "integrations:hubspot/contact/create-in", id: "rival.integrations.hubspot-create-in" },
  ];
  const deal = { topic: "integrations", subject: { system: "hubspot", object: "deal", action: "create-in" } };
  const [second] = assignSituationIds({ competitorKey: "rival", situations: [deal], history });
  assert.equal(second.id, "rival.integrations.hubspot-create-in-2");
  const [third] = assignSituationIds({
    competitorKey: "rival",
    situations: [deal],
    history: [...history, { key: "integrations:hubspot/lead/create-in", id: "rival.integrations.hubspot-create-in-2" }],
  });
  assert.equal(third.id, "rival.integrations.hubspot-create-in-3");

  const features = assignSituationIds({
    competitorKey: "rival",
    situations: [{ topic: "feature", subject: { capability: "contact-reveal" } }, { topic: "feature", subject: { capability: "contact-reveal-bulk" } }],
  });
  assert.deepEqual(features.map(({ id }) => id), ["rival.feature.contact-reveal", "rival.feature.contact-reveal-bulk"]);
});

test("a situation that returns after being skipped keeps its old ID, and its ID is never reused", () => {
  const first = assignSituationIds({ competitorKey: "rival", situations: fullSet });
  const history = first.map(({ key, id }) => ({ key, id }));

  // The HubSpot situation disappears, and a different HubSpot action appears.
  const withoutHubspot = fullSet.filter(({ topic }) => topic !== "integrations");
  const second = assignSituationIds({
    competitorKey: "rival",
    situations: [...withoutHubspot, { topic: "integrations", subject: { system: "hubspot", object: "contact", action: "send-to" } }],
    history,
  });
  const sendTo = second.find(({ key }) => key === "integrations:hubspot/contact/send-to");
  assert.equal(sendTo.id, "rival.integrations.hubspot-send-to", "another subject does not inherit the vanished ID");

  // Later the original situation comes back.
  const third = assignSituationIds({
    competitorKey: "rival",
    situations: fullSet,
    history: [...history, { key: sendTo.key, id: sendTo.id }],
  });
  assert.deepEqual(ids(third), ids(first));
});

test("the same feature has the same name for B and C, with pair-specific IDs", () => {
  const situation = { topic: "feature", subject: { capability: "known-visitors" } };
  const [b] = assignSituationIds({ competitorKey: "bravo", situations: [situation] });
  const [c] = assignSituationIds({ competitorKey: "charlie", situations: [situation] });
  assert.equal(b.feature, "known-visitors");
  assert.equal(c.feature, b.feature);
  assert.equal(b.id, "bravo.feature.known-visitors");
  assert.equal(c.id, "charlie.feature.known-visitors");
});

test("a reversed pair has its own competitor key and cannot use the other pair's history", () => {
  const forward = assignSituationIds({ competitorKey: "bravo", situations: fullSet });
  const reversed = assignSituationIds({ competitorKey: "alpha", situations: fullSet });
  assert.ok(reversed.every(({ id }) => id.startsWith("alpha.")));
  assert.throws(
    () => assignSituationIds({ competitorKey: "alpha", situations: fullSet, history: forward.map(({ key, id }) => ({ key, id })) }),
    { code: "foreign_history" },
  );
});

test("two summaries, repeated situations and broken history are rejected", () => {
  assert.throws(() => assignSituationIds({ competitorKey: "rival", situations: [{ topic: "summary" }, { topic: "summary" }] }), { code: "two_summaries" });
  assert.throws(() => assignSituationIds({
    competitorKey: "rival",
    situations: [{ topic: "price", priceKind: "volume", subject: { plan: "a" } }, { topic: "price", priceKind: "volume", subject: { plan: "b" } }],
  }), { code: "duplicate_situation" });
  assert.throws(() => assignSituationIds({
    competitorKey: "rival",
    situations: [{ topic: "summary" }],
    history: [{ key: "summary:shortlist", id: "rival.summary.shortlist" }, { key: "summary:shortlist", id: "rival.summary.other" }],
  }), { code: "ambiguous_history" });
  assert.throws(() => assignSituationIds({
    competitorKey: "rival",
    situations: [{ topic: "summary" }],
    history: [{ key: "price:free", id: "rival.summary.shortlist" }],
  }), { code: "ambiguous_history" });
  for (const binding of [{ key: "summary:shortlist", id: "rival.summary" }, { key: "summary:shortlist", id: "rival.summary.Short list" }, { id: "rival.summary.shortlist" }]) {
    assert.throws(() => assignSituationIds({ competitorKey: "rival", situations: [{ topic: "summary" }], history: [binding] }), { code: "bad_history" });
  }
});

test("situations need dictionary terms, not free text", () => {
  assert.throws(() => situationKey({ topic: "feature", subject: {} }), { code: "missing_subject" });
  assert.throws(() => situationKey({ topic: "feature", subject: { capability: "Contact Reveal" } }), { code: "bad_term" });
  assert.throws(() => situationKey({ topic: "price", priceKind: "cheaper" }), { code: "bad_price_kind" });
  assert.throws(() => situationKey({ topic: "pricing" }), { code: "bad_topic" });
  assert.throws(() => situationKey({ topic: "integrations", subject: { system: "hubspot" } }), { code: "missing_subject" });
  assert.throws(() => situationKey({ topic: "support" }), { code: "missing_subject" });
  assert.throws(() => situationKey({ topic: "support", predicate: "We answer within one hour" }), { code: "missing_subject" });
  assert.throws(() => situationKey({ topic: "security", predicate: "security.Hosting in EU" }), { code: "missing_subject" });
  assert.equal(situationKey({ topic: "security", predicate: "security.hosting" }).names[0], "hosting");
});
