import assert from "node:assert/strict";
import test from "node:test";
import { factsOf } from "../src/pair/conditions.mjs";
import { buildPair, PairError, preparePair } from "../src/pair/comparison.mjs";
import { TABLE_GROUPS } from "../src/pair/document.mjs";
import { validateModelResponse } from "../src/pair/model-schemas.mjs";
import { fixtureEvidence, fixtureSnapshot, loadPairFixtures } from "./helpers/pair.mjs";

const { profiles, expected, scenarios: fixtureScenarios } = loadPairFixtures();
const snapshot = (key, claims = expected.snapshots[key].facts) => fixtureSnapshot(profiles, key, { claims, events: expected.snapshots[key].events });
const ids = Object.fromEntries(Object.entries(profiles.products).map(([key, { productId }]) => [key, productId]));
const evidence = fixtureEvidence(profiles);
const urls = new Map(Object.entries(profiles.evidence).map(([key, { page }]) => [`e:${key}`, profiles.pages[page].url]));
const part = (text, supportKeys = [], extra = {}) => ({ text, supportKeys, calculationKey: "", assumption: "", ...extra });

// The verified brief of the seller: its facts and stories, nothing else of the profile.
const briefOf = (product) => {
  const source = snapshot(product);
  return { versionId: `brief:${product}`, asOf: source.asOf, facts: factsOf(source), events: source.events };
};
// The same source function the release uses: every evidence URL once, public.
const sourcesOf = (links, chosen) => [...new Set(chosen.flatMap(({ evidenceIds }) => evidenceIds))]
  .map((id) => urls.get(id)).filter(Boolean)
  .filter((url, index, all) => all.indexOf(url) === index)
  .map((url) => ({ url, checkedAt: profiles.asOf, kind: "public" }));

function request(overrides = {}) {
  return {
    workspaceId: "W_A",
    sellerProductId: ids.alpha,
    competitor: { key: "leadfeeder", kind: "product", productId: ids.bravo },
    context: { leadTask: "Identify companies visiting the website and hand them to HubSpot", volume: "1000 identified-company/month", plans: ["Scale", "Activate"], assumed: false },
    scope: { brief: false, document: true, topics: ["summary", "price", "feature", "integrations", "security", "implementation", "support", "reputation"] },
    asOf: profiles.asOf,
    ...overrides,
  };
}

const fits = (topic, row) => {
  if (topic === "price") return row.section === 5;
  if (topic === "reputation") return row.section === 8;
  if (topic === "summary") return false;
  const group = { feature: "features", integrations: "integrations", security: "security", implementation: "implementation", support: "support" }[topic];
  return row.section === 6 && row.key.split(":")[1] === group;
};

// A stand-in model that answers from its input only, validated like the adapter.
function fakeModel({ calls, edit } = {}) {
  return async ({ stage, input, allowed }) => {
    calls?.push(structuredClone(input));
    const rows = [];
    const writes = (key) => !input.rowsToWrite || input.rowsToWrite.includes(key);
    for (const row of input.rows.filter(({ key }) => writes(key))) {
      for (const side of ["seller", "competitor"]) {
        if (row[side].length > 0) rows.push({ section: row.section, key: row.key, side, parts: [part(`${side === "seller" ? input.seller.name : input.competitor.name}: ${row.key.split(":").at(-1)}`, row[side].map(({ key }) => key))] });
      }
    }
    if (input.events.length > 0 && writes("s8.row:events")) rows.push({ section: 8, key: "s8.row:events", side: "both", parts: input.events.map((event, index) => part(`${index ? "; " : ""}${event.customer} ${event.kind}`, [event.key])) });
    const anyRow = input.rows.find((row) => row.seller.length > 0 && row.competitor.length > 0);
    const summaryKey = "s2.row:summary:shortlist";
    if (allowed.rowKeys.includes(summaryKey) && writes(summaryKey) && anyRow) {
      rows.push({ section: 2, key: summaryKey, side: "both", parts: [part("Both identify visiting companies", [anyRow.seller[0].key, anyRow.competitor[0].key])] });
    }
    const cards = [];
    const gaps = [];
    for (const situation of input.situations) {
      const base = situation.topic === "summary" ? [summaryKey] : rows.filter((row) => fits(situation.topic, row) && (situation.topic !== "feature" || row.key.includes(situation.feature))).map(({ key }) => key);
      const used = rows.filter((row) => base.includes(row.key)).flatMap((row) => row.parts.flatMap(({ supportKeys }) => supportKeys));
      if (base.length === 0 || used.length < 2 || (input.firstCardOnly && cards.length === 1)) {
        gaps.push({ topic: situation.topic, feature: situation.feature ?? "", code: "missing_data", explanation: `No proven ${situation.topic} difference yet.`, conditionKeys: [] });
        continue;
      }
      cards.push({
        situationKey: situation.key, topic: situation.topic, feature: situation.feature ?? "", rowKeys: [...new Set(base)],
        title: `"They look better on ${situation.topic}."`,
        leadSays: ["a one", "b two", "c three", "d four", "e five"],
        say: [part(`Here is what is proven about ${situation.topic}`, [used[0]])],
        points: [{ parts: [part("First proven point", [used[0]])] }, { parts: [part("Second proven point", [used[1]])] }],
        ask: [part("What matters most to you here?")],
      });
    }
    let value = { scenarios: [], rows, cards, gaps };
    if (edit) value = edit(value, input);
    validateModelResponse(stage, value, allowed);
    return value;
  };
}

function prepare(overrides = {}) {
  return preparePair({
    request: request(overrides.request), brief: overrides.brief ?? briefOf("alpha"), competitor: overrides.competitor ?? snapshot("bravo"),
    sellerName: "Snitcher", evidence, sellerSnapshot: overrides.sellerSnapshot, history: overrides.history,
  });
}
const build = (prepared, model, extra = {}) => buildPair({ prepared, call: model, sourcesOf, draftId: "draft-pair", workspaceId: "W_A", ...extra });

test("the input itself names every row key a card or a conclusion needs", async () => {
  let offered;
  const model = fakeModel();
  const calls = [];
  const { draft } = await build(prepare(), async (args) => {
    offered = new Set(args.allowed.rowKeys);
    calls.push(args.input);
    const value = await model(args);
    return { ...value, cards: value.cards.map((card) => ({ ...card, title: `“${card.title.slice(1, -1)}”` })) };
  });
  const [{ situations }] = calls;
  assert.ok(situations.every(({ cardRows, conclusionRows }) => cardRows.length && Object.keys(conclusionRows).join() === "2,3,4,7"));
  for (const { cardRows, conclusionRows } of situations) for (const key of [...cardRows, ...Object.values(conclusionRows)]) assert.ok(offered.has(key), key);
  assert.deepEqual(situations.find(({ topic }) => topic === "summary").cardRows, ["s2.row:summary:shortlist"]);
  assert.ok(situations.filter(({ topic }) => topic === "price").every(({ cardRows }) => cardRows.every((key) => key.startsWith("s5."))));
  assert.ok(situations.filter(({ topic }) => topic === "reputation").every(({ cardRows }) => cardRows.includes("s8.row:events")));
  assert.ok(draft.cards.every(({ title }) => /^"[^“”]+"$/.test(title)), "curly quotes of the title become straight");
});

test("one build call produces the document and all cards", async () => {
  const calls = [];
  const { draft } = await build(prepare(), fakeModel({ calls }));
  assert.equal(calls.length, 1, "never one call per card");
  assert.equal(draft.competitorKey, "leadfeeder");
  assert.equal(draft.basis.briefVersionId, "brief:alpha");
  assert.ok(draft.cards.length >= 5, `${draft.cards.length} cards`);
  for (const topic of ["summary", "price", "feature", "integrations", "security", "reputation"]) assert.ok(draft.cards.some((card) => card.topic === topic), topic);
  assert.ok(draft.cards.every(({ id }) => id.startsWith("leadfeeder.")));
  assert.ok(draft.cards.every(({ sources }) => sources.length > 0 && sources.every(({ kind }) => kind === "public")));
  // The model never got the seller profile: only facts of the brief, by key.
  const text = JSON.stringify(calls[0]);
  for (const forbidden of ["W_A", "brief:alpha", "workspaceId"]) assert.ok(!text.includes(forbidden), forbidden);
  assert.ok(calls[0].rows.every(({ seller }) => seller.every(({ key }) => /^k\d+$/.test(key))));
});

test("section 6 has five groups and topics come from their own sections", async () => {
  const { draft } = await build(prepare(), fakeModel());
  const table = draft.document.sections.find(({ n }) => n === 6).markdown;
  for (const title of Object.values(TABLE_GROUPS)) assert.match(table, new RegExp(`### ${title}`));
  assert.match(table, /\| Need \| Snitcher \| Leadfeeder \|/);

  const price = draft.cards.find(({ topic }) => topic === "price");
  assert.ok(price, "a price card");
  const priceLinks = draft.theses.filter(({ materialKey }) => materialKey === price.id);
  assert.ok(priceLinks.length > 0 && priceLinks.every(({ claimVersionIds }) => claimVersionIds.every((id) => /^v:[ab]\./.test(id))));

  // A price card built on a table row is rejected.
  const wrong = fakeModel({ edit: (value) => {
    const card = value.cards.find(({ topic }) => topic === "price");
    card.rowKeys = [value.rows.find((row) => row.section === 6).key];
    return value;
  } });
  await assert.rejects(build(prepare(), wrong), { code: "wrong_section" });
});

test("the reversed pair swaps names and keeps the story direction", async () => {
  const calls = [];
  const prepared = preparePair({
    request: request({ workspaceId: "W_B", sellerProductId: ids.bravo, competitor: { key: "snitcher", kind: "product", productId: ids.alpha }, context: { assumed: true } }),
    brief: briefOf("bravo"), competitor: snapshot("alpha"), sellerName: "Leadfeeder", evidence,
  });
  const { draft } = await buildPair({ prepared, call: fakeModel({ calls }), sourcesOf, draftId: "draft-ba", workspaceId: "W_B" });
  assert.deepEqual([calls[0].seller.name, calls[0].competitor.name], ["Leadfeeder", "Snitcher"]);
  const waylay = calls[0].events.find(({ customer }) => customer === "Waylay");
  assert.equal(waylay.outcomeForSeller, "loss");
  assert.deepEqual(waylay.roles, [{ product: "Leadfeeder", role: "from" }, { product: "Snitcher", role: "to" }]);
  assert.ok(draft.cards.every(({ id }) => id.startsWith("snitcher.")));
});

test("an inferred job is marked as an assumption with links to both sides", async () => {
  const { draft } = await build(prepare({ request: { context: { assumed: true } } }), fakeModel());
  const section1 = draft.document.sections.find(({ n }) => n === 1).markdown;
  assert.match(section1, /^Assumption: The lead's job is inferred from both profiles:/);
  const link = draft.theses.find(({ locator }) => locator === "s1.row:assumption");
  assert.deepEqual(link.claimVersionIds, ["v:a.job", "v:b.job"]);
  assert.match(link.assumption, /inferred from both profiles/);
});

test("an empty answer gives a not-ready pair with its reason", async () => {
  const empty = fakeModel({ edit: (value) => ({ ...value, cards: [], gaps: [{ topic: "summary", feature: "", code: "no_shared_job", explanation: "No shared job: confirm whether the lead needs a report or an automatic CRM handoff.", conditionKeys: [] }] }) });
  const { draft } = await build(prepare(), empty);
  assert.equal(draft.state, "not_ready");
  assert.deepEqual(draft.cards, []);
  assert.match(draft.notReadyReason, /No shared job/);
  assert.match(draft.document.sections.find(({ n }) => n === 2).markdown, /Gap \(summary\): No shared job/);
});

test("first card only allows one card", async () => {
  const prepared = prepare({ request: { scope: { brief: false, document: true, topics: ["integrations", "summary"], firstCardOnly: true } } });
  const calls = [];
  const { draft } = await build(prepared, fakeModel({ calls }));
  assert.equal(calls[0].firstCardOnly, true);
  assert.equal(draft.cards.length, 1);
  const two = fakeModel({ edit: (value) => ({ ...value, cards: [value.cards[0], { ...value.cards[0], situationKey: calls[0].situations.find(({ key }) => key !== value.cards[0].situationKey).key, topic: calls[0].situations.find(({ key }) => key !== value.cards[0].situationKey).topic, rowKeys: value.cards[0].rowKeys }] }) });
  await assert.rejects(build(prepared, two), (error) => error.code === "too_many_cards" || error.code === "wrong_section");
});

test("stable IDs come from history; the model cannot rename a situation", async () => {
  const first = await build(prepare(), fakeModel());
  const history = first.situations.map(({ key, id }) => ({ key, id }));
  const again = await build(prepare({ history }), fakeModel());
  assert.deepEqual(again.draft.cards.map(({ id }) => id).sort(), first.draft.cards.map(({ id }) => id).sort());
});

test("seller facts outside the brief and third-product text are refused", async () => {
  // The competitor lists ISO 27001; the seller profile has it too, the brief does not: update the brief first.
  const brief = briefOf("alpha");
  brief.facts = brief.facts.filter(({ versionId }) => versionId !== "v:a.iso");
  const prepared = prepare({ brief, sellerSnapshot: snapshot("alpha") });
  assert.deepEqual(prepared.needsBriefUpdate, ["v:a.iso"]);
  // Without the seller profile at hand the pair is prepared from the brief alone.
  assert.equal(prepare({ brief }).needsBriefUpdate, undefined);
  await assert.rejects(build(prepared, fakeModel()), { code: "brief_update_required" });

  // Lead Forensics appears in a story of the data; it must not appear in the text.
  const leak = fakeModel({ edit: (value) => {
    value.rows[0].parts[0].text = "Adacta also looked at Lead Forensics";
    return value;
  } });
  await assert.rejects(build(prepare(), leak), (error) => error instanceof PairError && error.code === "foreign_text");

  // Requests outside the pair rules fail before any call.
  assert.throws(() => prepare({ request: { competitor: { key: "snitcher", kind: "product", productId: ids.alpha } }, competitor: snapshot("alpha") }), { code: "same_product" });
  assert.throws(() => prepare({ competitor: snapshot("charlie") }), { code: "foreign_snapshot" });
});

test("a targeted rebuild rewrites only the named card or document rows", async () => {
  const cardOnly = prepare({ request: { targets: [{ materialKey: "leadfeeder.integrations.hubspot" }] } });
  const calls = [];
  const { draft } = await build(cardOnly, fakeModel({ calls }));
  assert.deepEqual(calls[0].situations.map(({ key }) => key), ["integrations:hubspot/company/create-in"]);
  assert.deepEqual(draft.cards.map(({ id }) => id), ["leadfeeder.integrations.hubspot"]);
  // Only the card and the integration rows it rests on: no other document text is copied.
  assert.deepEqual(draft.document.sections.map(({ n }) => n), [6]);
  assert.ok(draft.theses.every(({ materialKey, locator }) => materialKey === "leadfeeder.integrations.hubspot" || locator.startsWith("s6.row:integrations:")));

  const rowOnly = prepare({ request: { targets: [{ materialKey: "doc:leadfeeder", locators: ["s6.row:security:iso-27001:competitor"] }] } });
  const rows = await build(rowOnly, fakeModel());
  assert.deepEqual(rows.draft.cards, []);
  assert.deepEqual(rows.draft.document.sections.map(({ n }) => n), [6]);
  assert.deepEqual([...new Set(rows.draft.theses.map(({ locator }) => locator))], ["s6.row:security:iso-27001:competitor"]);
});

// Review of task 13: each case below was reproduced on commit ae73c2a.

test("no text of a product outside the pair reaches the model, stories outside the pair give no rows", async () => {
  for (const [name, pair] of Object.entries(fixtureScenarios.pairs)) {
    const calls = [];
    const prepared = preparePair({
      request: request({ workspaceId: pair.workspace, sellerProductId: ids[pair.seller], competitor: { key: pair.competitorKey, kind: "product", productId: ids[pair.competitor] }, context: pair.context }),
      brief: briefOf(pair.seller), competitor: snapshot(pair.competitor), sellerName: "Seller", evidence,
    });
    await build(prepared, fakeModel({ calls }), { workspaceId: pair.workspace }).catch(() => {});
    const text = JSON.stringify(calls[0] ?? {}).toLowerCase();
    for (const marker of pair.thirdProductMarkers) assert.ok(!text.includes(marker.toLowerCase()), `${name}: ${marker}`);
  }
  // A against C: the Waylay switch is from B, its reason must not become a story against C.
  const charlie = preparePair({
    request: request({ competitor: { key: "lead-forensics", kind: "product", productId: ids.charlie }, context: { assumed: true } }),
    brief: briefOf("alpha"), competitor: snapshot("charlie"), sellerName: "Snitcher", evidence,
  });
  const versions = charlie.rows.flatMap((row) => [...row.seller, ...row.competitor]).map(({ versionId }) => versionId);
  assert.ok(!versions.includes("v:a.waylay.reason") && !versions.includes("v:a.waylay.outcome"), "Waylay case facts");
  assert.ok(charlie.limitations.some(({ versionId, reason }) => versionId === "v:a.waylay.reason" && reason === "story_outside_pair"));
  // A against B keeps them: the switch is between the two.
  assert.ok(prepare().rows.some((row) => row.seller.some(({ versionId }) => versionId === "v:a.waylay.reason")));
});

test("a card rests only on supports its rows actually used in the document", async () => {
  // The model did not write the known-visitors row, yet the card cites it.
  const unwritten = fakeModel({ edit: (value) => ({ ...value, rows: value.rows.filter(({ key }) => key !== "s6.row:features:known-visitors") }) });
  await assert.rejects(build(prepare(), unwritten), { code: "support_outside_rows" });
  // The row was written with one support; the card cites another offered support of that row.
  const narrowed = fakeModel({ edit: (value, input) => {
    const offered = input.rows.find(({ key }) => key === "s6.row:security:iso-27001");
    const competitorKeys = offered.competitor.map(({ key }) => key);
    const row = value.rows.find(({ key, side }) => key === "s6.row:security:iso-27001" && side === "seller");
    const card = value.cards.find(({ situationKey }) => situationKey === "security:document=iso-27001");
    value.rows = value.rows.filter((entry) => !(entry.key === "s6.row:security:iso-27001" && entry.side === "competitor"));
    card.rowKeys = ["s6.row:security:iso-27001"];
    card.points[1].parts = [part("They hold the same certificate", [competitorKeys[0]])];
    card.points[0].parts = [part("We hold it", [row.parts[0].supportKeys[0]])];
    card.say = [part("Both certified", [row.parts[0].supportKeys[0]])];
    return value;
  } });
  await assert.rejects(build(prepare(), narrowed), { code: "support_outside_rows" });
});

test("a one-side cell cites only its own side", async () => {
  const swapped = fakeModel({ edit: (value, input) => {
    const offered = input.rows.find(({ key }) => key === "s6.row:security:iso-27001");
    const row = value.rows.find(({ key, side }) => key === "s6.row:security:iso-27001" && side === "seller");
    row.parts = [part("Snitcher holds ISO 27001", [offered.competitor[0].key])];
    return value;
  } });
  await assert.rejects(build(prepare(), swapped), { code: "wrong_side" });
});

test("narrow topics stay in their own table group", async () => {
  const wrong = fakeModel({ edit: (value) => {
    const card = value.cards.find(({ topic }) => topic === "security");
    card.rowKeys = ["s6.row:features:known-visitors"];
    return value;
  } });
  await assert.rejects(build(prepare(), wrong), { code: "wrong_section" });
});

test("a targeted rebuild asks only for the rows it needs and keeps the pair partial", async () => {
  const calls = [];
  const { draft } = await build(prepare({ request: { targets: [{ materialKey: "leadfeeder.integrations.hubspot" }] } }), fakeModel({ calls }));
  assert.ok(Array.isArray(calls[0].rowsToWrite), "the model is told which rows to write");
  assert.ok(calls[0].rowsToWrite.every((key) => key.startsWith("s6.row:integrations:")), calls[0].rowsToWrite.join(" "));
  assert.equal(draft.state, "partial");
  // The card rests on rows rebuilt in the same operation; they travel with it, nothing else.
  const card = draft.cards[0];
  const docRows = new Set(draft.theses.filter(({ materialKey }) => materialKey === "doc:leadfeeder").map(({ locator }) => locator.split(":").slice(0, -1).join(":")));
  assert.ok(docRows.size > 0 && [...docRows].every((key) => key.startsWith("s6.row:integrations:")), [...docRows].join(" "));
  assert.ok(card);

  const rowOnly = await build(prepare({ request: { targets: [{ materialKey: "doc:leadfeeder", locators: ["s6.row:security:iso-27001:competitor"] }] } }), fakeModel({ calls }));
  assert.deepEqual(calls[1].rowsToWrite, ["s6.row:security:iso-27001"]);
  assert.equal(rowOnly.draft.state, "partial", "a row update does not make the pair not ready");
  assert.ok(!("notReadyReason" in rowOnly.draft));
  await assert.rejects(build(prepare({ request: { targets: [{ materialKey: "doc:leadfeeder", locators: ["s6.row:nothing"] }] } }), fakeModel()), { code: "unknown_locator" });
});

test("the answer is checked against the offered keys even if the caller did not", async () => {
  const unchecked = async () => ({ scenarios: [], rows: [], cards: [{ situationKey: "feature:invented", topic: "feature", feature: "invented", rowKeys: [], title: "\"x\"", leadSays: [], say: [], points: [], ask: [] }], gaps: [] });
  await assert.rejects(build(prepare(), unchecked), { name: "ModelResponseError" });
});

test("first card only rejects a second card as such", async () => {
  const prepared = prepare({ request: { scope: { brief: false, document: true, topics: ["integrations", "summary"], firstCardOnly: true } } });
  const two = fakeModel({ edit: (value, input) => {
    const other = input.situations.find(({ key }) => key !== value.cards[0].situationKey && key.startsWith("integrations:hubspot/company/send-to"));
    return { ...value, cards: [value.cards[0], { ...value.cards[0], situationKey: other.key, topic: other.topic, rowKeys: ["s6.row:integrations:hubspot:company:send-to"] }] };
  } });
  await assert.rejects(build(prepared, two), { code: "too_many_cards" });
});

test("an ID from the pair history is kept even when it differs from the default", async () => {
  const history = [{ key: "integrations:hubspot/company/create-in", id: "leadfeeder.integrations.hubspot-crm" }];
  const { draft, situations } = await build(prepare({ history }), fakeModel());
  assert.equal(situations.find(({ key }) => key === history[0].key)?.id, history[0].id);
  assert.ok(draft.cards.some(({ id }) => id === history[0].id));
});
