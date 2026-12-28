import { randomUUID } from "node:crypto";
import { linkLabels } from "./mention-address.mjs";
import { normalizeTermName } from "../catalog/catalog.mjs";
import { ensureTerm, findTerm, lockTermKinds } from "../db/terms.mjs";
import { checkClaim } from "./claims.mjs";

const termConditions = ["region", "customerType"];

function termInputs(observation) {
  const fields = Object.entries(observation.subject ?? {})
    .filter(([field, name]) => field !== "plan" && typeof name === "string" && normalizeTermName(name));
  for (const field of termConditions) {
    const name = observation.conditions?.[field];
    if (typeof name === "string" && normalizeTermName(name)) fields.push([field, name]);
  }
  for (const field of ["unit"]) {
    const name = observation.value?.[field];
    if (typeof name === "string" && normalizeTermName(name)) fields.push(["meter", name]);
  }
  return fields;
}

async function productPlans(tx, productId) {
  const { rows } = await tx.query("SELECT id, name, former_names FROM kb.plan WHERE product_id = $1", [productId]);
  const plans = new Map();
  for (const { id, name, former_names: former } of rows) {
    for (const label of [name, ...former]) plans.set(normalizeTermName(label), id);
  }
  return plans;
}

async function knownClaim(tx, claimId) {
  if (claimId === undefined) return undefined;
  const { rows } = await tx.query(
    "SELECT id, product_id AS \"productId\", identity_key AS \"identityKey\" FROM kb.claim WHERE id = $1",
    [claimId],
  );
  return rows[0] ?? null;
}

// One ClaimObservation of a known product -> checked claim with observation rows, or a rejection.
// Unknown words and plans are created only after the quotes support the observation.
async function checkOne(tx, productId, observation, evidence, options, createId) {
  const terms = new Map();
  for (const [kind, name] of termInputs(observation)) {
    const found = await findTerm(tx, kind, name).catch(() => undefined);
    if (found) terms.set(`${kind}:${normalizeTermName(name)}`, found.key);
  }
  const plans = await productPlans(tx, productId);
  const pending = { terms: new Map(), plan: null };
  const resolvers = {
    resolveTerm(kind, name) {
      const known = terms.get(`${kind}:${normalizeTermName(name)}`);
      if (known) return known;
      const provisional = `new-${pending.terms.size + 1}`;
      pending.terms.set(`${kind}:${normalizeTermName(name)}`, { kind, name, provisional });
      return provisional;
    },
    resolvePlan(_, name) {
      const known = plans.get(normalizeTermName(name));
      if (known) return known;
      pending.plan ??= { id: createId(), name: name.trim() };
      return pending.plan.id;
    },
  };
  const expectedClaimId = await knownClaim(tx, observation.claimId);
  const checked = checkClaim(productId, observation, evidence, {
    ...options, ...resolvers, expectedClaimId,
  });
  if (checked.ok === false) return checked;
  if (!pending.terms.size && !pending.plan) return checked;

  // Lock every kind once, in a fixed order, before adding words.
  await lockTermKinds(tx, [...pending.terms.values()].map(({ kind }) => kind));
  for (const { kind, name } of pending.terms.values()) {
    try {
      const term = await ensureTerm(tx, kind, name.trim(), { createId });
      terms.set(`${kind}:${normalizeTermName(name)}`, term.key);
    } catch (error) {
      if (error.name !== "TermConflictError") throw error;
      return { ok: false, reason: "ambiguous_term", field: kind };
    }
  }
  if (pending.plan) {
    await tx.query(`
      INSERT INTO kb.plan (id, product_id, name) VALUES ($1, $2, $3)
      ON CONFLICT (product_id, name) DO NOTHING
    `, [pending.plan.id, productId, pending.plan.name]);
    plans.clear();
    for (const [label, id] of await productPlans(tx, productId)) plans.set(label, id);
  }
  pending.terms.clear();
  pending.plan = null;
  return checkClaim(productId, observation, evidence, { ...options, ...resolvers, expectedClaimId });
}

// ClaimObservations and the recorded evidence of one batch -> checked claims with the rows
// for their observations. Nothing about versions is decided or written here.
export async function checkObservations(tx, productId, observations, recorded, options = {}) {
  const { createId = randomUUID, allowedScope } = options;
  const attemptScopes = new Map([...recorded.attempts.values()].map(({ key, scope }) => [key, scope]));
  const evidence = new Map([...recorded.evidence].map(([key, item]) => [key, { ...item, scope: attemptScopes.get(item.attemptKey) }]));
  const product = options.publicProduct;
  // Plans already known for the product and plans named anywhere in the batch: a quote naming one of
  // them cannot support a claim without a plan, whatever the order of the claims.
  const { rows } = await tx.query("SELECT name, former_names FROM kb.plan WHERE product_id = $1", [productId]);
  const planNames = [...new Set([
    ...rows.flatMap(({ name, former_names: former }) => [name, ...former]),
    ...observations.map(({ subject }) => subject?.plan).filter((name) => typeof name === "string" && name.trim()),
  ].map((name) => name.trim()))];
  const accepted = [];
  const rejected = [];
  for (const observation of observations) {
    const items = observation.evidenceKeys?.map((key) => evidence.get(key));
    if (product && items?.every(Boolean) && !sharedClaimsBelongToProduct(product, observation, items, recorded.attempts)) {
      rejected.push({ key: observation.key, reason: "product_not_supported" });
      continue;
    }
    const checked = await checkOne(tx, productId, observation, evidence, {
      allowedScope,
      planNames,
      // Vendor authorship was already tied to the vendor's own site when the quote was verified.
      isOfficial: (_, item) => item.authorType === "vendor",
    }, createId);
    if (checked.ok === false) {
      rejected.push({ key: observation.key, reason: checked.reason });
      continue;
    }
    accepted.push({
      key: observation.key,
      claim: {
        productId, section: observation.section, predicate: observation.predicate,
        subject: checked.subject, conditions: checked.conditions, identityKey: checked.identityKey,
        subjectTerms: checked.subjectTerms,
      },
      observations: checked.evidence.map((item) => ({
        claimId: observation.claimId ?? null, evidenceId: item.id, attemptId: item.attemptId, observedAt: item.observedAt, originKey: item.originKey,
        publisher: item.publisher, value: checked.value, vendorWording: observation.vendorWording,
        kind: observation.kind, effectiveFrom: observation.effectiveFrom ?? null,
        effectiveTo: observation.effectiveTo ?? null, limitations: observation.limitations ?? null,
      })),
    });
  }
  return { accepted, rejected };
}

export async function ensureClaim(tx, claim, { createId = randomUUID } = {}) {
  await tx.query(`
    INSERT INTO kb.claim (id, product_id, section, predicate, subject, conditions, identity_key)
    VALUES ($1, $2, $3, $4, $5, $6, $7)
    ON CONFLICT (identity_key) DO NOTHING
  `, [createId(), claim.productId, claim.section, claim.predicate, claim.subject, claim.conditions, claim.identityKey]);
  const { rows } = await tx.query("SELECT id FROM kb.claim WHERE identity_key = $1", [claim.identityKey]);
  return rows[0].id;
}

// Observations are immutable, so the version they support is decided before the insert.
// Returns false for a repeated delivery of the same claim, evidence and reading time.
export async function insertObservation(tx, claimId, row, versionId, { createId = randomUUID, recordedAt = new Date() } = {}) {
  const { rowCount } = await tx.query(`
    INSERT INTO kb.observation
      (id, claim_id, evidence_id, check_attempt_id, observed_at, value, vendor_wording, kind,
       effective_from, effective_to, limitations, version_id, recorded_at)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
    ON CONFLICT (claim_id, evidence_id, observed_at) DO NOTHING
  `, [
    createId(), claimId, row.evidenceId, row.attemptId, row.observedAt, row.value, row.vendorWording,
    row.kind, row.effectiveFrom, row.effectiveTo, row.limitations, versionId, recordedAt,
  ]);
  return rowCount === 1;
}

// The vendor's site may contain several products. A non-root binding can identify a
// product-specific page; shared pages require product evidence as well as fact evidence.
export async function publicProductContext(tx, productId) {
  const { rows } = await tx.query(`
    SELECT p.id, v.main_domain AS domain,
      ARRAY(SELECT DISTINCT name FROM kb.product_name WHERE product_id = p.id) || p.name AS names,
      coalesce((SELECT json_agg(json_build_object('host', d.host, 'path_prefix', d.path_prefix))
        FROM kb.product_domain d WHERE d.product_id = p.id AND d.valid_to IS NULL), '[]') AS bindings
    FROM kb.product own JOIN kb.vendor v ON v.id = own.vendor_id
    JOIN kb.product p ON p.vendor_id = v.id AND p.status <> 'merged'
    WHERE own.id = $1
  `, [productId]);
  const own = rows.find(({ id }) => id === productId);
  if (!own || rows.length < 2) return null;
  const bareHost = (host) => host.replace(/^www\./u, "");
  const hosts = [own.domain, ...rows.flatMap(({ bindings }) => bindings.map(({ host }) => host))].filter(Boolean).map(bareHost);
  const names = rows.flatMap(({ id, names }) => names.map((name) => ({ id, name }))).sort((a, b) => b.name.length - a.name.length);
  return {
    pageScope({ url }) {
      const { hostname, pathname } = new URL(url);
      const host = bareHost(hostname);
      if (!hosts.some((base) => host === base || host.endsWith(`.${base}`))) return "outside";
      const matches = rows.flatMap(({ id, bindings }) => bindings.filter(({ host, path_prefix: path }) => (
        host === hostname && path !== "/" && (pathname === path || pathname.startsWith(path.endsWith("/") ? path : `${path}/`))
      )).map(({ path_prefix: path }) => ({ id, length: path.length })));
      const deepest = Math.max(...matches.map(({ length }) => length));
      const ids = new Set(matches.filter(({ length }) => length === deepest).map(({ id }) => id));
      return ids.size === 1 && ids.has(productId) ? "own" : "shared";
    },
    namedProducts(text) {
      const found = new Set();
      let remaining = linkLabels(text).replace(/https?:\/\/\S+/giu, " ").normalize("NFKC").replace(/\s+/gu, " ");
      for (const { name } of names) {
        const literal = name.normalize("NFKC").replace(/[.*+?^${}()|[\]\\]/gu, "\\$&").replace(/\s+/gu, " ");
        const pattern = new RegExp(`(?<![\\p{L}\\p{M}\\p{N}_])${literal}(?![\\p{L}\\p{M}\\p{N}_])`, "giu");
        if (!pattern.test(remaining)) continue;
        for (const entry of names) {
          if (entry.name.toLowerCase() === name.toLowerCase()) found.add(entry.id);
        }
        remaining = remaining.replace(pattern, " ");
      }
      return found;
    },
    productId,
  };
}

function proofRegions(text) {
  const regions = [];
  const headings = [];
  let paragraph = [];
  function flush() {
    if (paragraph.length) {
      regions.push([...headings.map(({ line }) => line), ...paragraph].join(" ").replace(/\s+/gu, " ").trim());
    }
    paragraph = [];
  }
  for (const line of text.split(/\r?\n/u)) {
    const heading = /^ {0,3}(#{1,6})\s/u.exec(line);
    if (heading) {
      flush();
      const level = heading[1].length;
      while (headings.at(-1)?.level >= level) headings.pop();
      headings.push({ line, level });
    } else if (!line.trim()) flush();
    else paragraph.push(line);
  }
  flush();
  return regions;
}

function sharedClaimsBelongToProduct(product, observation, items, attempts) {
  const namesOnlyProduct = (text) => {
    const ids = product.namedProducts(text);
    return ids.size === 1 && ids.has(product.productId);
  };
  return items.every((item) => {
    const scope = product.pageScope(item);
    if (scope === "outside") return true;
    const names = product.namedProducts(item.quote);
    // A registry successor statement explicitly relates two products, and the
    // registry still checks closure and direction before applying it.
    if (observation.predicate === "product.successor" && names.has(product.productId) && /\bsuccessor\b/iu.test(item.quote)) return true;
    if (names.size) return namesOnlyProduct(item.quote);
    const text = attempts.get(item.attemptKey).page.text;
    const regions = proofRegions(text).filter((region) => region.includes(item.quote));
    if (scope === "own") {
      return regions.every((region) => [...product.namedProducts(region)].every((id) => id === product.productId));
    }
    const links = items.filter(({ attemptId, quote }) => attemptId === item.attemptId && namesOnlyProduct(quote));
    return regions.length > 0 && regions.every((region) => (
      namesOnlyProduct(region) && links.some(({ quote }) => region.includes(quote))
    ));
  });
}
