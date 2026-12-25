import { normalizePublicUrl, verifyPublicUrl } from "../intake/public-url.mjs";
import { enqueueJob } from "../ops/jobs.mjs";

const unresolvedStates = new Set(["unknown", "not_a_product", "unreachable"]);

function compare(left, right) {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function matchesPath(pathname, prefix) {
  const boundary = prefix.endsWith("/") ? prefix : `${prefix}/`;
  return pathname === prefix || pathname.startsWith(boundary);
}

function productIds(bindings) {
  return new Set(bindings.map(({ product_id: id }) => id));
}

function describeCandidates(ids, bindings) {
  const byProduct = new Map();
  for (const binding of bindings) {
    const { product_id: productId, name, url, is_main: isMain } = binding;
    if (!ids.has(productId)) continue;

    if (!byProduct.has(productId)) byProduct.set(productId, { name, urls: new Map() });
    const { urls } = byProduct.get(productId);
    urls.set(url, isMain || urls.get(url) === true);
  }

  return Array.from(byProduct, ([productId, { name, urls }]) => ({
    productId,
    name,
    urls: Array.from(urls)
      .sort(([left, leftMain], [right, rightMain]) => Number(rightMain) - Number(leftMain) || compare(left, right))
      .map(([url]) => url),
  })).sort((left, right) => compare(left.name, right.name) || compare(left.productId, right.productId));
}

function choose(ids, candidatesOnHost, allBindings) {
  if (ids.size === 1) return { state: "found", productId: ids.values().next().value };

  const preferred = productIds(candidatesOnHost.filter((binding) => (
    binding.is_main_product && ids.has(binding.product_id)
  )));
  if (preferred.size === 1) return { state: "found", productId: preferred.values().next().value };

  return { state: "candidates", candidates: describeCandidates(ids, allBindings) };
}

// Bindings are already verified, currently valid registry rows. Extra official
// addresses for the same products can be included to describe the choices.
export function resolveDomainBindings(url, bindings, { emptyState = "unknown" } = {}) {
  if (!unresolvedStates.has(emptyState)) throw new TypeError("Invalid unresolved registry state");
  const { hostname, pathname } = new URL(normalizePublicUrl(url, { external: false }));
  const hostBindings = bindings.filter(({ host }) => host === hostname);
  if (hostBindings.length === 0) return { state: emptyState };

  const ids = productIds(hostBindings);
  if (pathname === "/") return choose(ids, hostBindings, bindings);

  const specific = hostBindings.filter(({ path_prefix: prefix }) => prefix !== "/" && matchesPath(pathname, prefix));
  if (specific.length) {
    const longest = Math.max(...specific.map(({ path_prefix: prefix }) => prefix.length));
    const best = specific.filter(({ path_prefix: prefix }) => prefix.length === longest);
    return choose(productIds(best), hostBindings, bindings);
  }

  // A root binding does not establish ownership of an unknown path on a shared host.
  if (ids.size > 1) return { state: "candidates", candidates: describeCandidates(ids, bindings) };
  if (hostBindings.some(({ path_prefix: prefix }) => prefix === "/")) {
    return choose(ids, hostBindings, bindings);
  }
  return { state: "unknown" };
}

const alternativeKinds = new Set(["build", "status_quo"]);
const hostLockNamespace = 1_945_319_405;

// Current registry bindings on one host with the product's current name.
export async function currentBindings(db, host) {
  const { rows } = await db.query(`
    SELECT d.host, d.path_prefix, d.product_id, d.url, d.is_main, d.is_main_product, p.name
    FROM kb.product_domain d JOIN kb.product p ON p.id = d.product_id
    WHERE d.host = $1 AND d.valid_to IS NULL
    ORDER BY d.product_id, d.path_prefix, d.url
  `, [host]);
  return rows;
}

// A confirmed merge points a product to the one it duplicates; the chain is acyclic by decision.
async function followMerges(db, productId) {
  let id = productId;
  for (let depth = 0; depth < 16; depth += 1) {
    const { rows } = await db.query("SELECT merged_into_id FROM kb.product WHERE id = $1", [id]);
    if (!rows[0]?.merged_into_id) return id;
    id = rows[0].merged_into_id;
  }
  throw new Error("Merge chain too long");
}

async function canonicalCandidates(db, candidates) {
  const seen = new Map();
  for (const candidate of candidates) {
    const productId = await followMerges(db, candidate.productId);
    if (!seen.has(productId)) {
      const { rows } = await db.query("SELECT name FROM kb.product WHERE id = $1", [productId]);
      seen.set(productId, { ...candidate, productId, name: rows[0].name });
    }
  }
  return [...seen.values()];
}

export async function lookupUrl(db, url) {
  const { hostname } = new URL(normalizePublicUrl(url, { external: false }));
  const result = resolveDomainBindings(url, await currentBindings(db, hostname));
  if (result.state === "found") return { state: "found", productId: await followMerges(db, result.productId) };
  if (result.state !== "candidates") return result;
  const candidates = await canonicalCandidates(db, result.candidates);
  return candidates.length === 1 ? { state: "found", productId: candidates[0].productId } : { state: "candidates", candidates };
}

// A name, a former name or a mention only gives candidates; it never resolves on its own.
export async function lookupName(db, name) {
  const { rows } = await db.query(`
    SELECT p.id AS product_id, p.name FROM kb.product p
    WHERE lower(p.name) = lower($1)
       OR EXISTS (SELECT 1 FROM kb.product_name n WHERE n.product_id = p.id AND lower(n.name) = lower($1))
       OR EXISTS (SELECT 1 FROM kb.mention m WHERE lower(m.name) = lower($1) AND p.id = ANY(m.candidate_ids))
    ORDER BY p.name, p.id
  `, [name.normalize("NFKC").trim().replace(/\s+/gu, " ")]);
  if (!rows.length) return { state: "unknown" };
  const candidates = await canonicalCandidates(db, rows.map(({ product_id: productId, name: current }) => ({ productId, name: current })));
  return { state: "candidates", candidates };
}

// "Build it ourselves" and "keep as is" are buyer choices, not vendors.
export function lookupAlternative(kind) {
  if (!alternativeKinds.has(kind)) throw new TypeError("Unknown alternative kind");
  return { state: "alternative", kind };
}

export async function lockHosts(tx, hosts) {
  for (const host of [...new Set(hosts)].sort()) {
    await tx.query("SELECT pg_catalog.pg_advisory_xact_lock($1, pg_catalog.hashtext($2))", [hostLockNamespace, host]);
  }
}

// Address -> known product, choice, or one identify job per new host (task 5 merges same-host jobs).
export async function requestProduct({ kb, ops }, input, { lookup, taskId, budget, priority, reason, now }) {
  const url = await verifyPublicUrl(input, { lookup });
  const found = await lookupUrl(kb, url);
  if (found.state !== "unknown") return found;
  const job = await enqueueJob(ops, {
    taskId, mode: "identify", target: { url }, budget, priority,
  }, { reason, now });
  return { state: "identifying", jobId: job.id };
}
