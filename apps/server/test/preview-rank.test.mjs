import assert from "node:assert/strict";
import test from "node:test";
import { rankAlternatives } from "../src/preview/rank.mjs";

const seller = { productId: "snitcher", name: "Snitcher" };
const ref = (side, versionId) => ({ side, claimId: versionId.replace("v", "c"), versionId });
const fit = (verdict, limits = []) => ({
  fit: verdict,
  witnesses: { buyer: [], job: [], limit: limits.map((id) => ref("candidate", id)), evidence: [] },
  modules: [],
});
const comparison = (evidenceId, publisher) => ({ evidenceId, origins: [{ evidenceId, publisher }] });
const event = (eventId, kind, participants, { confirmation = "vendor_case", customer = `Customer ${eventId}`, publishers = ["snitcher.com"] } = {}) => ({
  eventId, kind, customer, confirmation,
  evidenceIds: publishers.map((publisher) => `${eventId}-${publisher}`),
  origins: publishers.map((publisher) => ({ evidenceId: `${eventId}-${publisher}`, publisher })),
  participants: participants.map(([productId, role]) => ({ productId, name: productId, role })),
});

// The manual Snitcher example of docs/battlecards/snitcher/competitors.md, as synthetic evidence.
const candidates = [
  { productId: "leadfeeder", name: "Leadfeeder", url: "https://www.leadfeeder.com/", fit: fit("direct"), comparisons: [comparison("cmp-lf-1", "snitcher.com")], coverage: 2 },
  // Found again under the former name Dealfront: the registry resolved it to the same product and its current name.
  { productId: "leadfeeder", name: "Leadfeeder", url: "https://www.leadfeeder.com/", fit: fit("direct"), comparisons: [comparison("cmp-lf-2", "g2.com")], coverage: 1 },
  { productId: "albacross", name: "Albacross", url: "https://albacross.com/", fit: fit("direct"), comparisons: [comparison("cmp-al", "snitcher.com")], coverage: 1 },
  { productId: "rb2b", name: "RB2B", url: "https://www.rb2b.com/", fit: fit("narrow", ["rb2b-v3"]), comparisons: [], limitTexts: { "rb2b-v3": "Person-level identification works for US traffic only" } },
  { productId: "hubspot", name: "HubSpot", url: "https://www.hubspot.com/", fit: fit("narrow", ["hubspot-v16"]), comparisons: [], limitTexts: { "hubspot-v16": "Buyer Intent requires Marketing Hub Professional or Enterprise" } },
  { productId: "snitcher-api", name: "Snitcher API", fit: fit("none"), comparisons: [] },
  { productId: "warmly", name: "Warmly", url: "https://www.warmly.ai/", fit: fit("indirect"), comparisons: [comparison("cmp-wa", "warmly.ai")], coverage: 1 },
  { productId: "clearbit", name: "Clearbit Reveal", fit: fit("unclear"), comparisons: [] },
  { mentionId: "m-1", name: "Some catalog tool", fit: fit("direct"), comparisons: [] },
  { productId: "snitcher", name: "Snitcher", fit: fit("direct"), comparisons: [] },
];
const events = [
  // Adacta chose Snitcher after considering Leadfeeder and Albacross: one joint evaluation, no switch.
  event("adacta", "chose", [["snitcher", "chosen"], ["leadfeeder", "considered"], ["albacross", "considered"]], { publishers: ["snitcher.com", "adacta.si"] }),
  // Waylay moved from Leadfeeder to Snitcher.
  event("waylay", "switched", [["leadfeeder", "from"], ["snitcher", "to"]]),
  // The same case found on the other vendor's site is one event in kb, listed twice here.
  event("waylay", "switched", [["leadfeeder", "from"], ["snitcher", "to"]], { publishers: ["leadfeeder.com"] }),
  event("logo", "evaluated", [["snitcher", "considered"], ["albacross", "considered"]], { confirmation: "logo_only" }),
  event("aggregate", "switched", [["albacross", "from"], ["snitcher", "to"]], { customer: "" }),
];
const objections = [
  { kind: "build", condition: "An engineering team can script reverse IP lookups.", evidenceIds: [] },
  { kind: "status_quo", condition: "Reps already review form fills in the CRM.", evidenceIds: ["sq-e1"] },
];

function shuffle(items, seed) {
  const copy = [...items];
  let state = seed;
  for (let index = copy.length - 1; index > 0; index -= 1) {
    state = (state * 1103515245 + 12345) % 2147483648;
    const other = state % (index + 1);
    [copy[index], copy[other]] = [copy[other], copy[index]];
  }
  return copy;
}

test("the Snitcher example ranks proven events first and keeps every product once", () => {
  const { main, reserve, objections: context } = rankAlternatives({ seller, candidates, events, objections });
  assert.deepEqual(main.map((entry) => [entry.rank, entry.productId, entry.group, entry.cases]), [
    [1, "leadfeeder", 1, 2],
    [2, "albacross", 1, 1],
    [3, "warmly", 2, 0],
  ]);
  const [leadfeeder, albacross, warmly] = main;
  assert.equal(leadfeeder.name, "Leadfeeder");
  assert.deepEqual(leadfeeder.eventIds, ["adacta", "waylay"]);
  assert.equal(leadfeeder.origins, 3, "snitcher.com, adacta.si and leadfeeder.com");
  // The switch keeps its historical direction: from Leadfeeder to Snitcher.
  assert.deepEqual(leadfeeder.directions, [{ eventId: "waylay", from: "leadfeeder", to: "snitcher" }]);
  assert.equal(leadfeeder.why, "Leadfeeder serves the same buyer and job: 1 confirmed switch from Leadfeeder to Snitcher; 1 confirmed evaluation of both products.");
  // Adacta is a joint evaluation for Albacross; the logo and the nameless aggregate do not count.
  assert.deepEqual(albacross.eventIds, ["adacta"]);
  assert.deepEqual(albacross.directions, []);
  assert.equal(warmly.why, "Warmly solves the same buyer job another way; a vendor comparison of both products is public.");

  assert.deepEqual(reserve.map((entry) => [entry.productId, entry.hypothesis]), [
    ["hubspot", false], ["rb2b", false], ["clearbit", true], [null, true],
  ]);
  assert.equal(reserve.find((entry) => entry.productId === "rb2b").when, "Narrower fit; consider when the buyer matches this public limit: Person-level identification works for US traffic only");
  assert.match(reserve.find((entry) => entry.productId === "clearbit").when, /^Hypothesis:/);
  assert.ok(!reserve.some((entry) => main.some((shown) => shown.productId === entry.productId)));
  assert.ok(![...main, ...reserve].some((entry) => entry.productId === "snitcher-api" || entry.productId === "snitcher"));

  assert.deepEqual(context, [
    { key: "build", kind: "build", objectionContext: "An engineering team can script reverse IP lookups.", hypothesis: true, evidenceIds: [] },
    { key: "status-quo", kind: "status_quo", objectionContext: "Reps already review form fills in the CRM.", hypothesis: false, evidenceIds: ["sq-e1"] },
  ]);
  assert.ok(context.every((entry) => !("productId" in entry) && !("url" in entry)));
});

test("the order does not depend on the order of answers", () => {
  const expected = rankAlternatives({ seller, candidates, events, objections });
  for (const seed of [1, 7, 42, 1234]) {
    const actual = rankAlternatives({ seller, candidates: shuffle(candidates, seed), events: shuffle(events, seed + 1), objections: shuffle(objections, seed + 2) });
    assert.deepEqual(actual, expected, `seed ${seed}`);
  }
});

test("comparisons from the same publisher count once; independent origins raise the rank", () => {
  const twoOrigins = { productId: "b", name: "B", fit: fit("direct"), comparisons: [comparison("b1", "vendor.com"), comparison("b2", "review.com")] };
  const repost = { productId: "c", name: "C", fit: fit("direct"), comparisons: [comparison("c1", "vendor.com"), comparison("c2", "vendor.com")] };
  const { main } = rankAlternatives({ seller, candidates: [repost, twoOrigins] });
  assert.deepEqual(main.map((entry) => [entry.productId, entry.origins]), [["b", 2], ["c", 1]]);
});

test("a case reprinted by two publishers keeps one case, one origin and both evidence IDs", () => {
  const candidates = ["a", "b"].map((productId) => ({ productId, name: productId, fit: fit("direct") }));
  const original = event("reprinted", "switched", [["a", "from"], [seller.productId, "to"]]);
  const originalSupport = { ...original.origins[0], originKey: "same-quote" };
  const reprintSupport = { evidenceId: "reprint", publisher: "review.example", originKey: "same-quote" };
  const copies = [originalSupport, reprintSupport].map((support) => ({ ...original, evidenceIds: [support.evidenceId], origins: [support] }));
  const independent = event("verified", "evaluated", [[seller.productId, "considered"], ["b", "considered"]], {
    publishers: ["customer.example", "independent.example"],
  });

  const results = [copies, [...copies].reverse()].map((ordered) => rankAlternatives({ seller, candidates, events: [...ordered, independent] }));
  assert.deepEqual(results[1], results[0]);
  const { main } = results[0];
  const [, reprinted] = main;
  assert.equal(main.find((entry) => entry.productId === "a").origins, 1);
  assert.deepEqual(main.map(({ productId, rank, group, cases, origins }) => [productId, rank, group, cases, origins]), [
    ["b", 1, 1, 1, 2],
    ["a", 2, 1, 1, 1],
  ]);
  assert.deepEqual(reprinted.eventIds, ["reprinted"]);
  assert.deepEqual(reprinted.evidenceIds, [reprintSupport.evidenceId, originalSupport.evidenceId]);
  assert.deepEqual(reprinted.directions, [{ eventId: "reprinted", from: "a", to: seller.productId }]);
});

for (const group of [1, 2]) {
  test(`group ${group} connects supports transitively by origin key or publisher`, () => {
    const first = { evidenceId: "e1", publisher: "first.example", originKey: "quote-a" };
    const second = { evidenceId: "e2", publisher: "second.example", originKey: "quote-b" };
    const bridge = { evidenceId: "e3", publisher: "second.example", originKey: "quote-a" };
    const independent = { evidenceId: "e4", publisher: "third.example", originKey: "quote-c" };
    const product = { productId: "b", name: "B", fit: fit("direct") };
    const evaluated = event("evaluation", "evaluated", [[seller.productId, "considered"], ["b", "considered"]]);
    const switched = event("switch", "switched", [[seller.productId, "from"], ["b", "to"]]);

    const results = [
      [first, second, bridge, independent],
      [independent, bridge, second, first],
      [second, first, independent, bridge],
    ].map((supports) => {
      if (group === 2) {
        const comparisons = supports.map((support) => ({ evidenceId: support.evidenceId, origins: [support] }));
        return rankAlternatives({ seller, candidates: [{ ...product, comparisons }] });
      }
      // The publisher connection crosses cases, and the bridge can arrive last.
      const events = supports.map((support) => ({
        ...(support === second ? switched : evaluated),
        evidenceIds: [support.evidenceId],
        origins: [support],
      }));
      return rankAlternatives({ seller, candidates: [product], events });
    });
    for (const result of results.slice(1)) assert.deepEqual(result, results[0]);
    const [entry] = results[0].main;
    assert.deepEqual([entry.group, entry.cases, entry.origins, entry.rank], [group, group === 1 ? 2 : 0, 2, 1]);
    assert.deepEqual(entry.evidenceIds, ["e1", "e2", "e3", "e4"]);
  });
}

test("switches count in both directions and the direction follows the event, not the seller", () => {
  const swapped = [event("e1", "switched", [["snitcher", "from"], ["b", "to"]]), event("e2", "switched", [["b", "from"], ["snitcher", "to"]])];
  const { main } = rankAlternatives({ seller, candidates: [{ productId: "b", name: "B", fit: fit("direct"), comparisons: [] }], events: swapped });
  assert.deepEqual(main[0].directions, [{ eventId: "e1", from: "snitcher", to: "b" }, { eventId: "e2", from: "b", to: "snitcher" }]);
  assert.equal(main[0].why, "B serves the same buyer and job: 1 confirmed switch from B to Snitcher; 1 confirmed switch from Snitcher to B.");

  // Seen from B as the seller, the same events keep their historical direction.
  const reverse = rankAlternatives({ seller: { productId: "b", name: "B" }, candidates: [{ productId: "snitcher", name: "Snitcher", fit: fit("direct"), comparisons: [] }], events: swapped });
  assert.deepEqual(reverse.main[0].directions, main[0].directions);
});

test("wider segment coverage breaks equal evidence, then the canonical ID", () => {
  const same = (productId, coverage) => ({ productId, name: productId, fit: fit("direct"), comparisons: [comparison(`${productId}-1`, "vendor.com")], coverage });
  const { main } = rankAlternatives({ seller, candidates: [same("zeta", 1), same("alpha", 1), same("mid", 3)] });
  assert.deepEqual(main.map((entry) => entry.productId), ["mid", "alpha", "zeta"]);
});

test("a narrow fit without a public condition is not offered, even as reserve", () => {
  const { main, reserve } = rankAlternatives({ seller, candidates: [{ productId: "x", name: "X", fit: fit("narrow", ["x-v1"]), comparisons: [], limitTexts: {} }] });
  assert.deepEqual([main, reserve], [[], []]);
});

test("entries of one product must carry the same registry name and address", () => {
  const a = { productId: "leadfeeder", name: "Leadfeeder", url: "https://www.leadfeeder.com/", fit: fit("direct"), comparisons: [] };
  assert.throws(() => rankAlternatives({ seller, candidates: [a, { ...a, name: "Dealfront" }] }), /disagree/);
});

test("objection contexts do not depend on arrival order and keep one key per kind", () => {
  const forward = rankAlternatives({ seller, candidates: [], objections });
  const backward = rankAlternatives({ seller, candidates: [], objections: [...objections].reverse() });
  assert.deepEqual(backward.objections, forward.objections);
  assert.deepEqual(forward.objections.map((entry) => entry.key), ["build", "status-quo"]);
  assert.throws(() => rankAlternatives({ seller, candidates: [], objections: [...objections, { kind: "build", condition: "Other", evidenceIds: [] }] }), /one objection context per kind/);
});

test("a name without a confirmed product stays a hypothesis even with a comparison", () => {
  const mention = { mentionId: "m-9", name: "Unknown Tool", fit: fit("direct"), comparisons: [comparison("m9-1", "review.com")] };
  const { main, reserve } = rankAlternatives({ seller, candidates: [mention] });
  assert.deepEqual(main, []);
  assert.deepEqual(reserve.map((entry) => [entry.productId, entry.mentionId, entry.hypothesis]), [[null, "m-9", true]]);
});

test("a confirmed job fit without an event or a vendor comparison is a hypothesis in the reserve", () => {
  const { main, reserve } = rankAlternatives({ seller, candidates: [{ productId: "b", name: "B", fit: fit("direct"), comparisons: [] }] });
  assert.deepEqual(main, []);
  assert.deepEqual(reserve.map((entry) => [entry.productId, entry.hypothesis]), [["b", true]]);
  assert.match(reserve[0].when, /^Hypothesis:/);
});

test("an indirect replacement with a joint evaluation names its type, whichever product was chosen", () => {
  const chose = [event("e1", "chose", [["b", "chosen"], ["snitcher", "considered"]])];
  const { main } = rankAlternatives({ seller, candidates: [{ productId: "b", name: "B", fit: fit("indirect"), comparisons: [] }], events: chose });
  assert.deepEqual(main.map((entry) => [entry.group, entry.cases, entry.directions]), [[1, 1, []]]);
  assert.equal(main[0].why, "B solves the same buyer job another way: 1 confirmed evaluation of both products.");
});

test("entries of one product must carry the same checked fit", () => {
  const a = { productId: "b", name: "B", fit: fit("unclear"), comparisons: [comparison("b1", "vendor.com")] };
  const b = { ...a, fit: fit("direct"), comparisons: [comparison("b2", "review.com")] };
  assert.throws(() => rankAlternatives({ seller, candidates: [a, b] }), /disagree on the checked fit/);
  assert.throws(() => rankAlternatives({ seller, candidates: [b, a] }), /disagree on the checked fit/);
});

test("a narrow reserve condition comes from the candidate's limit, never the seller's", () => {
  const limited = { ...fit("narrow", ["x-v2"]), witnesses: { buyer: [], job: [], limit: [ref("seller", "s-v1"), ref("candidate", "x-v2")], evidence: [] } };
  const texts = { "s-v1": "Seller works in the EU only", "x-v2": "Works for US traffic only" };
  const { reserve } = rankAlternatives({ seller, candidates: [{ productId: "x", name: "X", fit: limited, comparisons: [], limitTexts: texts }] });
  assert.equal(reserve[0].when, "Narrower fit; consider when the buyer matches this public limit: Works for US traffic only");
  assert.deepEqual(reserve[0].basis, [ref("candidate", "x-v2")]);
});
