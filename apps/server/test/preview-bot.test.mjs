import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createAntiBotVerifier, siteverifyEndpoint } from "../src/http/anti-bot.mjs";
import { canonicalAddress, createVisitorResolver, VisitorAddressError } from "../src/http/visitor.mjs";

const fixture = JSON.parse(readFileSync(new URL("./fixtures/preview/siteverify.json", import.meta.url), "utf8"));
const now = () => Date.parse(fixture.now);
const secret = "0x4AAAAAAAsynthetic-server-secret-for-tests";
const token = "0.synthetic-turnstile-token.abc";

function fakeTransport(...names) {
  const calls = [];
  const transport = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    const reply = fixture.responses[names[Math.min(calls.length - 1, names.length - 1)]];
    return new Response(reply.text ?? JSON.stringify(reply.body), {
      status: reply.status,
      headers: { "content-type": reply.text ? "text/html" : "application/json" },
    });
  };
  return { transport, calls };
}

function verifier(transport, options = {}) {
  return createAntiBotVerifier({ secret, hostname: fixture.hostname, transport, now, timeoutMs: 200, ...options });
}

function assertNoSecrets(value) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  assert.ok(!text.includes(secret), "secret leaked");
  assert.ok(!text.includes(token), "token leaked");
}

test("a valid token passes once with a fingerprint and the five-minute expiry", async () => {
  const { transport, calls } = fakeTransport("success");
  const result = await verifier(transport)(token);
  assert.deepEqual({ ...result }, {
    ok: true,
    fingerprint: createHash("sha256").update(token).digest("hex"),
    expiresAt: "2026-12-24T10:03:00.000Z",
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, siteverifyEndpoint);
  assert.equal(calls[0].init.method, "POST");
  assert.deepEqual(calls[0].body, { secret, response: token });
  assertNoSecrets(result);
});

test("missing, empty and oversized tokens are rejected without a network call", async () => {
  const { transport, calls } = fakeTransport("success");
  const verify = verifier(transport);
  for (const value of [undefined, null, "", 42, "x".repeat(2049)]) {
    assert.deepEqual({ ...(await verify(value)) }, { ok: false, reason: "invalid" });
  }
  assert.equal(calls.length, 0);
});

test("wrong host, wrong or missing action, expiry and forged success are rejected", async () => {
  for (const name of ["wrongHostname", "wrongAction", "missingAction", "expired", "invalidResponse", "missingResponse", "duplicate"]) {
    const result = await verifier(fakeTransport(name).transport)(token);
    assert.deepEqual({ ...result }, { ok: false, reason: "invalid" }, name);
  }
  // Only the three documented visitor-side codes mean "not verified"; our configuration, Cloudflare
  // failures and any reply we cannot read are "unavailable".
  for (const name of [
    "stringSuccess", "successWithoutTime", "failureWithoutCodes", "serverError", "notJson",
    "invalidSecret", "missingSecret", "badRequest", "internalError", "emptyCodes", "unknownCode", "mixedCodes",
  ]) {
    const result = await verifier(fakeTransport(name).transport)(token);
    assert.deepEqual({ ...result }, { ok: false, reason: "unavailable" }, name);
  }
});

test("the configured landing hostname matches regardless of letter case", async () => {
  const success = fakeTransport("success").transport;
  assert.equal((await verifier(success, { hostname: "BattleCards.Example" })(token)).ok, true);
  assert.equal((await verifier(fakeTransport("wrongHostname").transport, { hostname: "BattleCards.Example" })(token)).ok, false);
});

test("expiry boundary is exact: one millisecond before passes, at the boundary fails", async () => {
  const success = fakeTransport("success").transport;
  const solved = Date.parse(fixture.responses.success.body.challenge_ts);
  assert.equal((await verifier(success, { now: () => solved + 299_999 })(token)).ok, true);
  assert.equal((await verifier(success, { now: () => solved + 300_000 })(token)).ok, false);
});

test("a replayed token is rejected and has the same fingerprint for the ops guard", async () => {
  const { transport } = fakeTransport("success", "duplicate");
  const verify = verifier(transport);
  const first = await verify(token);
  const second = await verify(token);
  assert.equal(first.ok, true);
  assert.deepEqual({ ...second }, { ok: false, reason: "invalid" });

  // Cloudflare may accept two close requests; the stable fingerprint lets ops keep only one.
  const both = fakeTransport("success");
  const verifyBoth = verifier(both.transport);
  const [a, b] = await Promise.all([verifyBoth(token), verifyBoth(token)]);
  assert.equal(a.fingerprint, b.fingerprint);
  assert.notEqual((await verifyBoth(`${token}x`)).fingerprint, a.fingerprint);
});

test("timeout and network errors close the entry without leaking secrets", async () => {
  const hanging = (url, init) => new Promise((resolve, reject) => {
    init.signal.addEventListener("abort", () => reject(init.signal.reason));
  });
  const started = Date.now();
  const timedOut = await verifier(hanging, { timeoutMs: 50 })(token);
  assert.deepEqual({ ...timedOut }, { ok: false, reason: "unavailable" });
  assert.ok(Date.now() - started < 2_000);

  const failing = async () => {
    throw new Error(`connect failed for ${secret} ${token}`);
  };
  const failed = await verifier(failing)(token);
  assert.deepEqual({ ...failed }, { ok: false, reason: "unavailable" });
  assertNoSecrets(failed);
});

test("configuration refuses missing secrets, dummy secrets and missing host", () => {
  const { transport } = fakeTransport("success");
  assert.throws(() => createAntiBotVerifier({ hostname: "x", transport }), (error) => {
    assertNoSecrets(error.message);
    return /secret is required/.test(error.message);
  });
  assert.throws(() => createAntiBotVerifier({ secret: "1x0000000000000000000000000000000AA", hostname: "x", transport }), /test secret/);
  assert.ok(createAntiBotVerifier({ secret: "1x0000000000000000000000000000000AA", hostname: "x", transport, allowDummySecret: true }));
  assert.throws(() => createAntiBotVerifier({ secret, transport }), (error) => {
    assertNoSecrets(error.message);
    return /hostname/.test(error.message);
  });
});

test("equivalent address forms share one canonical value", () => {
  const cases = [
    ["203.0.113.7", "203.0.113.7"],
    ["::ffff:203.0.113.7", "203.0.113.7"],
    ["::FFFF:cb00:7107", "203.0.113.7"],
    ["0:0:0:0:0:ffff:cb00:7107", "203.0.113.7"],
    ["2001:0DB8:0000:0000:0000:0000:0000:0001", "2001:db8::1"],
    ["2001:db8:0:0:1:0:0:1", "2001:db8::1:0:0:1"],
    ["2001:db8::", "2001:db8::"],
  ];
  for (const [input, expected] of cases) assert.equal(canonicalAddress(input), expected, input);
  for (const input of ["203.000.113.7", "010.0.0.1", "1.2.3", "256.1.1.1", "example.com", "", " 1.2.3.4", "1.2.3.4, 5.6.7.8", null]) {
    assert.equal(canonicalAddress(input), null, String(input));
  }
});

test("direct mode uses only the socket address and ignores forwarded headers", () => {
  const resolve = createVisitorResolver();
  const visitor = resolve({ socketAddress: "::ffff:198.51.100.4", headers: { "x-forwarded-for": "203.0.113.9", "x-real-ip": "203.0.113.9" } });
  assert.equal(visitor, "198.51.100.4");
});

test("behind a proxy only the configured header from a trusted peer counts", () => {
  const resolve = createVisitorResolver({ trustedProxies: ["10.0.0.2", "fd00::2"], addressHeader: "x-real-ip" });
  assert.equal(resolve({ socketAddress: "::ffff:10.0.0.2", headers: { "x-real-ip": "2001:DB8::0:1" } }), "2001:db8::1");
  assert.equal(resolve({ socketAddress: "fd00:0::2", headers: { "x-real-ip": "203.0.113.7" } }), "203.0.113.7");

  const rejects = (request, reason) => assert.throws(() => resolve(request), (error) => {
    assert.ok(error instanceof VisitorAddressError);
    assert.equal(error.reason, reason);
    return true;
  });
  // A visitor connecting around the proxy cannot choose its address via any header.
  rejects({ socketAddress: "203.0.113.50", headers: { "x-real-ip": "1.1.1.1" } }, "untrusted_peer");
  // The proxy overwrites the header; a list or a forwarded chain means a spoof or misconfiguration.
  rejects({ socketAddress: "10.0.0.2", headers: { "x-real-ip": "1.1.1.1, 203.0.113.7" } }, "invalid_header");
  rejects({ socketAddress: "10.0.0.2", headers: { "x-forwarded-for": "203.0.113.7" } }, "missing_header");
  rejects({ socketAddress: "10.0.0.2", headers: { "x-real-ip": ["1.1.1.1", "2.2.2.2"] } }, "missing_header");
  rejects({ socketAddress: "10.0.0.2", headers: { "x-real-ip": "fe80::1%eth0" } }, "invalid_header");
  rejects({ socketAddress: "garbage", headers: { "x-real-ip": "1.1.1.1" } }, "invalid_peer");

  assert.throws(() => createVisitorResolver({ trustedProxies: ["10.0.0.2"] }), /address header/);
  assert.throws(() => createVisitorResolver({ trustedProxies: ["not-an-ip"], addressHeader: "x-real-ip" }), /trusted proxy/);
});

test("per-address limits use the IPv4 address and the IPv6 /64 block", async () => {
  const { addressLimitKey } = await import("../src/http/visitor.mjs");
  assert.equal(addressLimitKey("203.0.113.7"), "203.0.113.7");
  assert.equal(addressLimitKey("::ffff:203.0.113.7"), "203.0.113.7");
  assert.equal(addressLimitKey("2001:db8:1:2:aa::1"), "2001:db8:1:2::/64");
  assert.equal(addressLimitKey("2001:DB8:1:2:ffff:ffff:ffff:ffff"), "2001:db8:1:2::/64");
  assert.equal(addressLimitKey("2001:db8::1"), "2001:db8:0:0::/64");
  assert.equal(addressLimitKey("2001:db8:0:0:1::"), "2001:db8:0:0::/64");
  assert.notEqual(addressLimitKey("2001:db8:1:3::1"), addressLimitKey("2001:db8:1:2::1"));
  assert.throws(() => addressLimitKey("not-an-ip"), /canonical visitor address/);
});
