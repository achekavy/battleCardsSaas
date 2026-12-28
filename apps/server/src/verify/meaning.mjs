import { parseLocator } from "../materials/fragments.mjs";
import { namedSubject } from "../pair/conditions.mjs";
import { addressKey } from "./evidence.mjs";

// The independent check of meaning. The verifier gets all new text in reading
// order with the bases, never the build input, reasoning or self-assessment.
// Its answer is merged with the code verdicts and can only make them worse.

const RANK = { foreign: 4, disputed: 3, stale: 2, unsupported: 1, supported: 0 };

// One answer covers this many addresses at most. A full pair has over 200 of them
// and does not fit the output limit of one call: an answer cut short is lost whole.
export const PART_ADDRESSES = 80;

// Consecutive parts of the text in reading order. A card is never split: its
// fields are judged together. Rows of the document stand on their own.
export function verificationParts(texts, limit = PART_ADDRESSES) {
  const units = [];
  for (const entry of texts) {
    const [materialKey] = entry[0].split("|");
    const whole = materialKey !== "brief" && !materialKey.startsWith("doc:");
    if (whole && units.at(-1)?.card === materialKey) units.at(-1).entries.push(entry);
    else units.push({ card: whole ? materialKey : null, entries: [entry] });
  }
  const parts = [];
  for (const { entries } of units) {
    if (!parts.length || parts.at(-1).length + entries.length > limit) parts.push([]);
    parts.at(-1).push(...entries);
  }
  return parts.map((entries) => new Map(entries));
}

// texts: Map addressKey(materialKey, base) → field text, in reading order.
// bases: { versions: Map, events: Map } as for the code check; links: draft.theses.
// A part of the text brings only its own supports; the other cards of the pair come as
// plain text, so that a repeated argument is still seen.
export function verifyInput({ draft, texts, bases, lead }) {
  const supports = new Map();
  const byBasis = new Map();
  const issue = (basis, evidenceIds, address, input) => {
    const basisKey = JSON.stringify([basis, [...evidenceIds].sort()]);
    let key = byBasis.get(basisKey);
    if (!key) {
      key = `v${supports.size + 1}`;
      supports.set(key, { addresses: new Set() });
      byBasis.set(basisKey, key);
      supportInput.push({ key, ...input });
    }
    supports.get(key).addresses.add(address);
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
      const linkAddress = addressKey(link.materialKey, link.locator);
      const selected = new Set(bases.evidence?.get(linkAddress) ?? []);
      for (const versionId of link.claimVersionIds) {
        const version = bases.versions.get(versionId);
        if (!version) continue;
        const evidence = (version.fact.evidence ?? []).filter(({ evidenceId }) => selected.has(evidenceId));
        if (evidence.length === 0) continue;
        keys.push(issue(versionId, evidence.map(({ evidenceId }) => evidenceId), linkAddress, {
          side: version.productId === bases.sellerProductId ? "seller" : "competitor",
          status: version.status, predicate: version.fact.predicate, subject: namedSubject(version.fact.subject, bases.planNames),
          conditions: version.fact.conditions, value: version.fact.value, quotes: evidence.map(({ quote }) => quote),
        }));
      }
      for (const eventId of link.eventIds ?? []) {
        const event = bases.events.get(eventId);
        if (!event) continue;
        const evidenceIds = event.evidenceIds.filter((id) => selected.has(id) && bases.eventEvidence?.has(id));
        if (evidenceIds.length === 0) continue;
        keys.push(issue(eventId, evidenceIds, linkAddress, {
          story: { kind: event.kind, customer: event.customer, roles: event.participants.map(({ productId, role }) => ({
            product: productId === bases.sellerProductId ? bases.names.seller : productId === bases.competitorProductId ? bases.names.competitor : "another product", role,
          })) },
          quotes: evidenceIds.map((id) => bases.eventEvidence.get(id)),
        }));
      }
      return { range: link.locator.includes("@") ? link.locator.split("@")[1] : "all", supportKeys: keys, ...(link.calculationKey ? { calculationKey: link.calculationKey } : {}), ...(link.assumption ? { assumption: link.assumption } : {}) };
    });
    return { materialKey, locator, text, links };
  });

  const present = new Set(addresses.map(({ materialKey }) => materialKey));
  const others = (draft.cards ?? []).filter(({ id }) => !present.has(id));
  const input = {
    stage: "verify",
    seller: { name: bases.names.seller },
    competitor: bases.names.competitor ? { name: bases.names.competitor } : null,
    lead: lead ?? null,
    text: addresses,
    supports: supportInput,
    calculations: draft.calculations.map(({ key, formula, inputs, result }) => ({ key, formula, inputs: inputs.map(({ name, value }) => ({ name, value })), result })),
    ...(others.length && [...present].some((key) => !key.startsWith("doc:")) ? { otherCards: others.map(({ id, title, say, points }) => ({ id, title, say, points })) } : {}),
  };
  const allowed = {
    supportKeys: [...supports.keys()],
    calculationKeys: draft.calculations.map(({ key }) => key),
    addresses: addresses.map(({ materialKey, locator }) => ({ materialKey, locator })),
  };
  return { input, allowed, supports, addresses };
}

// The lead's own lines are never linked: an objection is the lead's word, not our claim.
// The verifier still refuses a line that puts a false premise in the lead's mouth.
const saidByLead = (locator) => locator === "title" || locator.startsWith("leadSays[");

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
  const linked = hit.map(({ link }) => addressKey(link.materialKey, link.locator));
  const calculations = new Set(hit.map(({ link }) => link.calculationKey).filter(Boolean));
  if (fragment.calculationKey !== "" && !calculations.has(fragment.calculationKey)) return true;
  return fragment.supportKeys.some((key) => !linked.some((address) => supports.get(key)?.addresses.has(address)));
}

const plain = ({ materialKey, locator, verdict, note }) => ({ materialKey, locator, verdict, ...(note ? { note } : {}) });

function worseVerdicts(theses) {
  const verdicts = new Map(theses.map((entry) => [addressKey(entry.materialKey, entry.locator), { ...entry }]));
  const setWorse = (key, entry) => {
    const current = verdicts.get(key);
    if (!current || RANK[entry.verdict] > RANK[current.verdict]) verdicts.set(key, { ...current, ...entry });
  };
  return { verdicts, setWorse };
}

export function keepWorse(theses, others) {
  const { verdicts, setWorse } = worseVerdicts(theses);
  for (const entry of others) setWorse(addressKey(entry.materialKey, entry.locator), entry);
  return [...verdicts.values()].map(plain);
}

// reviews: the verifier's answer, already schema-checked. codeTheses: verdicts of task 15.
export function mergeVerdicts({ draft, texts, reviews, codeTheses, supports }) {
  const blocks = [];
  const formatErrors = [];
  const { verdicts, setWorse } = worseVerdicts(codeTheses);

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
      if (saidByLead(locator) && fragment.verdict === "supported" && text.includes(fragment.text)) continue;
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

  return { theses: [...verdicts.values()].map(plain), formatErrors, blocks };
}
