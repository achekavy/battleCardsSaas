import { currentBindings } from "../registry/lookup.mjs";
import { normalizePublicUrl, PublicUrlError, verifyPublicUrl } from "./public-url.mjs";

const destination = String.raw`https?://(?:[^()\s]|\([^()\s]*\))+`;
const markdown = String.raw`(?<![!\\])\[([^\[\]\n]+)\]\((${destination})\)`;
const whitespace = (text) => text.replace(/\s+/gu, " ").trim();
const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

export const isAbsoluteAddress = (input) => /^https?:\/\//iu.test(input?.trim() ?? "");

function publicTarget(input) {
  if (!isAbsoluteAddress(input)) return null;
  try {
    const sourceUrl = normalizePublicUrl(input, { external: false });
    return sourceUrl === normalizePublicUrl(input) ? sourceUrl : null;
  } catch (error) {
    if (!(error instanceof PublicUrlError)) throw error;
    return null;
  }
}

// Read labels literally. A Markdown destination is attached only to its full label.
function linkTargets(quote, name, lineBreaks) {
  const label = escape(whitespace(name));
  const literalName = new RegExp(`^${label}$`, "iu");
  const targets = [];
  const plainText = quote.replace(new RegExp(markdown, "giu"), (link, label, url, index) => {
    if (literalName.test(label)) targets.push({ url, index, end: index + link.length });
    return " ".repeat(link.length);
  });
  const plain = String.raw`(?<![\p{L}\p{M}\p{N}_\[\]-])${label} \((${destination})\)`;
  for (const match of plainText.matchAll(new RegExp(plain, "giu"))) {
    // An adjacent capitalized word could make this a longer product name.
    const prefix = plainText.slice(0, match.index);
    if (!lineBreaks.has(match.index - 1) && /(?<![\p{L}\p{N}])\p{Lu}[\p{L}\p{M}\p{N}'’-]* $/u.test(prefix)) continue;
    targets.push({ url: match[1], index: match.index, end: match.index + match[0].length });
  }
  return targets;
}

function targetsInQuote(item, name, pageText) {
  const page = whitespace(pageText);
  const lineBreaks = new Set();
  let removed = 0;
  for (const gap of pageText.trim().matchAll(/\s+/gu)) {
    if (/[\r\n]/u.test(gap[0])) lineBreaks.add(gap.index - removed);
    removed += gap[0].length - 1;
  }
  const links = linkTargets(page, name, lineBreaks);
  const targets = [];
  for (let index = page.indexOf(item.quote); index !== -1; index = page.indexOf(item.quote, index + 1)) {
    for (const link of links) {
      if (link.index >= index && link.end <= index + item.quote.length) {
        targets.push({ url: publicTarget(link.url), prefix: item.quote.slice(0, link.index - index) });
      }
    }
  }
  return targets;
}

// Keep display text for the existing role and direction checks. URLs are not role evidence.
export function linkLabels(quote) {
  return quote.replace(new RegExp(`${markdown}| \\(${destination}\\)`, "giu"), (_, label) => label ?? "");
}

// The exact evidence keys still have to survive recording inside the transaction.
export async function prepareMentionAddresses(prepared, { lookup } = {}) {
  const proofs = new Map();
  const checked = new Map();
  const candidates = [
    ...prepared.batch.mentions.map((mention) => [mention, mention.evidenceKeys]),
    ...prepared.batch.events.flatMap(({ participants, evidenceKeys }) =>
      participants.map((participant) => [participant, evidenceKeys])),
  ];
  for (const [target, keys] of candidates) {
    const url = publicTarget(target.domain);
    if (!url) continue;
    const seen = new Set();
    const matching = new Map();
    for (const key of keys) {
      const item = prepared.evidence.get(key);
      if (!item) continue;
      const targets = targetsInQuote(item, target.name, prepared.attempts.get(item.attemptKey).page.text);
      for (const link of targets) seen.add(link.url);
      const prefixes = targets.filter((link) => link.url === url).map((link) => link.prefix);
      if (prefixes.length) matching.set(key, prefixes);
    }
    if (!matching.size || seen.size !== 1) continue;
    if (!checked.has(url)) {
      checked.set(url, verifyPublicUrl(url, { lookup }).catch((error) => {
        if (!(error instanceof PublicUrlError)) throw error;
        return null;
      }));
    }
    if (await checked.get(url) === url) proofs.set(target, { url, keys: [...matching.keys()], prefixes: matching });
  }
  return proofs;
}

export async function recordMentionAddress(tx, mentionId, proof, recorded) {
  if (!proof) return;
  for (const key of proof.keys) {
    const item = recorded.evidence.get(key);
    if (!item) continue;
    await tx.query(`
      INSERT INTO kb.mention_address (mention_id, url, evidence_id, check_attempt_id)
      VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING
    `, [mentionId, proof.url, item.id, item.attemptId]);
  }
}

export async function resolvedMentionAddress(tx, name, urls) {
  if (urls.length !== 1) return null;
  const [url] = urls;
  const { hostname, pathname } = new URL(url);
  const bindings = await currentBindings(tx, hostname);
  const exact = bindings.filter((binding) => binding.url === url);
  const specific = bindings.filter(({ path_prefix: path }) => (
    path !== "/" && (pathname === path || pathname.startsWith(path.endsWith("/") ? path : `${path}/`))
  ));
  const longest = Math.max(...specific.map(({ path_prefix: path }) => path.length));
  const best = exact.length ? exact : specific.filter(({ path_prefix: path }) => path.length === longest);
  const ids = new Set(best.map(({ product_id: id }) => id));
  if (ids.size !== 1) return null;
  const { rows } = await tx.query(`
    WITH RECURSIVE chain (id, merged_into_id, depth) AS (
      SELECT id, merged_into_id, 1 FROM kb.product WHERE id = $1
      UNION ALL
      SELECT p.id, p.merged_into_id, c.depth + 1 FROM kb.product p JOIN chain c ON p.id = c.merged_into_id
      WHERE c.depth < 16
    )
    SELECT p.id FROM chain JOIN kb.product p USING (id) WHERE p.status = 'active'
      AND (lower(p.name) = lower($2) OR EXISTS (
        SELECT 1 FROM kb.product_name n WHERE n.product_id = p.id AND lower(n.name) = lower($2)
      ))
  `, [[...ids][0], whitespace(name.normalize("NFKC"))]);
  return rows[0]?.id ?? null;
}

export async function storedMentionUrls(tx, mentionId) {
  const { rows } = await tx.query("SELECT DISTINCT url FROM kb.mention_address WHERE mention_id = $1", [mentionId]);
  return rows.map(({ url }) => url);
}
