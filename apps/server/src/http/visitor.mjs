import { isIP } from "node:net";

export class VisitorAddressError extends Error {
  constructor(reason) {
    super(`Visitor address rejected: ${reason}`);
    this.name = "VisitorAddressError";
    this.reason = reason;
  }
}

// Strict dotted-quad without leading zeros, so "010.0.0.1" cannot alias "10.0.0.1".
const ipv4Pattern = /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

/**
 * Returns the canonical text form of one IP address: dotted IPv4, IPv4 for IPv4-mapped IPv6,
 * otherwise RFC 5952 IPv6 (lowercase, longest zero run compressed). Returns null when invalid.
 */
export function canonicalAddress(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > 64) return null;
  // Socket addresses of link-local peers may carry a zone; the zone is not part of the address.
  const address = value.includes("%") ? value.slice(0, value.indexOf("%")) : value;
  if (isIP(address) === 4) return ipv4Pattern.test(address) ? address : null;
  if (isIP(address) !== 6) return null;

  // The WHATWG URL serializer produces the RFC 5952 form.
  const host = new URL(`http://[${address}]/`).hostname.slice(1, -1);
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
  if (!mapped) return host;
  const high = Number.parseInt(mapped[1], 16);
  const low = Number.parseInt(mapped[2], 16);
  return [high >> 8, high & 255, low >> 8, low & 255].join(".");
}

/**
 * Builds the resolver for the visitor address.
 * - Without trusted proxies the server is reached directly and only the socket address counts.
 * - With trusted proxies the socket must be one of them and the proxy-overwritten header must
 *   hold exactly one address. Any other header, such as X-Forwarded-For from the visitor, is ignored.
 */
export function createVisitorResolver({ trustedProxies = [], addressHeader } = {}) {
  const proxies = new Set();
  for (const proxy of trustedProxies) {
    const canonical = canonicalAddress(proxy);
    if (!canonical) throw new TypeError("Invalid trusted proxy address");
    proxies.add(canonical);
  }
  if (proxies.size > 0 && (typeof addressHeader !== "string" || !/^[a-z0-9-]+$/.test(addressHeader))) {
    throw new TypeError("A lowercase address header is required behind a proxy");
  }

  return function visitorAddress({ socketAddress, headers = {} }) {
    const peer = canonicalAddress(socketAddress);
    if (!peer) throw new VisitorAddressError("invalid_peer");
    if (proxies.size === 0) return peer;
    if (!proxies.has(peer)) throw new VisitorAddressError("untrusted_peer");

    const raw = headers[addressHeader];
    // Node joins repeated custom headers with ", "; arrays come from raw header access.
    if (typeof raw !== "string") throw new VisitorAddressError("missing_header");
    if (raw.includes("%")) throw new VisitorAddressError("invalid_header");
    const visitor = canonicalAddress(raw.trim());
    if (!visitor) throw new VisitorAddressError("invalid_header");
    return visitor;
  };
}

/**
 * Key for per-address limits: an IPv4 address as is, an IPv6 address by its /64 block, since one
 * subscriber usually receives a whole /64 and could otherwise rotate addresses within it.
 */
export function addressLimitKey(address) {
  const canonical = canonicalAddress(address);
  if (!canonical) throw new TypeError("A canonical visitor address is required");
  if (!canonical.includes(":")) return canonical;
  const [head, tail] = canonical.split("::");
  const left = head ? head.split(":") : [];
  const right = tail === undefined ? [] : tail ? tail.split(":") : [];
  const groups = tail === undefined ? left : [...left, ...Array(8 - left.length - right.length).fill("0"), ...right];
  return `${groups.slice(0, 4).join(":")}::/64`;
}
