import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Agent, fetch as undiciFetch } from "undici";
import { verifyPublicUrl } from "../src/intake/public-url.mjs";
import { connectLookup, createWatchFetcher } from "../src/watch/fetch.mjs";
import { parseRobots, robotsAllow } from "../src/watch/robots.mjs";

// No real network: DNS and the transport are scripted. Every test lists the URLs it expects.

const PUBLIC = [{ address: "93.184.216.34", family: 4 }];
const PRIVATE = [{ address: "10.0.0.7", family: 4 }];
const PAGE = "https://shop.example.com/pricing";
const HTML = { "content-type": "text/html; charset=utf-8" };

const html = (body, status = 200) => () => new Response(body, { status, headers: HTML });
const redirect = (location, status = 301) => () => new Response(null, { status, headers: { location } });
const plain = (status, headers = {}) => () => new Response("", { status, headers });
const robotsText = (text) => () => new Response(text, { status: 200, headers: { "content-type": "text/plain" } });
const notFound = plain(404);

function dns(table = {}) {
  return async (hostname) => table[hostname] ?? PUBLIC;
}

function scripted(routes = {}) {
  const calls = [];
  const transport = async (href, init) => {
    calls.push({ href, init });
    const route = routes[href] ?? (href.endsWith("/robots.txt") ? notFound : undefined);
    if (!route) throw new Error(`unexpected request ${href}`);
    return route(init);
  };
  return { transport, calls };
}

function makeFetcher(t, routes = {}, options = {}) {
  const site = scripted(routes);
  const fetcher = createWatchFetcher({
    resolve: dns(options.dns),
    transport: site.transport,
    hostGapMs: 0,
    timeoutMs: 1000,
    ...options.fetcher,
  });
  t.after(() => fetcher.close());
  return { fetcher, calls: site.calls };
}

const urls = (calls) => calls.map(({ href }) => href);

function causeCode(error) {
  for (let current = error; current; current = current.cause) {
    if (current.code) return current.code;
  }
  return undefined;
}

test("reads a page with the watcher headers and without cookies or a browser", async (t) => {
  const { fetcher, calls } = makeFetcher(t, { [PAGE]: html("<p>Pro $49</p>") });

  const result = await fetcher.fetchPage(PAGE);

  assert.equal(result.outcome, "read");
  assert.equal(result.finalUrl, PAGE);
  assert.equal(result.status, 200);
  assert.equal(result.body.toString("utf8"), "<p>Pro $49</p>");
  const page = calls.find((call) => call.href === PAGE);
  assert.equal(page.init.headers["user-agent"], "BattlecardsWatcher/1.0");
  assert.equal(page.init.headers.accept, "text/html,application/xhtml+xml,application/pdf");
  assert.equal(page.init.headers["accept-language"], "en-US,en;q=0.8");
  assert.equal(page.init.headers.cookie, undefined);
  assert.equal(page.init.redirect, "manual");
  assert.ok(page.init.dispatcher, "requests go through the checked agent");
});

test("refuses a redirect to a private host before requesting it", async (t) => {
  const { fetcher, calls } = makeFetcher(t, {
    [PAGE]: redirect("https://cdn.example.net/pricing"),
  }, { dns: { "cdn.example.net": PRIVATE } });

  const result = await fetcher.fetchPage(PAGE);

  assert.equal(result.outcome, "blocked");
  assert.equal(result.error, "non_public_url");
  assert.ok(!urls(calls).includes("https://cdn.example.net/pricing"));
});

test("refuses redirects to IP literals and non-standard ports", async (t) => {
  const { fetcher, calls } = makeFetcher(t, { [PAGE]: redirect("http://127.0.0.1/admin") });
  assert.deepEqual(await fetcher.fetchPage(PAGE).then(({ outcome, error }) => [outcome, error]), ["blocked", "non_public_url"]);
  assert.ok(!urls(calls).includes("http://127.0.0.1/admin"));

  const other = makeFetcher(t, { [PAGE]: redirect("https://shop.example.com:8443/") });
  assert.deepEqual(await other.fetcher.fetchPage(PAGE).then(({ outcome, error }) => [outcome, error]), ["blocked", "invalid_url"]);
});

test("the connection lookup refuses an answer that changed to a private address", async () => {
  let calls = 0;
  const resolve = async () => (calls++ === 0 ? PUBLIC : PRIVATE);

  await verifyPublicUrl("https://shop.example.com/", { external: false, lookup: resolve });
  const answer = await new Promise((done) => {
    connectLookup(resolve)("shop.example.com", { all: true }, (error, addresses) => done({ error, addresses }));
  });

  assert.equal(answer.error?.code, "non_public_url");
  assert.equal(answer.addresses, undefined);
});

test("the agent itself refuses a private answer at connection time", async () => {
  const agent = new Agent({ connect: { lookup: connectLookup(async () => PRIVATE) } });
  try {
    await assert.rejects(
      undiciFetch("https://shop.example.com/", { dispatcher: agent, redirect: "manual" }),
      (error) => causeCode(error) === "non_public_url",
    );
  } finally {
    await agent.close();
  }
});

function chain(length) {
  const routes = {};
  for (let index = 0; index < length; index += 1) {
    routes[`https://shop.example.com/step${index}`] = redirect(`/step${index + 1}`);
  }
  routes[`https://shop.example.com/step${length}`] = html("<p>done</p>");
  return { routes, start: "https://shop.example.com/step0" };
}

test("follows up to five redirects and stops at the sixth", async (t) => {
  const five = chain(5);
  const fiveFetcher = makeFetcher(t, five.routes);
  const ok = await fiveFetcher.fetcher.fetchPage(five.start);
  assert.equal(ok.outcome, "read");
  assert.equal(ok.finalUrl, "https://shop.example.com/step5");

  const six = chain(6);
  const sixFetcher = makeFetcher(t, six.routes);
  const stopped = await sixFetcher.fetcher.fetchPage(six.start);
  assert.deepEqual([stopped.outcome, stopped.error], ["unreachable", "redirects"]);
  assert.equal(stopped.finalUrl, "https://shop.example.com/step5");
});

test("a meta refresh in the first 2 KB is followed like a redirect", async (t) => {
  const { fetcher } = makeFetcher(t, {
    [PAGE]: html('<html><head><meta http-equiv="refresh" content="0; url=/pricing-new"></head></html>'),
    "https://shop.example.com/pricing-new": html("<p>Pro $59</p>"),
  });

  const result = await fetcher.fetchPage(PAGE);

  assert.equal(result.outcome, "read");
  assert.equal(result.finalUrl, "https://shop.example.com/pricing-new");
});

test("a meta refresh after the first 2 KB is not followed", async (t) => {
  const late = `${" ".repeat(3000)}<meta http-equiv="refresh" content="0; url=/elsewhere">`;
  const { fetcher, calls } = makeFetcher(t, { [PAGE]: html(late) });

  const result = await fetcher.fetchPage(PAGE);

  assert.equal(result.outcome, "read");
  assert.equal(result.finalUrl, PAGE);
  assert.ok(!urls(calls).includes("https://shop.example.com/elsewhere"));
});

test("a meta refresh to a private address is blocked", async (t) => {
  const { fetcher } = makeFetcher(t, {
    [PAGE]: html('<meta http-equiv="refresh" content="0; url=http://192.168.1.10/">'),
  });

  const result = await fetcher.fetchPage(PAGE);

  assert.deepEqual([result.outcome, result.error], ["blocked", "non_public_url"]);
});

test("statuses map to the outcomes from the design", async (t) => {
  const cases = [
    [403, "blocked", "http_403"],
    [401, "blocked", "http_401"],
    [429, "blocked", "http_429"],
    [404, "unreachable", "http_404"],
    [410, "unreachable", "http_410"],
    [503, "unreachable", "http_503"],
  ];
  for (const [code, outcome, error] of cases) {
    const { fetcher } = makeFetcher(t, { [PAGE]: plain(code) });
    const result = await fetcher.fetchPage(PAGE);
    assert.deepEqual([result.outcome, result.error], [outcome, error], `status ${code}`);
  }
});

test("a page that never answers times out", async (t) => {
  const { fetcher } = makeFetcher(t, {
    [PAGE]: (init) => new Promise((_, reject) => {
      init.signal.addEventListener("abort", () => reject(init.signal.reason));
    }),
  }, { fetcher: { timeoutMs: 30 } });

  const result = await fetcher.fetchPage(PAGE);

  assert.deepEqual([result.outcome, result.error], ["unreachable", "timeout"]);
});

test("a network error is unreachable without the error text", async (t) => {
  const { fetcher } = makeFetcher(t, {
    [PAGE]: () => Promise.reject(new TypeError("socket hang up at 93.184.216.34")),
  });

  const result = await fetcher.fetchPage(PAGE);

  assert.deepEqual([result.outcome, result.error], ["unreachable", "network"]);
  assert.equal(result.body, undefined);
});

test("a page larger than 5 MB is cut and marked partial", async (t) => {
  const size = 6 * 2 ** 20;
  const { fetcher } = makeFetcher(t, { [PAGE]: html("a".repeat(size)) });

  const result = await fetcher.fetchPage(PAGE);

  assert.deepEqual([result.outcome, result.error], ["partial", "size"]);
  assert.equal(result.body.length, 5 * 2 ** 20);
});

test("a verification challenge page is blocked", async (t) => {
  const { fetcher } = makeFetcher(t, {
    [PAGE]: html("<title>Just a moment...</title><p>Checking your browser</p>"),
  });

  const result = await fetcher.fetchPage(PAGE);

  assert.deepEqual([result.outcome, result.error], ["blocked", "challenge"]);
});

test("a non-page content type is empty and its body is not read", async (t) => {
  const { fetcher } = makeFetcher(t, {
    [PAGE]: () => new Response('{"ok":true}', { status: 200, headers: { "content-type": "application/json" } }),
  });

  const result = await fetcher.fetchPage(PAGE);

  assert.deepEqual([result.outcome, result.error], ["empty", "content_type"]);
});

test("a PDF is read as bytes", async (t) => {
  const { fetcher } = makeFetcher(t, {
    "https://shop.example.com/price.pdf": () => new Response("%PDF-1.7 small", {
      status: 200,
      headers: { "content-type": "application/pdf" },
    }),
  });

  const result = await fetcher.fetchPage("https://shop.example.com/price.pdf");

  assert.equal(result.outcome, "read");
  assert.equal(result.body.subarray(0, 8).toString("utf8"), "%PDF-1.7");
});

test("robots: the group that names the watcher wins over the * group", async (t) => {
  const robots = "User-agent: *\nDisallow: /press\n\nUser-agent: BattlecardsWatcher\nDisallow: /pricing\n";
  const { fetcher } = makeFetcher(t, {
    "https://shop.example.com/robots.txt": robotsText(robots),
    "https://shop.example.com/about": html("<p>about</p>"),
    "https://shop.example.com/press": html("<p>open</p>"),
  });

  assert.equal((await fetcher.fetchPage(PAGE)).error, "robots");
  assert.equal((await fetcher.fetchPage("https://shop.example.com/about")).outcome, "read");
  assert.equal((await fetcher.fetchPage("https://shop.example.com/press")).outcome, "read");
});

test("robots: the longest rule wins and Allow wins ties", async (t) => {
  const { fetcher } = makeFetcher(t, {
    "https://shop.example.com/robots.txt": robotsText("User-agent: *\nDisallow: /docs\nAllow: /docs/public\n"),
    "https://shop.example.com/docs/public/a": html("<p>a</p>"),
    "https://shop.example.com/docs/a": html("<p>a</p>"),
  });

  assert.equal((await fetcher.fetchPage("https://shop.example.com/docs/public/a")).outcome, "read");
  assert.equal((await fetcher.fetchPage("https://shop.example.com/docs/a")).error, "robots");
});

test("robots: $ anchors the end of the path, query strings do not match it", async (t) => {
  const { fetcher } = makeFetcher(t, {
    "https://shop.example.com/robots.txt": robotsText("User-agent: *\nDisallow: /*.pdf$\n"),
    "https://shop.example.com/files/a.pdf": html("<p>a</p>"),
    "https://shop.example.com/files/a.pdf?x=1": html("<p>a</p>"),
  });

  assert.equal((await fetcher.fetchPage("https://shop.example.com/files/a.pdf")).error, "robots");
  assert.equal((await fetcher.fetchPage("https://shop.example.com/files/a.pdf?x=1")).outcome, "read");
});

test("robots: an empty Disallow allows everything and comments are ignored", () => {
  const rules = parseRobots("User-agent: *  # all bots\nDisallow:\n");
  assert.deepEqual(rules, []);
  assert.equal(robotsAllow(rules, new URL("https://shop.example.com/anything")), true);
});

test("robots: a refused robots.txt blocks the page without requesting it", async (t) => {
  const { fetcher, calls } = makeFetcher(t, {
    "https://shop.example.com/robots.txt": plain(403),
    [PAGE]: html("<p>Pro $49</p>"),
  });

  const result = await fetcher.fetchPage(PAGE);

  assert.deepEqual([result.outcome, result.error], ["blocked", "robots"]);
  assert.ok(!urls(calls).includes(PAGE));
});

test("robots: a failing robots.txt leaves the page unreachable", async (t) => {
  const { fetcher, calls } = makeFetcher(t, {
    "https://shop.example.com/robots.txt": plain(500),
    [PAGE]: html("<p>Pro $49</p>"),
  });

  const result = await fetcher.fetchPage(PAGE);

  assert.deepEqual([result.outcome, result.error], ["unreachable", "robots_unavailable"]);
  assert.ok(!urls(calls).includes(PAGE));
});

test("robots.txt is read once per host for the fetcher", async (t) => {
  const { fetcher, calls } = makeFetcher(t, {
    [PAGE]: html("<p>a</p>"),
    "https://shop.example.com/about": html("<p>b</p>"),
  });

  await fetcher.fetchPage(PAGE);
  await fetcher.fetchPage("https://shop.example.com/about");

  assert.equal(calls.filter(({ href }) => href.endsWith("/robots.txt")).length, 1);
});

test("two loads of one host never overlap and keep a pause between them", async (t) => {
  let inFlight = 0;
  let maxInFlight = 0;
  const log = [];
  const transport = async (href) => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    const start = performance.now();
    await delay(20);
    const end = performance.now();
    inFlight -= 1;
    log.push({ href, start, end });
    if (href.endsWith("/robots.txt")) return new Response("", { status: 404 });
    return new Response(`<p>${href}</p>`, { status: 200, headers: HTML });
  };
  const fetcher = createWatchFetcher({ resolve: dns(), transport, hostGapMs: 40, timeoutMs: 1000 });
  t.after(() => fetcher.close());

  await Promise.all([fetcher.fetchPage(PAGE), fetcher.fetchPage("https://shop.example.com/about")]);

  assert.equal(maxInFlight, 1);
  const ordered = [...log].sort((a, b) => a.start - b.start);
  for (let index = 1; index < ordered.length; index += 1) {
    assert.ok(ordered[index].start - ordered[index - 1].end >= 35, "pause between loads of one host");
  }
});

test("no more than eight loads run at once in the process", async (t) => {
  let inFlight = 0;
  let maxInFlight = 0;
  const transport = async (href) => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await delay(20);
    inFlight -= 1;
    if (href.endsWith("/robots.txt")) return new Response("", { status: 404 });
    return new Response("<p>x</p>", { status: 200, headers: HTML });
  };
  const fetcher = createWatchFetcher({ resolve: dns(), transport, hostGapMs: 0, timeoutMs: 1000 });
  t.after(() => fetcher.close());

  const hosts = Array.from({ length: 12 }, (_, index) => `https://site${index}.example.com/`);
  await Promise.all(hosts.map((href) => fetcher.fetchPage(href)));

  assert.ok(maxInFlight <= 8, `max in flight ${maxInFlight}`);
  assert.ok(maxInFlight >= 2, "loads of different hosts do run together");
});
