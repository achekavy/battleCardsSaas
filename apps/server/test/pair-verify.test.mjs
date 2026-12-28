import assert from "node:assert/strict";
import test from "node:test";
import { factsOf } from "../src/pair/conditions.mjs";
import { validateModelResponse } from "../src/pair/model-schemas.mjs";
import { addressKey, verifyEvidence } from "../src/verify/evidence.mjs";
import { verifyDraft } from "../src/verify/verify.mjs";
import { verifyInput } from "../src/verify/meaning.mjs";
import { fixtureSnapshot, loadPairFixtures } from "./helpers/pair.mjs";

const { profiles, expected } = loadPairFixtures();
const ids = Object.fromEntries(Object.entries(profiles.products).map(([key, { productId }]) => [key, productId]));
const snapshots = Object.fromEntries(["alpha", "bravo"].map((key) => [key, fixtureSnapshot(profiles, key, { claims: expected.snapshots[key].facts, events: expected.snapshots[key].events })]));
const evidenceOf = (versionId) => factsOf(snapshots[versionId[2] === "a" ? "alpha" : "bravo"]).find((fact) => fact.versionId === versionId).evidence.map(({ evidenceId }) => evidenceId);
const CARD = "leadfeeder.integrations.hubspot";
const DOC = "doc:leadfeeder";

function setup({ ask = "Which visits should create a new company in HubSpot?", say = "Our Scale plan sends companies to HubSpot automatically.", section2 = "Choose Snitcher when a rep must not click: Scale sends automatically." } = {}) {
  const versions = new Map();
  for (const [key, snapshot] of Object.entries(snapshots)) for (const fact of factsOf(snapshot)) versions.set(fact.versionId, { productId: ids[key], status: "active", fact });
  const leadSays = ["Leadfeeder already syncs with HubSpot.", "Do you push to HubSpot?", "Our CRM is HubSpot.", "Their HubSpot link looked deeper.", "We hate copying companies by hand."];
  const texts = new Map([
    [addressKey(DOC, "s2.row:summary:shortlist"), section2],
    [addressKey(CARD, "title"), "\"Leadfeeder already syncs with HubSpot.\""],
    ...leadSays.map((line, index) => [addressKey(CARD, `leadSays[${index}]`), line]),
    [addressKey(CARD, "say"), say],
    [addressKey(CARD, "points[0]"), "Starter: send on click; Scale: automatic send"],
    [addressKey(CARD, "points[1]"), "Leadfeeder automations can create companies in HubSpot"],
    [addressKey(CARD, "ask"), ask],
  ]);
  const theses = [
    { materialKey: DOC, locator: "s2.row:summary:shortlist", claimVersionIds: ["v:a.crm.scale"] },
    { materialKey: CARD, locator: "say", claimVersionIds: ["v:a.crm.scale"] },
    { materialKey: CARD, locator: "points[0]@0-22", claimVersionIds: ["v:a.crm.starter"] },
    { materialKey: CARD, locator: "points[0]@24-45", claimVersionIds: ["v:a.crm.scale"] },
    { materialKey: CARD, locator: "points[1]", claimVersionIds: ["v:b.hubspot.create"] },
  ];
  const evidence = new Map(theses.map((link) => [addressKey(link.materialKey, link.locator), link.claimVersionIds.flatMap(evidenceOf)]));
  const card = {
    id: CARD, topic: "integrations", title: texts.get(addressKey(CARD, "title")),
    leadSays,
    say, points: [texts.get(addressKey(CARD, "points[0]")), texts.get(addressKey(CARD, "points[1]"))], ask,
    sources: [{ url: "https://snitcher.example.com/docs/hubspot", checkedAt: profiles.asOf, kind: "public" }],
  };
  const draft = {
    draftId: "draft-pair", workspaceId: "W_A", competitorKey: "leadfeeder",
    document: { sections: [{ n: 2, markdown: `- ${section2}` }] }, cards: [card], theses, calculations: [],
    topicGaps: [], questions: [], basis: { sellerAsOf: profiles.asOf, competitorAsOf: profiles.asOf, briefVersionId: "brief:alpha" }, state: "partial",
  };
  const bases = {
    asOf: profiles.asOf, sellerProductId: ids.alpha, competitorProductId: ids.bravo,
    names: { seller: "Snitcher", competitor: "Leadfeeder" }, plans: new Set(["Starter", "Scale", "Activate", "Discover", "Lite", "Pro"]),
    context: {}, briefVersionIds: new Set(factsOf(snapshots.alpha).map(({ versionId }) => versionId)),
    versions, events: new Map(), evidence, texts,
  };
  return { draft, texts, bases, codeTheses: verifyEvidence(draft, bases) };
}

// A stand-in verifier: one review per address, every linked part quoted as supported.
function verifier({ calls, edit } = {}) {
  return async ({ stage, input, allowed }) => {
    calls?.push(structuredClone(input));
    let reviews = input.text.map(({ materialKey, locator, text, links }) => ({
      materialKey, locator,
      fragments: links.map((link) => {
        const [start, end] = link.range === "all" ? [0, Array.from(text).length] : link.range.split("-").map(Number);
        return { text: Array.from(text).slice(start, end).join(""), supportKeys: link.supportKeys, calculationKey: "", verdict: "supported" };
      }),
      usable: true, problem: "",
    }));
    if (edit) reviews = edit(reviews);
    const value = { reviews };
    validateModelResponse(stage, value, allowed);
    return value;
  };
}

const run = (env, call) => verifyDraft({ draft: env.draft, texts: env.texts, bases: env.bases, call });
const review = (reviews, locator) => reviews.find((entry) => entry.locator === locator);

test("verification reads exactly the citations selected for each claim or event", () => {
  const env = setup();
  const say = addressKey(CARD, "say");
  const doc = addressKey(DOC, "s2.row:summary:shortlist");
  const proof = env.bases.versions.get("v:a.crm.scale").fact.evidence[0];
  env.bases.versions.get("v:a.crm.scale").fact = {
    ...env.bases.versions.get("v:a.crm.scale").fact,
    evidence: [proof, { evidenceId: "alternate", quote: "Other quote about the same fact." }],
  };
  env.bases.evidence.set(say, ["alternate"]);
  env.bases.events.set("story", { kind: "switched", customer: "Northwind", participants: [], evidenceIds: ["case-one", "case-two"] });
  env.bases.eventEvidence = new Map([["case-one", "The source we used."], ["case-two", "An unused part of the history."]]);
  env.draft.theses.find(({ materialKey }) => materialKey === DOC).eventIds = ["story"];
  env.bases.evidence.set(doc, [proof.evidenceId, "case-one"]);
  const { input, supports } = verifyInput({ ...env, lead: { task: "Send companies to our CRM" } });
  const quotes = (keys) => keys.flatMap((key) => input.supports.find((item) => item.key === key).quotes);
  const support = (locator) => input.text.find((item) => item.locator === locator).links[0].supportKeys;
  assert.deepEqual(quotes(support("say")), ["Other quote about the same fact."]);
  assert.deepEqual(quotes(support("s2.row:summary:shortlist")), [proof.quote, "The source we used."]);
  assert.deepEqual([...supports.get(support("say")[0]).addresses], [say]);
  assert.deepEqual(input.lead, { task: "Send companies to our CRM" });
});

test("all new text goes to a separate verify request and a clean draft passes", async () => {
  const env = setup();
  assert.ok(env.codeTheses.every(({ verdict }) => verdict === "supported"), JSON.stringify(env.codeTheses));
  const calls = [];
  const { result } = await run(env, verifier({ calls }));
  assert.equal(result.pass, true, JSON.stringify(result));
  assert.equal(result.draftId, "draft-pair");
  const [input] = calls;
  assert.equal(input.stage, "verify");
  assert.deepEqual(input.text.map(({ locator }) => locator), ["s2.row:summary:shortlist", "title", "leadSays[0]", "leadSays[1]", "leadSays[2]", "leadSays[3]", "leadSays[4]", "say", "points[0]", "points[1]", "ask"]);
  // No build history: no rows, scenarios, situations, conditions or model reasoning.
  for (const field of ["rows", "scenarios", "situations", "conditions", "cards", "gaps"]) assert.ok(!(field in input), field);
  assert.ok(!JSON.stringify(input).includes("W_A"));
});

test("a hidden saving in ask, an unmarked claim in say and a wrong comparison are found", async () => {
  const savings = setup({ ask: "How much will you save by switching to Snitcher?" });
  const ask = await run(savings, verifier({ edit: (reviews) => {
    review(reviews, "ask").fragments.push({ text: "save by switching to Snitcher", supportKeys: [], calculationKey: "", verdict: "unsupported" });
    review(reviews, "ask").usable = false;
    return reviews;
  } }));
  assert.equal(ask.result.pass, false);
  assert.deepEqual(ask.result.theses.find(({ locator }) => locator === "ask"), { materialKey: CARD, locator: "ask", verdict: "unsupported", note: "unmarked_claim" });

  const unmarked = setup({ say: "Our Scale plan sends companies to HubSpot automatically. It is the cheapest tool." });
  const say = await run(unmarked, verifier({ edit: (reviews) => {
    review(reviews, "say").fragments.push({ text: "It is the cheapest tool", supportKeys: [], calculationKey: "", verdict: "unsupported" });
    return reviews;
  } }));
  assert.equal(say.result.pass, false);
  assert.ok(say.result.theses.some(({ locator, verdict }) => locator === "say" && verdict === "unsupported"));

  const comparison = await run(setup({ section2: "Choose Snitcher when a rep must not click: Scale sends automatically." }), verifier({ edit: (reviews) => {
    review(reviews, "s2.row:summary:shortlist").fragments[0].verdict = "unsupported";
    return reviews;
  } }));
  assert.equal(comparison.result.pass, false);
  assert.deepEqual(comparison.result.theses.find(({ materialKey }) => materialKey === DOC).note, "meaning");
});

test("a neutral question passes without any support", async () => {
  const env = setup({ ask: "Which plan did they quote?" });
  const { result } = await run(env, verifier());
  assert.equal(result.pass, true);
});

test("a missing address, a conflict with code, an extra support and a broken call block the release", async () => {
  const missing = await run(setup(), verifier({ edit: (reviews) => reviews.filter(({ locator }) => locator !== "points[1]") }));
  assert.equal(missing.result.pass, false);
  assert.ok(missing.result.formatErrors.includes(`${CARD}|points[1]: missing_review`));

  // The model cannot lift a code verdict.
  const stale = setup();
  stale.bases.versions.get("v:a.crm.starter").status = "superseded";
  const conflict = await run(stale, verifier());
  assert.equal(conflict.result.pass, false);
  assert.equal(conflict.result.theses.find(({ locator }) => locator === "points[0]@0-22").verdict, "stale");

  // A fragment citing a support of another part of the text.
  const extra = await run(setup(), verifier({ edit: (reviews) => {
    const point = review(reviews, "points[1]");
    point.fragments[0].supportKeys = [...point.fragments[0].supportKeys, review(reviews, "say").fragments[0].supportKeys[0]];
    return reviews;
  } }));
  assert.ok(extra.result.formatErrors.some((error) => error.endsWith("extra_support")));

  // A fragment that is not in the text, or a part left unreviewed.
  const invented = await run(setup(), verifier({ edit: (reviews) => {
    review(reviews, "say").fragments[0].text = "creates companies in HubSpot";
    return reviews;
  } }));
  assert.ok(invented.result.formatErrors.some((error) => error.endsWith("fragment_not_in_text")));
  assert.ok(invented.result.formatErrors.some((error) => error.endsWith("uncovered_link")));

  // A broken call is a technical failure, not a pass.
  const broken = await run(setup(), async () => { throw Object.assign(new Error("deadline_exceeded"), { code: "deadline_exceeded" }); });
  assert.equal(broken.result.pass, false);
  assert.equal(broken.technical, "deadline_exceeded");
  assert.ok(broken.result.formatErrors.includes("verification_failed"));
});

test("an editorial problem without a claim goes to format errors", async () => {
  const { result } = await run(setup(), verifier({ edit: (reviews) => {
    review(reviews, "title").usable = false;
    review(reviews, "title").problem = "Sounds unnatural.";
    return reviews;
  } }));
  assert.equal(result.pass, false);
  assert.ok(result.formatErrors.includes(`${CARD} title: editorial`));
  assert.ok(!JSON.stringify(result).includes("Sounds unnatural"), "free text of the verifier stays inside");
});

test("a foreign verdict stops before the model; one edited card is checked as a draft", async () => {
  const foreign = setup();
  foreign.draft.theses.push({ materialKey: CARD, locator: "ask", claimVersionIds: ["v:c.manager"] });
  foreign.bases.versions.set("v:c.manager", { productId: ids.charlie, status: "active", fact: { predicate: "support.staffing", subject: {}, conditions: {}, value: { type: "text", text: "x" }, evidence: [] } });
  const calls = [];
  const stopped = await run(foreign, verifier({ calls }));
  assert.equal(stopped.stopped, "foreign");
  assert.equal(calls.length, 0, "foreign content never reaches the model");
  assert.equal(stopped.result.pass, false);

  // A future sales-manager edit arrives as a draft with one card and no document.
  const edited = setup({ say: "With Scale, new companies go to HubSpot automatically." });
  delete edited.draft.document;
  edited.texts.delete(addressKey(DOC, "s2.row:summary:shortlist"));
  edited.draft.theses = edited.draft.theses.filter(({ materialKey }) => materialKey === CARD);
  const { result } = await run(edited, verifier());
  assert.equal(result.pass, true, JSON.stringify(result));

  // Card format is checked on the whole set, including other saved cards.
  const twoSummaries = setup();
  const summary = { ...twoSummaries.draft.cards[0], id: "leadfeeder.summary.shortlist", topic: "summary" };
  twoSummaries.draft.cards = [summary];
  const format = await verifyDraft({ ...twoSummaries, otherCards: [{ ...summary, id: "leadfeeder.summary.other" }], call: verifier() });
  assert.ok(format.result.formatErrors.some((error) => error.includes("more than one summary")));
});

// Review of task 16 (26.12.2026): each case below passed or crashed on b52deb5.

test("an invalid verifier answer is a technical failure, and a duplicate review never lifts a verdict", async () => {
  // The adapter validates too, but the merge must not depend on it.
  const duplicate = await run(setup({ ask: "How much will you save by switching to Snitcher?" }), async ({ input }) => {
    const reviews = input.text.map(({ materialKey, locator, text }) => ({ materialKey, locator, fragments: [{ text, supportKeys: [], calculationKey: "", verdict: locator === "ask" ? "unsupported" : "supported" }], usable: locator !== "ask", problem: "" }));
    return { reviews: [...reviews, { ...review(reviews, "ask"), fragments: [], usable: true }] };
  });
  assert.equal(duplicate.result.pass, false);
  assert.equal(duplicate.technical, "invalid_response");

  const empty = await run(setup(), async () => ({}));
  assert.equal(empty.result.pass, false);
  assert.equal(empty.technical, "invalid_response");
  assert.ok(empty.result.formatErrors.includes("verification_failed"));
});

test("a claim without any link stays unsupported even when the verifier calls it supported", async () => {
  const env = setup({ ask: "Did you know Leadfeeder doubled its price last year?" });
  const { result } = await run(env, verifier({ edit: (reviews) => {
    review(reviews, "ask").fragments.push({ text: "Leadfeeder doubled its price last year", supportKeys: [], calculationKey: "", verdict: "supported" });
    return reviews;
  } }));
  assert.equal(result.pass, false);
  assert.deepEqual(result.theses.find(({ locator }) => locator === "ask"), { materialKey: CARD, locator: "ask", verdict: "unsupported", note: "unmarked_claim" });
});

test("a confirmed line of the lead needs no link; a false premise in it is still refused", async () => {
  const check = (verdict) => run(setup(), verifier({ edit: (reviews) => {
    const key = review(reviews, "points[1]").fragments[0].supportKeys[0];
    review(reviews, "leadSays[0]").fragments.push({ text: "Leadfeeder already syncs with HubSpot", supportKeys: [key], calculationKey: "", verdict });
    return reviews;
  } }));
  assert.equal((await check("supported")).result.pass, true);
  const { result } = await check("unsupported");
  assert.equal(result.pass, false);
  assert.deepEqual(result.theses.find(({ locator }) => locator === "leadSays[0]"), { materialKey: CARD, locator: "leadSays[0]", verdict: "unsupported", note: "unmarked_claim" });
});

test("every text of a draft card is reviewed exactly as it will be released", async () => {
  const skipped = setup();
  skipped.texts.delete(addressKey(CARD, "title"));
  const title = await run(skipped, verifier());
  assert.equal(title.result.pass, false);
  assert.ok(title.result.formatErrors.includes(`${CARD}|title: text_not_reviewed`));

  const lead = setup();
  lead.texts.delete(addressKey(CARD, "leadSays[2]"));
  const leadSays = await run(lead, verifier());
  assert.ok(leadSays.result.formatErrors.includes(`${CARD}|leadSays[2]: text_not_reviewed`));

  // The verifier read a neutral question, the card releases a promise.
  const swapped = setup({ ask: "Which plan did they quote?" });
  swapped.draft.cards[0].ask = "You will save 30% with Snitcher, right?";
  const ask = await run(swapped, verifier());
  assert.equal(ask.result.pass, false);
  assert.ok(ask.result.formatErrors.includes(`${CARD}|ask: text_not_reviewed`));
});

test("a citation of an unlinked calculation is an extra support; a repeated phrase is matched to its own part", async () => {
  const env = setup();
  env.draft.calculations = [{ key: "a-annual", formula: "monthly * 12", inputs: [{ name: "monthly", claimVersionId: "v:a.crm.scale", value: 1 }], result: { value: 12, unit: "usd" } }];
  const calc = await run(env, verifier({ edit: (reviews) => {
    review(reviews, "say").fragments[0].calculationKey = "a-annual";
    return reviews;
  } }));
  assert.equal(calc.result.pass, false);
  assert.ok(calc.result.formatErrors.includes(`${CARD}|say: extra_support`));

  // "send" is in both parts of points[0]; the quote for the Scale part is its second occurrence.
  const repeated = await run(setup(), verifier({ edit: (reviews) => {
    review(reviews, "points[0]").fragments[1].text = "send";
    return reviews;
  } }));
  assert.equal(repeated.result.pass, true, JSON.stringify(repeated.result));
});

test("a rebuilt card keeps its id and replaces the saved one in the format check", async () => {
  const env = setup();
  const saved = { ...env.draft.cards[0], say: "Older wording of the same situation." };
  const { result } = await verifyDraft({ draft: env.draft, texts: env.texts, bases: env.bases, otherCards: [saved], call: verifier() });
  assert.deepEqual(result.formatErrors, []);
  assert.equal(result.pass, true);
});
