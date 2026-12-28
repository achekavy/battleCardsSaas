// Stubs for nightly refresh tests: page transport, DNS, clock and scripted model.
// Imports only Node built-ins. Expectations come from fixtures, never from application code.
import { readFileSync } from "node:fs";

const read = (name) => JSON.parse(readFileSync(new URL(`../fixtures/night/${name}.json`, import.meta.url), "utf8"));

export const site = read("site");
export const nights = read("nights");
export const expected = read("expected");

export function addDays(date, days) {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

export function pageKeyByUrl(url) {
  const entry = Object.entries(site.pages).find(([, page]) => page.url === url);
  if (!entry) throw new Error(`Unknown page URL: ${url}`);
  return entry[0];
}

// The schedule segment that covers a night, e.g. { from, to, variant, outcome }.
export function segmentOn(pageKey, night) {
  const segment = (nights.schedule[pageKey] ?? []).find(({ from, to }) => from <= night && night <= to);
  if (!segment) throw new Error(`No schedule for ${pageKey} on ${night}`);
  return segment;
}

export function outcomeOn(pageKey, night) {
  return segmentOn(pageKey, night).outcome ?? "read";
}

// Fake transport: what our server gets from the site on a given night.
export async function fakeFetch(url, night) {
  const key = pageKeyByUrl(url);
  const segment = segmentOn(key, night);
  switch (segment.outcome ?? "read") {
    case "read":
    case "empty":
      return { status: 200, contentType: "text/html", body: site.pages[key].variants[segment.variant] };
    case "unreachable":
      return { status: 503, contentType: "text/html", body: "" };
    case "blocked":
      return { status: 403, contentType: "text/html", body: "" };
    case "timeout":
      throw Object.assign(new Error("timeout"), { code: "ETIMEDOUT" });
    default:
      throw new Error(`Unknown outcome for ${key}: ${segment.outcome}`);
  }
}

// Fake DNS: addresses for a host. Unknown hosts fail as in a real resolver.
export function fakeLookup(hostname) {
  const addresses = site.hosts[hostname];
  if (!addresses) throw Object.assign(new Error(`ENOTFOUND ${hostname}`), { code: "ENOTFOUND" });
  return addresses;
}

// Fake UTC clock. Minutes move it forward.
export function fakeClock(iso) {
  let ms = Date.parse(iso);
  return {
    now: () => new Date(ms).toISOString().replace(".000Z", "Z"),
    advance(minutes) {
      ms += minutes * 60_000;
    },
  };
}

// Scripted model: the reply is looked up by night and call (purpose:page). An unscripted call fails.
export function fakeModel() {
  const calls = [];
  return {
    calls,
    async call(night, call) {
      calls.push({ night, call });
      const reply = nights.modelReplies[`${night}:${call}`];
      if (!reply) throw new Error(`No scripted reply for ${night}:${call}`);
      return structuredClone(reply);
    },
  };
}
