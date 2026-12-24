import assert from "node:assert/strict";
import test from "node:test";
import {
  validateComparisonRequest,
  validateMaterialDraft,
  validatePairContract,
  validateRebuildJob,
  validateRelease,
  validateVerificationResult,
} from "../src/contracts/pair.mjs";

const clone = (value) => structuredClone(value);

function rejectsAt(validate, value, path) {
  assert.throws(() => validate(value), (error) => {
    assert.equal(error.name, "ContractError");
    assert.ok(
      error.issues.some((issue) => issue.path === path),
      `expected an issue at ${path}, got ${JSON.stringify(error.issues)}`,
    );
    return true;
  });
}

const card = {
  id: "rival.integrations.hubspot",
  topic: "integrations",
  title: "\"Rival pushes companies into HubSpot automatically.\"",
  leadSays: [
    "Rival creates HubSpot companies for us.",
    "Do you sync with HubSpot?",
    "Our CRM is HubSpot, can you push leads there?",
    "Rival's HubSpot integration looked deeper.",
    "We don't want to copy companies by hand.",
  ],
  say: "On Scale we send identified companies to HubSpot automatically; on Starter a rep sends them with one click.",
  points: [
    "Starter: manual send to CRM; Scale: automatic send.",
    "Rival creates companies through its automation add-on.",
  ],
  ask: "Which plan did they quote for the HubSpot automation?",
  sources: [{ url: "https://seller.example/pricing", checkedAt: "2026-12-21", kind: "public" }],
};

const featureCard = {
  ...clone(card),
  id: "rival.feature.known-visitor",
  topic: "feature",
  feature: "known-visitor",
};

const request = {
  workspaceId: "ws-1",
  sellerProductId: "prod-a",
  competitor: { key: "rival", kind: "product", productId: "prod-b" },
  context: { leadTask: "Identify companies visiting the site", volume: "1000 identified-company/month", plans: ["plan-a-scale"], assumed: false },
  scope: { brief: true, document: true, topics: ["summary", "price", "feature", "integrations", "security", "implementation", "support", "reputation"] },
  asOf: "2026-12-24",
};

const partialRequest = {
  workspaceId: "ws-1",
  sellerProductId: "prod-a",
  competitor: { key: "rival", kind: "product", productId: "prod-b" },
  context: { assumed: true },
  scope: { brief: false, document: true, topics: ["integrations"] },
  current: {
    briefVersionId: "mv-brief-3",
    documentVersionId: "mv-doc-2",
    cards: [{ id: "rival.integrations.hubspot", versionId: "mv-card-7" }],
  },
  targets: [
    { materialKey: "doc:rival", locators: ["s6.row:hubspot", "s2@0-41"] },
    { materialKey: "rival.integrations.hubspot", locators: ["points[0]@0-38", "ask"] },
  ],
  asOf: "2026-12-24",
};

const briefDraft = {
  draftId: "draft-brief-1",
  workspaceId: "ws-1",
  brief: { sections: [{ n: 2, markdown: "Starter costs $49 per month [[e:ev-1]]." }, { n: 4, markdown: "Manual CRM send on Starter [[e:ev-3]]." }] },
  theses: [
    { materialKey: "brief", locator: "s2", claimVersionIds: ["cv-a-price"] },
    { materialKey: "brief", locator: "s4.row:hubspot", claimVersionIds: ["cv-a-crm"] },
  ],
  calculations: [],
  topicGaps: [],
  questions: [],
  basis: { sellerAsOf: "2026-12-24" },
  state: "partial",
};

const pairDraft = {
  draftId: "draft-pair-1",
  workspaceId: "ws-1",
  competitorKey: "rival",
  document: { sections: [{ n: 5, markdown: "Seller Scale: $2,988 per year [[e:ev-1]]." }, { n: 6, markdown: "| need | A | B |" }] },
  cards: [card, featureCard],
  theses: [
    { materialKey: "doc:rival", locator: "s5", claimVersionIds: ["cv-a-price"], calculationKey: "seller-annual" },
    { materialKey: "rival.integrations.hubspot", locator: "points[0]@0-27", claimVersionIds: ["cv-a-crm"] },
    { materialKey: "rival.integrations.hubspot", locator: "points[0]@29-52", claimVersionIds: ["cv-a-crm-scale"] },
    { materialKey: "rival.feature.known-visitor", locator: "points[1]", claimVersionIds: [], eventIds: ["event-waylay"] },
    { materialKey: "doc:rival", locator: "s1", claimVersionIds: [], assumption: "Main job inferred from both profiles" },
  ],
  calculations: [{
    key: "seller-annual",
    formula: "monthly * 12",
    inputs: [{ name: "monthly", claimVersionId: "cv-a-price", value: 249 }],
    result: { value: 2988, unit: "account", currency: "USD", period: "year" },
  }],
  topicGaps: [{ topic: "feature", feature: "advertising", reason: "Seller ad placement is not confirmed.", questionKeys: ["q-1"] }],
  questions: [{
    key: "q-1",
    productId: "prod-a",
    section: 4,
    predicate: "integration.action",
    subject: { system: "hubspot", object: "company", action: "create-in", mode: "automatic" },
    ask: "plans",
  }],
  basis: { sellerAsOf: "2026-12-24", competitorAsOf: "2026-12-24", briefVersionId: "mv-brief-3" },
  state: "partial",
};

const emptyPairDraft = {
  draftId: "draft-pair-empty",
  workspaceId: "ws-1",
  competitorKey: "rival",
  cards: [],
  theses: [],
  calculations: [],
  topicGaps: [],
  questions: [],
  basis: { sellerAsOf: "2026-12-24", competitorAsOf: "2026-12-24", briefVersionId: "mv-brief-3" },
  state: "not_ready",
  notReadyReason: "No shared job: confirm whether the lead needs a report or an automatic CRM handoff.",
};

const verification = {
  draftId: "draft-pair-1",
  pass: true,
  formatErrors: [],
  theses: [
    { materialKey: "doc:rival", locator: "s5", verdict: "supported" },
    { materialKey: "rival.integrations.hubspot", locator: "points[0]@0-27", verdict: "supported" },
  ],
};

const release = {
  workspaceId: "ws-1",
  n: 2,
  createdAt: "2026-12-24T02:00:00Z",
  reason: "fact_change",
  changeIds: ["change-1"],
  brief: { versionId: "mv-brief-3" },
  competitors: [
    { key: "rival", name: "Rival", productId: "prod-b", documentVersionId: "mv-doc-2", cards: [{ id: "rival.integrations.hubspot", versionId: "mv-card-7" }], state: "partial" },
    { key: "other", name: "Other", productId: "prod-c", cards: [], state: "not_ready", reason: "No shared job with the seller." },
  ],
};

const rebuildJobs = {
  targets: {
    workspaceId: "ws-1",
    changeIds: ["change-1", "change-2"],
    targets: [{ materialKey: "brief", locators: ["s2"] }, { materialKey: "rival.price.volume", locators: ["say", "points[1]@3-19"] }],
    reconsider: [],
    unsafe: [{ materialKey: "rival.price.volume", locator: "say" }],
  },
  reconsider: {
    workspaceId: "ws-1",
    changeIds: ["change-3"],
    targets: [],
    reconsider: [{ competitorKey: "rival", topic: "integrations" }, { competitorKey: "rival", topic: "feature", feature: "advertising" }],
    unsafe: [],
  },
  identity: {
    workspaceId: "ws-1",
    changeIds: ["change-4"],
    targets: [{ materialKey: "doc:rival", locators: ["s1", "s8"] }],
    reconsider: [{ competitorKey: "rival", topic: "reputation" }],
    unsafe: [{ materialKey: "doc:rival", locator: "s8" }],
  },
};

test("valid pair messages pass unchanged", () => {
  for (const [validate, message] of [
    [validateComparisonRequest, request],
    [validateComparisonRequest, partialRequest],
    [validateComparisonRequest, { ...clone(request), competitor: { key: "in-house", kind: "build", objectionContext: "We could build it ourselves" } }],
    [validateComparisonRequest, { ...clone(request), competitor: { key: "spreadsheets", kind: "status_quo" }, scope: { brief: false, document: false, topics: ["summary"], firstCardOnly: true } }],
    [validateMaterialDraft, briefDraft],
    [validateMaterialDraft, pairDraft],
    [validateMaterialDraft, emptyPairDraft],
    [validateMaterialDraft, { ...clone(briefDraft), state: "not_ready", notReadyReason: "No usable seller evidence yet." }],
    [validateMaterialDraft, { draftId: "draft-brief-empty", workspaceId: "ws-1", theses: [], calculations: [], topicGaps: [], questions: [], basis: { sellerAsOf: "2026-12-24" }, state: "not_ready", notReadyReason: "No usable seller evidence yet." }],
    [validateVerificationResult, verification],
    [validateVerificationResult, { draftId: "d", pass: false, formatErrors: ["/cards/0/say must have at most 30 words"], theses: [{ materialKey: "rival.price.volume", locator: "ask", verdict: "unsupported", note: "Implies savings without a calculation." }] }],
    [validateRelease, release],
    [validateRelease, { workspaceId: "ws-1", n: 1, createdAt: "2026-12-24T02:00:00.5Z", reason: "initial", changeIds: [], competitors: [] }],
    ...Object.values(rebuildJobs).map((job) => [validateRebuildJob, job]),
  ]) {
    const copy = clone(message);
    assert.equal(validate(copy), copy);
    assert.deepEqual(copy, message, "validation must not modify the message");
  }
});

test("all release reasons and verdicts are accepted", () => {
  for (const reason of ["initial", "fact_change", "gap_closed", "edit", "withdrawal", "retry"]) {
    validateRelease({ ...clone(release), reason });
  }
  for (const verdict of ["unsupported", "stale", "disputed", "foreign"]) {
    validateVerificationResult({ draftId: "d", pass: false, formatErrors: [], theses: [{ materialKey: "brief", locator: "s3", verdict }] });
  }
});

test("unknown contract is a programming error", () => {
  assert.throws(() => validatePairContract("Card", {}), /Unknown contract/);
});

test("extra nested fields are rejected", () => {
  const extra = clone(request);
  extra.competitor.name = "Rival";
  rejectsAt(validateComparisonRequest, extra, "/competitor/name");

  const extraCard = clone(pairDraft);
  extraCard.cards[0].sources[0].note = "x";
  rejectsAt(validateMaterialDraft, extraCard, "/cards/0/sources/0/note");

  const extraBasis = clone(pairDraft);
  extraBasis.basis.runId = "run-1";
  rejectsAt(validateMaterialDraft, extraBasis, "/basis/runId");

  const extraRelease = clone(release);
  extraRelease.competitors[0].cards[0].text = "copy";
  rejectsAt(validateRelease, extraRelease, "/competitors/0/cards/0/text");

  const extraJob = clone(rebuildJobs.targets);
  extraJob.unsafe[0].text = "old price";
  rejectsAt(validateRebuildJob, extraJob, "/unsafe/0/text");
});

test("dates, times and types are strict", () => {
  rejectsAt(validateComparisonRequest, { ...clone(request), asOf: "2026-02-30" }, "/asOf");
  rejectsAt(validateComparisonRequest, { ...clone(request), asOf: "2026-12-24T00:00:00Z" }, "/asOf");
  rejectsAt(validateRelease, { ...clone(release), createdAt: "2026-12-24T02:00:00+01:00" }, "/createdAt");
  rejectsAt(validateRelease, { ...clone(release), n: "2" }, "/n");
  rejectsAt(validateRelease, { ...clone(release), n: 0 }, "/n");

  const badCheckedAt = clone(pairDraft);
  badCheckedAt.cards[0].sources[0].checkedAt = "2026-13-01";
  rejectsAt(validateMaterialDraft, badCheckedAt, "/cards/0/sources/0/checkedAt");

  const stringValue = clone(pairDraft);
  stringValue.calculations[0].inputs[0].value = "249";
  rejectsAt(validateMaterialDraft, stringValue, "/calculations/0/inputs/0/value");

  rejectsAt(validateVerificationResult, { ...clone(verification), pass: "true" }, "/pass");
  rejectsAt(validateComparisonRequest, { ...clone(request), context: { assumed: "no" } }, "/context/assumed");
});

test("topics and states follow the card schema", () => {
  rejectsAt(validateComparisonRequest, { ...clone(request), scope: { ...request.scope, topics: ["pricing"] } }, "/scope/topics/0");

  const badTopic = clone(pairDraft);
  badTopic.cards[0].topic = "crm";
  rejectsAt(validateMaterialDraft, badTopic, "/cards/0/topic");

  const gapTopic = clone(pairDraft);
  gapTopic.topicGaps[0].topic = "pricing";
  rejectsAt(validateMaterialDraft, gapTopic, "/topicGaps/0/topic");

  const gapFeature = clone(pairDraft);
  gapFeature.topicGaps[0].topic = "price";
  rejectsAt(validateMaterialDraft, gapFeature, "/topicGaps/0/feature");

  const reconsiderFeature = clone(rebuildJobs.reconsider);
  reconsiderFeature.reconsider[0].feature = "hubspot";
  rejectsAt(validateRebuildJob, reconsiderFeature, "/reconsider/0/feature");

  rejectsAt(validateMaterialDraft, { ...clone(pairDraft), state: "done" }, "/state");
});

test("cards are validated by the generator schema, including sources", () => {
  const noSource = clone(pairDraft);
  noSource.cards[0].sources = [];
  rejectsAt(validateMaterialDraft, noSource, "/cards/0/sources");

  const missingSources = clone(pairDraft);
  delete missingSources.cards[0].sources;
  rejectsAt(validateMaterialDraft, missingSources, "/cards/0/sources");

  const noFeature = clone(pairDraft);
  delete noFeature.cards[1].feature;
  rejectsAt(validateMaterialDraft, noFeature, "/cards/1/feature");

  const longSay = clone(pairDraft);
  longSay.cards[0].say = Array.from({ length: 31 }, () => "word").join(" ");
  rejectsAt(validateMaterialDraft, longSay, "/cards/0/say");

  const duplicateCard = clone(pairDraft);
  duplicateCard.cards[1] = clone(card);
  rejectsAt(validateMaterialDraft, duplicateCard, "/cards/1/id");
});

test("empty identifiers are rejected", () => {
  rejectsAt(validateComparisonRequest, { ...clone(request), workspaceId: "" }, "/workspaceId");
  rejectsAt(validateMaterialDraft, { ...clone(pairDraft), draftId: "" }, "/draftId");
  rejectsAt(validateVerificationResult, { ...clone(verification), draftId: "" }, "/draftId");

  const emptyVersion = clone(pairDraft);
  emptyVersion.theses[0].claimVersionIds = [""];
  rejectsAt(validateMaterialDraft, emptyVersion, "/theses/0/claimVersionIds/0");

  const emptyChange = clone(rebuildJobs.targets);
  emptyChange.changeIds = [""];
  rejectsAt(validateRebuildJob, emptyChange, "/changeIds/0");

  const emptyCardVersion = clone(release);
  emptyCardVersion.competitors[0].cards[0].versionId = "";
  rejectsAt(validateRelease, emptyCardVersion, "/competitors/0/cards/0/versionId");
});

test("brief and pair drafts keep their own shape", () => {
  const briefWithCompetitor = { ...clone(briefDraft), competitorKey: "rival" };
  rejectsAt(validateMaterialDraft, briefWithCompetitor, "/brief");

  const briefWithSecondDate = clone(briefDraft);
  briefWithSecondDate.basis.competitorAsOf = "2026-12-24";
  rejectsAt(validateMaterialDraft, briefWithSecondDate, "/basis/competitorAsOf");

  const briefWithCards = { ...clone(briefDraft), cards: [] };
  rejectsAt(validateMaterialDraft, briefWithCards, "/cards");

  const pairWithoutBrief = clone(pairDraft);
  delete pairWithoutBrief.basis.briefVersionId;
  rejectsAt(validateMaterialDraft, pairWithoutBrief, "/basis/briefVersionId");

  const documentWithoutCompetitor = clone(pairDraft);
  delete documentWithoutCompetitor.competitorKey;
  rejectsAt(validateMaterialDraft, documentWithoutCompetitor, "/brief");

  const ninthSection = clone(pairDraft);
  ninthSection.document.sections[0].n = 9;
  rejectsAt(validateMaterialDraft, ninthSection, "/document/sections/0/n");

  const repeatedSection = clone(briefDraft);
  repeatedSection.brief.sections[1].n = 2;
  rejectsAt(validateMaterialDraft, repeatedSection, "/brief/sections/1/n");
});

test("not ready results carry a reason and nothing else does", () => {
  const noReason = clone(emptyPairDraft);
  delete noReason.notReadyReason;
  rejectsAt(validateMaterialDraft, noReason, "/notReadyReason");
  rejectsAt(validateMaterialDraft, { ...clone(pairDraft), notReadyReason: "x" }, "/notReadyReason");

  const releaseNoReason = clone(release);
  delete releaseNoReason.competitors[1].reason;
  rejectsAt(validateRelease, releaseNoReason, "/competitors/1/reason");

  const readyWithoutCards = clone(release);
  readyWithoutCards.competitors[0].cards = [];
  rejectsAt(validateRelease, readyWithoutCards, "/competitors/0/cards");

  const notReadyWithCards = clone(release);
  notReadyWithCards.competitors[1].cards = [{ id: "other.summary.shortlist", versionId: "v" }];
  rejectsAt(validateRelease, notReadyWithCards, "/competitors/1/cards");
});

test("thesis links, calculations and verdicts are consistent", () => {
  const bareLink = clone(pairDraft);
  bareLink.theses[0] = { materialKey: "doc:rival", locator: "s5", claimVersionIds: [] };
  rejectsAt(validateMaterialDraft, bareLink, "/theses/0");

  const badLocator = clone(pairDraft);
  badLocator.theses[0].locator = "s9";
  rejectsAt(validateMaterialDraft, badLocator, "/theses/0/locator");

  const badMaterial = clone(pairDraft);
  badMaterial.theses[0].materialKey = "doc:Rival";
  rejectsAt(validateMaterialDraft, badMaterial, "/theses/0/materialKey");

  const repeatedAddress = clone(pairDraft);
  repeatedAddress.theses[2].locator = "points[0]@0-27";
  rejectsAt(validateMaterialDraft, repeatedAddress, "/theses/2/locator");

  const twoSources = clone(pairDraft);
  twoSources.calculations[0].inputs[0].contextField = "volume";
  rejectsAt(validateMaterialDraft, twoSources, "/calculations/0/inputs/0");

  const noSource = clone(pairDraft);
  delete noSource.calculations[0].inputs[0].claimVersionId;
  rejectsAt(validateMaterialDraft, noSource, "/calculations/0/inputs/0");

  const passWithError = { ...clone(verification), formatErrors: ["/cards/0/ask must contain one question"] };
  rejectsAt(validateVerificationResult, passWithError, "/formatErrors");

  const passWithStale = clone(verification);
  passWithStale.theses[1].verdict = "stale";
  rejectsAt(validateVerificationResult, passWithStale, "/theses/1/verdict");

  rejectsAt(validateRelease, { ...clone(release), changeIds: [] }, "/changeIds");
});

test("requests and jobs reject ambiguous competitors and empty groups", () => {
  const productWithoutId = clone(request);
  delete productWithoutId.competitor.productId;
  rejectsAt(validateComparisonRequest, productWithoutId, "/competitor/productId");

  const buildWithId = clone(request);
  buildWithId.competitor = { key: "in-house", kind: "build", productId: "prod-b" };
  rejectsAt(validateComparisonRequest, buildWithId, "/competitor/productId");

  const emptyLocators = clone(rebuildJobs.targets);
  emptyLocators.targets[0].locators = [];
  rejectsAt(validateRebuildJob, emptyLocators, "/targets/0/locators");

  const repeatedTarget = clone(rebuildJobs.targets);
  repeatedTarget.targets[1] = { materialKey: "brief", locators: ["s3"] };
  rejectsAt(validateRebuildJob, repeatedTarget, "/targets/1/materialKey");

  rejectsAt(validateRebuildJob, { ...clone(rebuildJobs.targets), changeIds: [] }, "/changeIds");
});

test("addresses fit their material and claim ranges are not empty", () => {
  const cardWithSection = clone(pairDraft);
  cardWithSection.theses[3].locator = "s8";
  rejectsAt(validateMaterialDraft, cardWithSection, "/theses/3/locator");

  const documentWithCardField = clone(pairDraft);
  documentWithCardField.theses[0].locator = "say";
  rejectsAt(validateMaterialDraft, documentWithCardField, "/theses/0/locator");

  const pointOutOfRange = clone(pairDraft);
  pointOutOfRange.theses[1].locator = "points[3]";
  rejectsAt(validateMaterialDraft, pointOutOfRange, "/theses/1/locator");

  const emptyRange = clone(pairDraft);
  emptyRange.theses[1].locator = "points[0]@27-27";
  rejectsAt(validateMaterialDraft, emptyRange, "/theses/1/locator");

  const reversedRange = clone(partialRequest);
  reversedRange.targets[0].locators[1] = "s2@41-0";
  rejectsAt(validateComparisonRequest, reversedRange, "/targets/0/locators/1");

  const targetWithCardField = clone(partialRequest);
  targetWithCardField.targets[0].locators[0] = "ask";
  rejectsAt(validateComparisonRequest, targetWithCardField, "/targets/0/locators/0");

  const unsafeWithSection = clone(rebuildJobs.targets);
  unsafeWithSection.unsafe[0].locator = "s2";
  rejectsAt(validateRebuildJob, unsafeWithSection, "/unsafe/0/locator");

  const verdictWithSection = clone(verification);
  verdictWithSection.theses[1].locator = "s5";
  rejectsAt(validateVerificationResult, verdictWithSection, "/theses/1/locator");
});

test("messages refer only to their own pair and draft", () => {
  const sellerFactInPair = clone(pairDraft);
  sellerFactInPair.theses[0].materialKey = "brief";
  rejectsAt(validateMaterialDraft, sellerFactInPair, "/theses/0/materialKey");

  const otherPairDocument = clone(pairDraft);
  otherPairDocument.theses[0].materialKey = "doc:other";
  rejectsAt(validateMaterialDraft, otherPairDocument, "/theses/0/materialKey");

  const cardOutsideDraft = clone(pairDraft);
  cardOutsideDraft.theses[1].materialKey = "rival.price.volume";
  rejectsAt(validateMaterialDraft, cardOutsideDraft, "/theses/1/materialKey");

  const documentLinkInBrief = clone(briefDraft);
  documentLinkInBrief.theses[0].materialKey = "doc:rival";
  rejectsAt(validateMaterialDraft, documentLinkInBrief, "/theses/0/materialKey");

  const otherCompetitorCard = clone(pairDraft);
  otherCompetitorCard.cards[1].id = "other.feature.known-visitor";
  rejectsAt(validateMaterialDraft, otherCompetitorCard, "/cards/1/id");

  const missingCalculation = clone(pairDraft);
  missingCalculation.theses[0].calculationKey = "seller-monthly";
  rejectsAt(validateMaterialDraft, missingCalculation, "/theses/0/calculationKey");

  const missingQuestion = clone(pairDraft);
  missingQuestion.topicGaps[0].questionKeys = ["q-2"];
  rejectsAt(validateMaterialDraft, missingQuestion, "/topicGaps/0/questionKeys/0");

  const otherPairTarget = clone(partialRequest);
  otherPairTarget.targets[1].materialKey = "other.integrations.hubspot";
  rejectsAt(validateComparisonRequest, otherPairTarget, "/targets/1/materialKey");

  const otherPairCurrent = clone(partialRequest);
  otherPairCurrent.current.cards[0].id = "other.integrations.hubspot";
  rejectsAt(validateComparisonRequest, otherPairCurrent, "/current/cards/0/id");

  const releaseOtherCard = clone(release);
  releaseOtherCard.competitors[0].cards[0].id = "other.integrations.hubspot";
  rejectsAt(validateRelease, releaseOtherCard, "/competitors/0/cards/0/id");
});
