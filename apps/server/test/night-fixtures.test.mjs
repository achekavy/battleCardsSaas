import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  addDays,
  expected,
  fakeClock,
  fakeFetch,
  fakeLookup,
  fakeModel,
  nights,
  outcomeOn,
  site,
} from "./helpers/night.mjs";

const { scenarios } = expected;

function allEntries() {
  return Object.values(scenarios).flatMap((scenario) => scenario.nights ?? []);
}

// What the reader saw for an entry. A reserve reading comes from the scripted web reply, because our server could not reach the page.
async function bodyFor(entry) {
  if (entry.via === "reserve") {
    const reply = nights.modelReplies[`${entry.night}:${entry.modelCalls[0]}`];
    return site.pages[entry.page].variants[reply.variant];
  }
  return (await fakeFetch(site.pages[entry.page].url, entry.night)).body;
}

test("DoD 1–4 and 6 have scenarios, DoD 5 is explicitly deferred", () => {
  assert.deepEqual(Object.keys(expected.dod), ["1", "2", "3", "4", "5", "6"]);
  assert.equal(expected.dod["5"].status, "deferred");
  for (const n of ["1", "2", "3", "4", "6"]) {
    assert.equal(expected.dod[n].status, "covered", `DoD ${n}`);
    assert.ok(expected.dod[n].scenarios.length > 0, `DoD ${n}`);
    for (const name of expected.dod[n].scenarios) assert.equal(scenarios[name]?.dod, n, `DoD ${n}: ${name}`);
  }
  const listed = Object.values(expected.dod).flatMap((item) => item.scenarios ?? []);
  assert.deepEqual([...listed].sort(), Object.keys(scenarios).sort());
});

test("every scenario has at least one negative example", () => {
  for (const [name, scenario] of Object.entries(scenarios)) {
    assert.ok(scenario.negatives?.length > 0, name);
  }
});

test("page schedules are contiguous, cover every site page and use known variants", () => {
  assert.deepEqual(Object.keys(nights.schedule).sort(), Object.keys(site.pages).sort());
  for (const [key, segments] of Object.entries(nights.schedule)) {
    let previous;
    for (const segment of segments) {
      const outcome = segment.outcome ?? "read";
      assert.ok(["read", "empty", "unreachable", "blocked", "timeout"].includes(outcome), `${key}: ${outcome}`);
      assert.ok(segment.from <= segment.to, `${key}: ${segment.from}`);
      if (outcome === "read" || outcome === "empty") assert.ok(site.pages[key].variants[segment.variant], `${key}: ${segment.variant}`);
      if (previous) assert.equal(segment.from, addDays(previous.to, 1), `${key}: gap or overlap at ${segment.from}`);
      previous = segment;
    }
  }
});

test("six nights give 6 attempts, 4 observations, 2 versions and 1 change", () => {
  const six = scenarios.six_nights;
  assert.deepEqual(
    six.nights.map(({ night }) => night),
    [0, 1, 2, 3, 4, 5].map((i) => addDays("2027-03-01", i)),
  );
  const counted = {
    attempts: six.nights.length,
    observations: six.nights.filter(({ observation }) => observation).length,
    versions: new Set(six.nights.map(({ version }) => version)).size,
    changes: six.nights.filter(({ change }) => change).length,
  };
  assert.deepEqual(counted, { attempts: 6, observations: 4, versions: 2, changes: 1 });
  assert.deepEqual(six.totals, counted);
});

test("version dates of the six nights match the PRD example", () => {
  const { nights: list, versionDates } = scenarios.six_nights;
  const observedOn = (version) => list.filter((e) => e.observation && e.version === version).map((e) => e.night);
  assert.equal(versionDates.v1.first, observedOn("v1")[0]);
  assert.equal(versionDates.v1.last, observedOn("v1").at(-1));
  assert.equal(versionDates.v2.first, observedOn("v2")[0]);
  assert.equal(versionDates.v2.last, observedOn("v2").at(-1));
  assert.equal(versionDates.v1.supersededOn, versionDates.v2.first);
  assert.equal(versionDates.v2.changeDetectedOn, versionDates.v2.first);
});

test("in nights 2–6 the model is called only on the changed night", () => {
  const called = scenarios.six_nights.nights
    .filter(({ via, modelCalls }) => via === "watch" && modelCalls.length > 0)
    .map(({ night }) => night);
  assert.deepEqual(called, ["2027-03-04"]);
});

test("every claimed quote is verbatim on the page of that night", async () => {
  for (const entry of allEntries()) {
    if (!entry.positive) {
      assert.notEqual(entry.observation, true, `${entry.night} ${entry.page}: observation without a quote`);
      continue;
    }
    assert.equal(entry.outcome, "read", `${entry.night} ${entry.page}: a claim needs a read page`);
    const body = await bodyFor(entry);
    assert.ok(body.includes(entry.positive.quote), `${entry.night} ${entry.page}: quote not on page`);
  }
  for (const [key, reply] of Object.entries(nights.modelReplies)) {
    const [night] = key.split(":");
    for (const finding of reply.findings ?? []) {
      const body = reply.web
        ? site.pages[finding.page].variants[reply.variant]
        : (await fakeFetch(site.pages[finding.page].url, night)).body;
      assert.ok(body.includes(finding.quote), `${key}: quote not on ${finding.page}`);
    }
  }
});

test("non-reserve entries agree with the page schedule", () => {
  for (const entry of allEntries()) {
    if (entry.via === "reserve") continue;
    assert.equal(entry.outcome, outcomeOn(entry.page, entry.night), `${entry.via} ${entry.night} ${entry.page}`);
  }
});

test("every scripted model call has a reply, and every reply is used by an expectation", () => {
  const used = new Set(allEntries().flatMap(({ night, modelCalls }) => modelCalls.map((call) => `${night}:${call}`)));
  for (const key of used) assert.ok(nights.modelReplies[key], `no reply for ${key}`);
  for (const key of Object.keys(nights.modelReplies)) assert.ok(used.has(key), `reply not used: ${key}`);
});

test("night statuses follow page outcomes: done, partial, failed, skipped", () => {
  const plan = scenarios.night_plan;
  const statusOf = (pages) => {
    if (pages.length === 0) return "skipped";
    const read = pages.filter((key) => outcomeOn(key, plan.night) === "read").length;
    return read === pages.length ? "done" : read === 0 ? "failed" : "partial";
  };
  const derived = Object.fromEntries(
    Object.entries(expected.products).map(([id, { pages }]) => [id, statusOf(pages)]),
  );
  assert.deepEqual(derived, plan.productStatus);
  assert.equal(Object.keys(expected.products).length, plan.plannedProducts);
  assert.deepEqual([...new Set(Object.values(derived))].sort(), ["done", "failed", "partial", "skipped"]);
});

test("release failure: withdrawal after 30 minutes, retry 30 minutes later, W_B untouched", () => {
  const { timeline, withdrawalAfterMinutes, retryAfterWithdrawalMinutes, timeToFixMinutes } = scenarios.release_failure;
  const minutes = (from, to) => (Date.parse(to) - Date.parse(from)) / 60_000;
  const detected = timeline.find(({ event }) => event === "change_detected").at;
  const withdrawal = timeline.find(({ reason }) => reason === "withdrawal");
  const retry = timeline.find(({ reason }) => reason === "retry");
  const times = timeline.map(({ at }) => Date.parse(at));
  assert.deepEqual(times, [...times].sort((a, b) => a - b));
  assert.equal(minutes(detected, withdrawal.at), withdrawalAfterMinutes);
  assert.equal(minutes(withdrawal.at, retry.at), retryAfterWithdrawalMinutes);
  assert.equal(minutes(detected, retry.at), timeToFixMinutes);
  assert.deepEqual(withdrawal.withdrawn, ["A_vs_B.price"]);
  assert.deepEqual(retry.rebuilt, withdrawal.withdrawn);
  assert.deepEqual(retry.kept, withdrawal.kept);
  assert.equal(timeline.filter(({ workspace, reason }) => workspace === "W_B" && reason === "withdrawal").length, 0);
});

test("a change rebuilds only the pairs it touches", () => {
  const tariff = scenarios.pair_effects.effects["B.enterprise_added_on_2027-03-09"];
  for (const part of tariff.untouched.W_A) assert.ok(!tariff.rebuild.W_A.includes(part), part);
});

test("future price takes effect on its date, expiry follows effective_to", () => {
  const { announcedOn, effectiveFrom, before, onDay } = scenarios.future_price;
  assert.ok(announcedOn < effectiveFrom);
  assert.ok(before.on < effectiveFrom);
  assert.equal(onDay.on, effectiveFrom);

  const expiry = scenarios.expiry_outage;
  const expiredOn = expiry.calendar.at.slice(0, 10);
  assert.equal(expiredOn, addDays(expiry.effectiveTo, 1));
  assert.equal(expiry.calendar.change, "expired");
  assert.ok(expiry.nights.some(({ night, outcome }) => night === expiredOn && outcome === "unreachable"));
});

test("repeated and late deliveries do not change the current value", () => {
  const { deliveries, lastConfirmedV1, currentAfterDeliveries, historyKeeps } = scenarios.duplicate_and_late;
  const firstBatch = deliveries.filter(({ batchId }) => batchId === "A-sla-2027-03-08");
  assert.equal(firstBatch.reduce((sum, delivery) => sum + delivery.changesCreated, 0), 1);
  const late = deliveries.find(({ observedOn }) => observedOn < lastConfirmedV1);
  assert.equal(late.changesCreated, 0);
  assert.equal(late.value, historyKeeps.value);
  assert.equal(currentAfterDeliveries.value, "99.95%");
});

test("isolation marks stay out of public fixtures", () => {
  const publicText = JSON.stringify([site, nights]);
  const marks = Object.values(expected.marks);
  assert.equal(new Set(marks).size, marks.length);
  for (const mark of marks) assert.ok(!publicText.includes(mark), mark);
});

test("site is synthetic: .example hosts over https, with one private-address control", () => {
  for (const page of Object.values(site.pages)) {
    const url = new URL(page.url);
    assert.equal(url.protocol, "https:");
    assert.ok(url.hostname.endsWith(".example"), url.hostname);
    assert.ok(fakeLookup(url.hostname).length > 0, url.hostname);
  }
  assert.deepEqual(fakeLookup("intranet.example"), ["10.1.2.3"]);
  for (const url of site.sitemap.urls) assert.equal(new URL(url).hostname, "alpha.example");
});

test("fake transport returns the scripted status for each outcome", async () => {
  const beta = site.pages["B.pricing"].url;
  assert.equal((await fakeFetch(beta, "2027-03-01")).status, 200);
  assert.equal((await fakeFetch(beta, "2027-03-03")).status, 503);
  assert.equal((await fakeFetch(site.pages["C.pricing"].url, "2027-03-04")).status, 403);
  await assert.rejects(fakeFetch(beta, "2027-03-06"), { code: "ETIMEDOUT" });
});

test("fake model answers by night and call, and fails on an unscripted call", async () => {
  const model = fakeModel();
  const reply = await model.call("2027-03-04", "recheck:B.pricing");
  assert.equal(reply.findings[0].claim, "B.pro_price");
  await assert.rejects(model.call("2027-03-03", "recheck:B.pricing"), /No scripted reply/);
});

test("fake clock moves in UTC with the fixture time format", () => {
  const clock = fakeClock("2027-03-04T02:14:00Z");
  clock.advance(30);
  assert.equal(clock.now(), "2027-03-04T02:44:00Z");
});

test("fixture helper imports only Node built-ins, never application code", () => {
  const source = readFileSync(new URL("./helpers/night.mjs", import.meta.url), "utf8");
  const specifiers = [...source.matchAll(/from\s+["']([^"']+)["']/g)].map(([, specifier]) => specifier);
  assert.ok(specifiers.length > 0);
  assert.deepEqual(specifiers.filter((specifier) => !specifier.startsWith("node:")), []);
});
