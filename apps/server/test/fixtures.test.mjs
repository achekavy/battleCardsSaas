import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const pages = JSON.parse(readFileSync(new URL("./fixtures/pages.json", import.meta.url), "utf8"));
const expected = JSON.parse(readFileSync(new URL("./fixtures/expected.json", import.meta.url), "utf8"));

function assertEvidenceReferences(value, path = "expected") {
  if (Array.isArray(value)) {
    value.forEach((entry, index) => assertEvidenceReferences(entry, `${path}[${index}]`));
    return;
  }

  if (value === null || typeof value !== "object") return;

  for (const [key, field] of Object.entries(value)) {
    const fieldPath = `${path}.${key}`;
    if (Array.isArray(field) && key.toLowerCase().endsWith("evidence")) {
      for (const reference of field) {
        assert.ok(Object.hasOwn(expected.evidence, reference), `${fieldPath}: unknown evidence ${reference}`);
      }
    } else {
      assertEvidenceReferences(field, fieldPath);
    }
  }
}

test("source fixtures have absolute public-looking URLs and distinct read records", () => {
  const reads = new Set();
  for (const [key, page] of Object.entries(pages)) {
    assert.equal(new URL(page.url).protocol, "https:", key);
    assert.equal(new Date(page.readAt).toISOString(), page.readAt.replace("Z", ".000Z"), key);
    const readKey = `${page.url} ${page.readAt}`;
    assert.ok(!reads.has(readKey), `Duplicate reading: ${readKey}`);
    reads.add(readKey);

    if (page.outcome === "unreachable") {
      assert.equal(page.text, undefined, key);
    } else {
      assert.ok(page.text?.trim(), key);
    }
    if (page.finalUrl) assert.notEqual(page.finalUrl, page.url, key);
  }
});

test("all positive evidence is quoted verbatim from the named read", () => {
  assert.ok(Object.keys(expected.evidence).length > 0);
  for (const [key, { page, quote }] of Object.entries(expected.evidence)) {
    assert.ok(pages[page]?.text, `${key}: missing page text`);
    assert.ok(quote.trim().length > 0 && Array.from(quote).length <= 500, key);
    assert.ok(pages[page].text.includes(quote), `${key}: quote not found on ${page}`);
  }
  assertEvidenceReferences(expected);
});

test("a single product has fixture expectations in all nine sections", () => {
  const { target, asOf, profileCount, sectionExamples, gaps, unsupportedAnswers, sameSnapshotOffline } = expected.standalone;
  assert.equal(target, pages.platform.url);
  assert.equal(profileCount, 1);
  assert.equal(unsupportedAnswers, 0);
  assert.equal(sameSnapshotOffline, true);
  assert.deepEqual(sectionExamples.map(({ n }) => n), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.ok(sectionExamples.some(({ status }) => status === "answered"));
  assert.ok(sectionExamples.some(({ status }) => status === "limited"));
  assert.ok(sectionExamples.some(({ status }) => status === "unchecked"));
  assert.ok(gaps.some(({ kind }) => kind === "not_found"));
  for (const { n, status, evidence, value } of sectionExamples) {
    assert.ok(evidence.every((key) => pages[expected.evidence[key].page].readAt.slice(0, 10) <= asOf));
    if (status === "unchecked") assert.deepEqual(evidence, []);
    else assert.ok(evidence.length > 0);
    if (n <= 7 && status !== "unchecked") assert.ok(value, `Section ${n}: missing expected value`);
  }
  assert.equal(sectionExamples[8].value, undefined, "Source checks do not produce facts");
  for (const gap of gaps) {
    if (gap.kind === "unchecked") assert.deepEqual(gap.checked, []);
    else assert.ok(gap.checked.length > 0 && gap.checked.every((page) => pages[page]?.text));
  }
});

test("identity controls cover shared domains, former names, redirects and corrections", () => {
  const { products, distinctProducts, lookup, nameHistory, closure, correction } = expected.identity;
  assert.deepEqual(distinctProducts, ["platform", "api", "competitor", "homonym"]);
  assert.equal(new URL(products.platform.officialUrls[0]).host, new URL(products.api.officialUrls[0]).host);
  assert.equal(products.platform.name, products.homonym.name);
  assert.notEqual(products.platform.vendor, products.homonym.vendor);
  assert.deepEqual(products.platform.formerNames, ["Northstar Router"]);
  assert.deepEqual(nameHistory.map(({ name }) => name), [null, "Northstar Router", "Relay"]);
  for (const { officialUrls, evidence } of Object.values(products)) {
    for (const url of officialUrls) {
      assert.ok(evidence.some((key) => expected.evidence[key].quote.includes(url)), `Unsupported official URL: ${url}`);
    }
  }
  const redirect = lookup.find(({ redirectPage }) => redirectPage);
  assert.equal(pages[redirect.redirectPage].finalUrl, pages.platform.url);
  assert.equal(redirect.product, null);
  assert.ok(closure.activeOn < closure.closedOn);
  assert.equal(closure.carriesTerms, false);
  assert.equal(correction.retainOriginalBindings, true);
  assert.ok(correction.unifiedOn < correction.distinctAgainOn);
});

test("six pricing attempts fix the confirmation and replacement timeline", () => {
  const { priceReads, counts, versions, unchangedSupport, retries } = expected.delivery;
  assert.deepEqual(priceReads.map(({ page }) => pages[page].readAt.slice(0, 10)), [
    "2026-03-01", "2026-03-02", "2026-03-03", "2026-03-04", "2026-03-05", "2026-03-06",
  ]);
  assert.deepEqual(priceReads.map(({ amount }) => amount), [49, 49, null, 59, 59, null]);
  assert.deepEqual(counts, { attempts: 6, observations: 4, versions: 2, replacements: 1 });
  for (const { page, amount } of priceReads) {
    if (amount === null) assert.equal(pages[page].outcome, "unreachable");
    else assert.ok(pages[page].text.includes(`US Starter — USD ${amount} per seat per month, billed annually.`));
  }
  for (const { firstConfirmedAt, lastConfirmedAt, evidence } of versions) {
    const reads = evidence.map((key) => pages[expected.evidence[key].page].readAt);
    assert.equal(firstConfirmedAt, reads[0]);
    assert.equal(lastConfirmedAt, reads.at(-1));
  }
  const late = retries.find((entry) => entry.case === "late_observation");
  assert.ok(pages[late.page].readAt < versions[0].lastConfirmedAt);
  assert.equal(late.lastConfirmedAt, versions[1].lastConfirmedAt);
  assert.equal(unchangedSupport.firstConfirmedAt, pages.support.readAt);
  assert.equal(unchangedSupport.lastConfirmedAt, pages.support.readAt);
});

test("date controls cover adoption, disputes, expiry and lost evidence", () => {
  const snapshots = new Map(expected.dated.snapshots.map((snapshot) => [snapshot.asOf, snapshot]));
  assert.equal(snapshots.size, expected.dated.snapshots.length);
  assert.equal(snapshots.get("2026-03-14").starterUsAnnual, 59);
  assert.equal(snapshots.get("2026-03-15").starterUsAnnual, 69);
  assert.equal(snapshots.get("2026-03-16").starterUsAnnual, null);
  assert.equal(snapshots.get("2026-03-16").conflict, true);
  assert.equal(snapshots.get("2026-03-18").starterUsAnnual, 69);
  assert.equal(snapshots.get("2026-03-18").conflict, false);
  assert.equal(snapshots.get("2026-03-20").proRate, 99);
  assert.equal(snapshots.get("2026-03-21").proRate, null);
  assert.equal(snapshots.get("2026-03-08").needsNewEvidence, true);
  assert.equal(snapshots.get("2026-03-08").lastConfirmedAt, "2026-03-05T09:00:00Z");
  for (const { asOf, starterUsAnnual, evidence, disputedEvidence = [], firstConfirmedAt, lastConfirmedAt } of snapshots.values()) {
    const reads = evidence.map((key) => pages[expected.evidence[key].page].readAt).sort();
    for (const key of [...evidence, ...disputedEvidence]) {
      assert.ok(pages[expected.evidence[key].page].readAt.slice(0, 10) <= asOf, `${asOf}: future evidence ${key}`);
    }
    if (starterUsAnnual === null) {
      assert.deepEqual(evidence, [], asOf);
    } else {
      assert.ok(reads.length > 0, asOf);
      assert.equal(firstConfirmedAt, reads[0], `${asOf}: missing first confirmation`);
      assert.equal(lastConfirmedAt, reads.at(-1), `${asOf}: missing latest confirmation`);
    }
  }
  assert.deepEqual(expected.dated.otherRates.map(({ value }) => value.type), ["money", "money", "closed_price", "money"]);
  assert.deepEqual(expected.dated.availability.map(({ value }) => value?.state ?? null), ["excluded", "yes", null]);
});

test("customer cases preserve the distinction between choosing and switching", () => {
  const { events, eventCount } = expected.customers;
  assert.equal(eventCount, 2);
  assert.equal(events.length, 2);
  const [choice, switchEvent] = events;
  assert.equal(choice.customer, "Adacta");
  assert.equal(choice.kind, "chose");
  assert.deepEqual(choice.participants, [
    { name: "Snitcher", role: "chosen" },
    { name: "Leadfeeder", role: "considered" },
    { name: "Lead Forensics", role: "considered" },
  ]);
  assert.equal(switchEvent.customer, "Waylay");
  assert.equal(switchEvent.kind, "switched");
  assert.deepEqual(switchEvent.participants, [
    { name: "Leadfeeder", role: "from" },
    { name: "Snitcher", role: "to" },
  ]);
  assert.ok(switchEvent.outcome.includes("for Waylay"));
  for (const event of events) {
    assert.equal(event.evidence.length, 2);
    assert.equal(event.independentCases, 1);
    const [primary, mirror] = event.evidence.map((key) => expected.evidence[key]);
    assert.notEqual(pages[primary.page].url, pages[mirror.page].url);
    assert.match(pages[mirror.page].text, /^Reprinted from the Snitcher customer story:/);
    assert.equal(mirror.quote, primary.quote);
    for (const field of ["reason", "period", "outcome"]) {
      const references = event[`${field}Evidence`] ?? [];
      if (event[field] === null) assert.deepEqual(references, []);
      else assert.ok(references.length > 0, `${event.customer}: missing ${field} evidence`);
      for (const key of references) {
        assert.equal(expected.evidence[key].page, primary.page);
        assert.ok(expected.evidence[key].quote.includes(event.customer));
      }
    }
  }
});

test("negative controls have source text without the forged claims", () => {
  const negatives = [...expected.dated.negativeAnswers, ...expected.customers.negativeAnswers];
  assert.ok(expected.dated.negativeAnswers.length > 0);
  assert.ok(expected.customers.negativeAnswers.length > 0);
  for (const { question, page, forgedQuote, reason, misusedEvidence = [] } of negatives) {
    assert.ok(pages[page]?.text, question);
    assert.ok(reason.trim() && forgedQuote.trim(), question);
    assert.ok(!pages[page].text.includes(forgedQuote), question);
    for (const key of misusedEvidence) {
      assert.equal(expected.evidence[key].page, page, question);
    }
  }
});
