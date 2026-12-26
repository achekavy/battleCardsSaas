import { parseLocator } from "../materials/fragments.mjs";
import { addressKey } from "./evidence.mjs";

// The independent check of meaning. The verifier gets all new text in reading
// order with the bases, never the build input, reasoning or self-assessment.
// Its answer is merged with the code verdicts and can only make them worse.

const RANK = { foreign: 4, disputed: 3, stale: 2, unsupported: 1, supported: 0 };

// texts: Map addressKey(materialKey, base) → field text, in reading order.
// bases: { versions: Map, events: Map } as for the code check; links: draft.theses.
export function verifyInput({ draft, texts, bases, lead }) {
  const supports = new Map();
  const byBasis = new Map();
  const issue = (basisKey, value) => {
    if (byBasis.has(basisKey)) return byBasis.get(basisKey);
    const key = `v${supports.size + 1}`;
    supports.set(key, value);
    byBasis.set(basisKey, key);
    return key;
  };
  const linksAt = new Map();
  for (const link of draft.theses) {
    const address = addressKey(link.materialKey, link.locator.split("@")[0]);
    if (!linksAt.has(address)) linksAt.set(address, []);
    linksAt.get(address).push(link);
  }

  const supportInput = [];
  const addresses = [...texts].map(([address, text]) => {
    const [materialKey, locator] = address.split("|");
    const links = (linksAt.get(address) ?? []).map((link) => {
      const keys = [];
      for (const versionId of link.claimVersionIds) {
        const version = bases.versions.get(versionId);
        const fresh = !byBasis.has(versionId);
        const key = issue(versionId, { versionId });
        if (fresh && version) supportInput.push({ key, side: version.productId === bases.sellerProductId ? "seller" : "competitor", status: version.status, predicate: version.fact.predicate, subject: version.fact.subject, conditions: version.fact.conditions, value: version.fact.value, quotes: (version.fact.evidence ?? []).map(({ quote }) => quote) });
        keys.push(key);
      }
      for (const eventId of link.eventIds ?? []) {
        const event = bases.events.get(eventId);
        const fresh = !byBasis.has(eventId);
        const key = issue(eventId, { eventId });
        if (fresh && event) supportInput.push({ key, story: { kind: event.kind, customer: event.customer, roles: event.participants.map(({ productId, role }) => ({ product: productId === bases.sellerProductId ? bases.names.seller : productId === bases.competitorProductId ? bases.names.competitor : "another product", role })) } });
        keys.push(key);
      }
      return { range: link.locator.includes("@") ? link.locator.split("@")[1] : "all", supportKeys: keys, ...(link.calculationKey ? { calculationKey: link.calculationKey } : {}), ...(link.assumption ? { assumption: link.assumption } : {}) };
    });
    return { materialKey, locator, text, links };
  });

  const input = {
    stage: "verify",
    seller: { name: bases.names.seller },
    competitor: bases.names.competitor ? { name: bases.names.competitor } : null,
    lead: lead ?? null,
    text: addresses,
    supports: supportInput,
    calculations: draft.calculations.map(({ key, formula, inputs, result }) => ({ key, formula, inputs: inputs.map(({ name, value }) => ({ name, value })), result })),
  };
  const allowed = {
    supportKeys: [...supports.keys()],
    calculationKeys: draft.calculations.map(({ key }) => key),
    addresses: addresses.map(({ materialKey, locator }) => ({ materialKey, locator })),
  };
  return { input, allowed, supports, addresses };
}

const overlaps = (a, b) => a.start < b.end && b.start < a.end;

// Code-point ranges of every occurrence of a fragment in the text.
function occurrences(text, fragment) {
  const ranges = [];
  for (let at = text.indexOf(fragment); at >= 0; at = text.indexOf(fragment, at + 1)) {
    const start = Array.from(text.slice(0, at)).length;
    ranges.push({ start, end: start + Array.from(fragment).length });
  }
  return ranges;
}

function extraSupport(fragment, hit, supports) {
  const linked = new Set(hit.flatMap(({ link }) => [...link.claimVersionIds, ...(link.eventIds ?? [])]));
  const calculations = new Set(hit.map(({ link }) => link.calculationKey).filter(Boolean));
  if (fragment.calculationKey !== "" && !calculations.has(fragment.calculationKey)) return true;
  return fragment.supportKeys.some((key) => {
    const basis = supports.get(key);
    const id = basis?.versionId ?? basis?.eventId;
    return !id || !linked.has(id);
  });
}

// reviews: the verifier's answer, already schema-checked. codeTheses: verdicts of task 15.
export function mergeVerdicts({ draft, texts, reviews, codeTheses, supports }) {
  const blocks = [];
  const formatErrors = [];
  const verdicts = new Map(codeTheses.map((entry) => [addressKey(entry.materialKey, entry.locator), { ...entry }]));
  const setWorse = (key, entry) => {
    const current = verdicts.get(key);
    if (!current || RANK[entry.verdict] > RANK[current.verdict]) verdicts.set(key, { ...current, ...entry });
  };

  const reviewed = new Map(reviews.map((review) => [addressKey(review.materialKey, review.locator), review]));
  for (const [address, text] of texts) {
    const [materialKey, locator] = address.split("|");
    const review = reviewed.get(address);
    if (!review) {
      blocks.push(`${address}: missing_review`);
      continue;
    }
    const links = draft.theses.filter((link) => link.materialKey === materialKey && link.locator.split("@")[0] === locator);
    const spans = links.map((link) => ({ link, ...parseLocator(link.locator, text) }));
    const covered = new Set();
    for (const fragment of review.fragments) {
      // A phrase may repeat in the field: take the occurrence whose links carry
      // everything the fragment cites, otherwise the first one.
      const candidates = occurrences(text, fragment.text).map((range) => {
        const hit = spans.filter((span) => overlaps(span, range));
        return { hit, extra: extraSupport(fragment, hit, supports) };
      });
      if (candidates.length === 0) {
        blocks.push(`${address}: fragment_not_in_text`);
        continue;
      }
      const { hit, extra } = candidates.find((candidate) => candidate.hit.length > 0 && !candidate.extra) ?? candidates[0];
      // A support or calculation the fragment cites must be linked to this very part of the text.
      if (extra) blocks.push(`${address}: extra_support`);
      for (const span of hit) covered.add(span.link.locator);
      // A claim without a link is unsupported whatever the verifier says: its word is not a basis.
      if (hit.length === 0) setWorse(address, { materialKey, locator, verdict: fragment.verdict === "supported" ? "unsupported" : fragment.verdict, note: "unmarked_claim" });
      else if (fragment.verdict !== "supported") {
        for (const { link } of hit) setWorse(addressKey(materialKey, link.locator), { materialKey, locator: link.locator, verdict: fragment.verdict, note: "meaning" });
      }
    }
    for (const { link } of spans) if (!covered.has(link.locator)) blocks.push(`${address}: uncovered_link`);
    if (!review.usable && review.fragments.every(({ verdict }) => verdict === "supported")) formatErrors.push(`${materialKey} ${locator}: editorial`);
  }

  const theses = [...verdicts.values()].map(({ materialKey, locator, verdict, note }) => ({ materialKey, locator, verdict, ...(note ? { note } : {}) }));
  return { theses, formatErrors, blocks };
}
