import { lookup as dnsLookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";

function addressList(subnets, type) {
  const list = new BlockList();
  for (const [network, prefix] of subnets) list.addSubnet(network, prefix, type);
  return list;
}

// Reject IPv4 special-use ranges and multicast; allow only IPv6 global unicast.
const nonPublicV4 = addressList([
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 3],
], "ipv4");

const globalV6 = addressList([["2000::", 3]], "ipv6");
const nonPublicV6 = addressList([
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["3fff::", 20],
], "ipv6");

const localSuffixes = new Set([
  "alt", "corp", "example", "home", "internal", "invalid", "lan",
  "local", "localdomain", "localhost", "onion", "test",
]);
const trackingParams = new Set(["dclid", "fbclid", "gclid", "gbraid", "msclkid", "wbraid"]);
const accessMarkers = new Set([
  "accesskey", "accesskeyid", "accesstoken", "apikey", "auth", "authorization",
  "authtoken", "awsaccesskeyid", "bearer", "credential", "credentials", "googleaccessid",
  "idtoken", "keypairid", "magiclink", "password", "passwd", "privatekey", "refreshtoken",
  "secret", "session", "sessionid", "sig", "signature", "signed", "token",
]);
const pathAccessMarkers = new Set([...accessMarkers, "invite", "invitation", "private", "sharetoken"]);
const recognizableSecret = /(?:eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}|\bbearer\s+\S+)/i;
const errorMessages = {
  invalid_url: "Expected an HTTP(S) URL or domain with a standard port",
  restricted_url: "URL contains credentials or access markers",
  non_public_url: "URL does not identify a public host",
  dns_unresolved: "Could not verify every address for the host",
};

export class PublicUrlError extends Error {
  constructor(code) {
    super(errorMessages[code]);
    this.name = "PublicUrlError";
    this.code = code;
  }
}

function isPublicAddress(address, family) {
  if (typeof address !== "string" || address.includes("%") || isIP(address) !== family) return false;
  if (family === 4) return !nonPublicV4.check(address, "ipv4");
  if (family !== 6) return false;
  return globalV6.check(address, "ipv6") && !nonPublicV6.check(address, "ipv6");
}

function publicHost(url) {
  const hostname = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  const family = isIP(hostname);
  if (family) {
    if (!isPublicAddress(hostname, family)) throw new PublicUrlError("non_public_url");
    return hostname;
  }

  const labels = hostname.split(".");
  const suffix = labels.at(-1);
  const domainLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
  if (labels.length < 2 || hostname.length > 253 || !labels.every((label) => domainLabel.test(label))
      || localSuffixes.has(suffix) || hostname === "home.arpa" || hostname.endsWith(".home.arpa")) {
    throw new PublicUrlError("non_public_url");
  }
  url.hostname = hostname;
  return hostname;
}

function markerName(value) {
  return value.trim().toLowerCase().replace(/[-_.]/g, "");
}

function isAccessParam(key) {
  return accessMarkers.has(markerName(key)) || /^(?:x-amz|x-goog|x-oss)-/i.test(key.trim());
}

function decodeForInspection(value) {
  // Inspect escaped separators before dropping any tracking or unknown parameters.
  const percentEscape = /%[\da-f]{2}/i;
  for (let depth = 0; depth < 4 && percentEscape.test(value); depth += 1) {
    try {
      value = decodeURIComponent(value);
    } catch {
      throw new PublicUrlError("invalid_url");
    }
  }
  if (percentEscape.test(value)) throw new PublicUrlError("invalid_url");
  return value;
}

function inspectPath(pathname) {
  const path = decodeForInspection(pathname);
  if (recognizableSecret.test(path)) throw new PublicUrlError("restricted_url");

  for (const segment of path.split(/[\/\\;]/)) {
    const [key] = segment.split(/[=:]/, 1);
    if (pathAccessMarkers.has(markerName(key))) throw new PublicUrlError("restricted_url");
  }
}

function isExternalParam(key, value) {
  if (key === "page") return /^\d{1,9}$/.test(value);
  if (key === "lang" || key === "locale") {
    return value.length <= 16 && /^[a-z]{2,3}(?:[-_][a-z\d]{2,8}){0,2}$/i.test(value);
  }
  return false;
}

function publicQuery(query, external) {
  const kept = [];
  for (const pair of query.slice(1).split("&")) {
    if (!pair) continue;
    const separator = pair.indexOf("=");
    const key = decodeForInspection((separator === -1 ? pair : pair.slice(0, separator)).replaceAll("+", " "));
    const value = separator === -1 ? "" : decodeForInspection(pair.slice(separator + 1).replaceAll("+", " "));
    const nestedKeys = `${key}=${value}`.matchAll(/[?&;]([^?&;=]+)=/g);
    if (isAccessParam(key) || recognizableSecret.test(value)
        || Array.from(nestedKeys).some(([, name]) => isAccessParam(name))) {
      throw new PublicUrlError("restricted_url");
    }
    const lowerKey = key.toLowerCase();
    if (lowerKey.startsWith("utm_") || trackingParams.has(lowerKey)) continue;
    if (!external || isExternalParam(key, value)) kept.push(pair);
  }
  return kept.join("&");
}

function parsePublicUrl(input, external) {
  if (typeof input !== "string" || !input.trim() || /[\u0000-\u001f\u007f\\]/u.test(input)) {
    throw new PublicUrlError("invalid_url");
  }

  const trimmed = input.trim();
  const candidate = /^[a-z][a-z\d+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  const [, authority, path] = /^[a-z][a-z\d+.-]*:\/\/([^/?#]+)([^?#]*)/i.exec(candidate) ?? [];
  if (!authority) throw new PublicUrlError("invalid_url");
  if (authority.includes("@")) throw new PublicUrlError("restricted_url");

  let url;
  try {
    url = new URL(candidate);
  } catch {
    throw new PublicUrlError("invalid_url");
  }
  if (!["http:", "https:"].includes(url.protocol) || url.port) {
    throw new PublicUrlError("invalid_url");
  }
  if (url.username || url.password) throw new PublicUrlError("restricted_url");

  const hostname = publicHost(url);
  inspectPath(path);
  url.search = publicQuery(url.search, external);
  url.hash = "";
  return { href: url.href, hostname };
}

export function normalizePublicUrl(input, { external = true } = {}) {
  return parsePublicUrl(input, external).href;
}

export async function verifyPublicUrl(input, { external = true, lookup = dnsLookup } = {}) {
  const { href, hostname } = parsePublicUrl(input, external);
  if (isIP(hostname)) return href;

  let addresses;
  try {
    addresses = await lookup(hostname, { all: true });
  } catch {
    throw new PublicUrlError("dns_unresolved");
  }
  assertPublicAnswers(addresses);

  return href;
}

// Every DNS answer must be a public address; a mixed or empty answer is refused.
export function assertPublicAnswers(answers) {
  if (!Array.isArray(answers) || answers.length === 0) {
    throw new PublicUrlError("dns_unresolved");
  }
  for (const answer of answers) {
    const { address, family } = answer ?? {};
    if (typeof address !== "string" || ![4, 6].includes(family) || family !== isIP(address)) {
      throw new PublicUrlError("dns_unresolved");
    }
    if (!isPublicAddress(address, family)) throw new PublicUrlError("non_public_url");
  }
  return answers;
}
