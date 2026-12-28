import { lookup as dnsLookup } from "node:dns/promises";
import { Agent, fetch as undiciFetch } from "undici";
import { PublicUrlError, assertPublicAnswers, verifyPublicUrl } from "../intake/public-url.mjs";
import { parseRobots, robotsAllow } from "./robots.mjs";

// Safe page reader for the nightly watcher. Every hop is checked before the request
// and again at connection time (DNS answers are checked by the agent's lookup).

const REQUEST_HEADERS = {
  "user-agent": "BattlecardsWatcher/1.0",
  accept: "text/html,application/xhtml+xml,application/pdf",
  "accept-language": "en-US,en;q=0.8",
};
const MAX_REDIRECTS = 5;
const META_SCAN_BYTES = 2048;
const CHALLENGE_SCAN_BYTES = 100_000;
const LIMITS = { html: 5 * 2 ** 20, pdf: 20 * 2 ** 20 };
const MAX_CONCURRENT = 8;
const CHALLENGE_MARKERS = [
  "just a moment...", "cf-chl-", "cf-challenge", "captcha-delivery",
  "are you a robot", "are you human", "not a robot", "verify you are human",
  "unusual traffic from your computer",
];

const defaultResolve = (hostname) => dnsLookup(hostname, { all: true });

// Process-wide limits: at most 8 loads at once, one load per host at a time.
function createLimiter(max) {
  let active = 0;
  const queue = [];
  return async (task) => {
    if (active < max) active += 1;
    else await new Promise((resolve) => queue.push(resolve));
    try {
      return await task();
    } finally {
      const next = queue.shift();
      if (next) next(); // the slot passes to the next waiter
      else active -= 1;
    }
  };
}

const globalSlots = createLimiter(MAX_CONCURRENT);
const hostSlots = new Map();

function hostLimiter(host) {
  if (!hostSlots.has(host)) hostSlots.set(host, createLimiter(1));
  return hostSlots.get(host);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// DNS lookup for the connection itself. Refuses any answer that is not public.
export function connectLookup(resolve) {
  return (hostname, options, callback) => {
    checkedAddresses(hostname, resolve).then((answers) => {
      if (options?.all) callback(null, answers);
      else callback(null, answers[0].address, answers[0].family);
    }, (error) => callback(error));
  };
}

async function checkedAddresses(hostname, resolve) {
  let answers;
  try {
    answers = await resolve(hostname, { all: true });
  } catch {
    throw new PublicUrlError("dns_unresolved");
  }
  return assertPublicAnswers(answers).map(({ address, family }) => ({ address, family }));
}

function refusalIn(error) {
  for (let current = error; current; current = current.cause) {
    if (current instanceof PublicUrlError) return current;
  }
  return null;
}

function failureOf(error, signal) {
  if (signal.aborted) return { outcome: "unreachable", error: "timeout" };
  const refusal = refusalIn(error);
  if (refusal) return refusalResult(refusal);
  return { outcome: "unreachable", error: "network" };
}

function refusalResult(error) {
  if (error.code === "dns_unresolved") return { outcome: "unreachable", error: "dns" };
  return { outcome: "blocked", error: error.code };
}

function discard(response) {
  response.body?.cancel().catch(() => {});
}

async function readLimited(response, limit) {
  const reader = response.body?.getReader();
  if (!reader) return { body: Buffer.alloc(0), truncated: false };
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return { body: Buffer.concat(chunks), truncated: false };
    size += value.byteLength;
    if (size > limit) {
      const room = value.byteLength - (size - limit);
      chunks.push(Buffer.from(value.subarray(0, room)));
      await reader.cancel();
      return { body: Buffer.concat(chunks), truncated: true };
    }
    chunks.push(Buffer.from(value));
  }
}

function isChallenge(body) {
  const text = body.subarray(0, CHALLENGE_SCAN_BYTES).toString("utf8").toLowerCase();
  return CHALLENGE_MARKERS.some((marker) => text.includes(marker));
}

// A meta refresh counts as a redirect when its tag starts within the first 2 KB.
function metaRefreshTarget(body) {
  const head = body.subarray(0, META_SCAN_BYTES).toString("latin1");
  const tag = /<meta\b[^>]*http-equiv\s*=\s*["']?refresh["']?[^>]*>/i.exec(head);
  if (!tag) return null;
  const target = /content\s*=\s*["']?\s*\d+(?:\.\d+)?\s*;\s*url\s*=\s*["']?([^"'>\s]+)/i.exec(tag[0]);
  return target ? target[1] : null;
}

const HTML_TYPES = new Set(["text/html", "application/xhtml+xml"]);

async function readResponse(response, { html, signal }) {
  const { status } = response;

  if (status >= 300 && status < 400) {
    const location = response.headers.get("location");
    discard(response);
    if (location) return { next: location };
    return { result: { outcome: "unreachable", error: `http_${status}`, status } };
  }

  if (status < 200 || status >= 300) {
    discard(response);
    const outcome = [401, 403, 429].includes(status) ? "blocked" : "unreachable";
    return { result: { outcome, error: `http_${status}`, status } };
  }

  const contentType = (response.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  const isPdf = contentType === "application/pdf";
  const isHtml = HTML_TYPES.has(contentType);
  if (html && !isPdf && !isHtml) {
    discard(response);
    return { result: { outcome: "empty", error: "content_type", status, contentType } };
  }

  const { body, truncated } = await readLimited(response, isPdf ? LIMITS.pdf : LIMITS.html);
  if (signal.aborted) throw signal.reason;
  if (!html) return { result: { outcome: truncated ? "partial" : "read", status, body } };

  if (isHtml && isChallenge(body)) return { result: { outcome: "blocked", error: "challenge", status, contentType } };
  if (isHtml) {
    const target = metaRefreshTarget(body);
    if (target) return { next: target };
  }
  return {
    result: truncated
      ? { outcome: "partial", error: "size", status, contentType, body }
      : { outcome: "read", status, contentType, body },
  };
}

export function createWatchFetcher({
  resolve = defaultResolve,
  transport,
  timeoutMs = 20_000,
  hostGapMs = 2_000,
} = {}) {
  const agent = new Agent({ connect: { lookup: connectLookup(resolve) } });
  const request = transport ?? ((href, init) => undiciFetch(href, init));
  const robotsByHost = new Map();

  // One request to one URL, inside the host slot. Returns the next URL for a redirect.
  async function hop(href, { html }) {
    const { hostname } = new URL(href);
    return hostLimiter(hostname)(async () => {
      try {
        return await globalSlots(async () => {
          const signal = AbortSignal.timeout(timeoutMs);
          let response;
          try {
            response = await request(href, { headers: REQUEST_HEADERS, redirect: "manual", signal, dispatcher: agent });
          } catch (error) {
            return { result: failureOf(error, signal) };
          }
          try {
            return await readResponse(response, { html, signal });
          } catch (error) {
            return { result: failureOf(error, signal) };
          }
        });
      } finally {
        await sleep(hostGapMs);
      }
    });
  }

  // Robots verdict for the host, read once per fetcher (one night).
  function robotsFor(url) {
    if (!robotsByHost.has(url.host)) robotsByHost.set(url.host, readRobots(url));
    return robotsByHost.get(url.host);
  }

  async function readRobots(pageUrl) {
    const robotsUrl = new URL("/robots.txt", pageUrl).href;
    const answer = await walk(robotsUrl, { robots: false, html: false });
    if (answer.outcome === "read") return { rules: parseRobots(answer.body.toString("utf8")) };
    if (answer.status === 404 || answer.status === 410) return { rules: [] };
    if (answer.outcome === "blocked" || [401, 403, 429].includes(answer.status)) return { error: "robots" };
    return { error: "robots_unavailable" };
  }

  async function walk(startHref, { robots, html }) {
    let href = startHref;
    for (let redirects = 0; ; ) {
      let checked;
      try {
        checked = await verifyPublicUrl(href, { external: false, lookup: resolve });
      } catch (error) {
        return refusalResult(error);
      }

      if (robots) {
        const policy = await robotsFor(new URL(checked));
        if (policy.error) {
          return { outcome: policy.error === "robots" ? "blocked" : "unreachable", error: policy.error, finalUrl: checked };
        }
        if (!robotsAllow(policy.rules, new URL(checked))) {
          return { outcome: "blocked", error: "robots", finalUrl: checked };
        }
      }

      const step = await hop(checked, { html });
      if (!step.next) return { ...step.result, finalUrl: checked };
      if (redirects === MAX_REDIRECTS) return { outcome: "unreachable", error: "redirects", finalUrl: checked };

      try {
        href = new URL(step.next, checked).href;
      } catch {
        return { outcome: "unreachable", error: "redirect_url", finalUrl: checked };
      }
      redirects += 1;
    }
  }

  return {
    // Reads one page. Returns outcome, safe error code, final URL and, for readable pages, body.
    fetchPage(href) {
      return walk(href, { robots: true, html: true });
    },
    close() {
      return agent.close();
    },
  };
}
