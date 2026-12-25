import { createHash } from "node:crypto";

export const siteverifyEndpoint = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
export const previewAction = "domain_preview";
const tokenLifetimeMs = 5 * 60 * 1000;
const maxTokenLength = 2048;
// Cloudflare test secrets accept only dummy tokens; they must never back a real check.
const dummySecrets = new Set([
  "1x0000000000000000000000000000000AA",
  "2x0000000000000000000000000000000AA",
  "3x0000000000000000000000000000000AA",
]);
// Documented codes that blame the visitor's token. Every other failure (our configuration, Cloudflare,
// an empty or unknown code list) is "unavailable": it closes the entry without calling the visitor a bot.
const visitorCodes = new Set(["missing-input-response", "invalid-input-response", "timeout-or-duplicate"]);

const rejected = (reason) => Object.freeze({ ok: false, reason });

function isStringArray(value) {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

/**
 * Server-side check of the landing's "not a robot" token.
 * Result: { ok: true, fingerprint, expiresAt } or { ok: false, reason: "invalid" | "unavailable" }.
 * `fingerprint` is SHA-256 of the token: the caller stores it once in ops to stop concurrent reuse,
 * because Cloudflare rejects repeats only eventually. Results and errors never carry secret or token.
 */
export function createAntiBotVerifier({
  secret,
  hostname,
  action = previewAction,
  transport = globalThis.fetch,
  timeoutMs = 5_000,
  now = () => Date.now(),
  allowDummySecret = false,
}) {
  if (typeof secret !== "string" || secret.length === 0) throw new TypeError("Anti-bot secret is required");
  if (dummySecrets.has(secret) && !allowDummySecret) throw new TypeError("Anti-bot test secret is not allowed");
  if (typeof hostname !== "string" || hostname.length === 0) throw new TypeError("Expected hostname is required");
  // DNS names are case-insensitive; Cloudflare reports the hostname as the browser served it, in lowercase.
  const expectedHostname = hostname.toLowerCase();
  if (typeof transport !== "function") throw new TypeError("Anti-bot transport is required");
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new TypeError("Invalid anti-bot timeout");

  return async function verifyAntiBot(token) {
    if (typeof token !== "string" || token.length === 0 || token.length > maxTokenLength) return rejected("invalid");

    let body;
    try {
      const response = await transport(siteverifyEndpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ secret, response: token }),
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) return rejected("unavailable");
      body = await response.json();
    } catch {
      // Network failure, timeout or a non-JSON body. The cause may echo request data, so drop it.
      return rejected("unavailable");
    }

    if (!body || typeof body !== "object" || typeof body.success !== "boolean") return rejected("unavailable");
    if (body.success === false) {
      const codes = body["error-codes"];
      const blamesVisitor = isStringArray(codes) && codes.length > 0 && codes.every((code) => visitorCodes.has(code));
      return rejected(blamesVisitor ? "invalid" : "unavailable");
    }

    const solvedAt = typeof body.challenge_ts === "string" ? Date.parse(body.challenge_ts) : Number.NaN;
    if (!Number.isFinite(solvedAt)) return rejected("unavailable");
    if (body.hostname !== expectedHostname || body.action !== action) return rejected("invalid");
    const current = now();
    const expiresAt = solvedAt + tokenLifetimeMs;
    if (expiresAt <= current) return rejected("invalid");

    return Object.freeze({
      ok: true,
      fingerprint: createHash("sha256").update(token, "utf8").digest("hex"),
      expiresAt: new Date(expiresAt).toISOString(),
    });
  };
}
