import { randomUUID } from "node:crypto";
import { normalizeTermName, seedTerms } from "../catalog/catalog.mjs";
import { withTransaction } from "./pool.mjs";

const knownKinds = new Set(seedTerms.map(({ kind }) => kind));
const keyPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const termLockNamespace = 1_945_319_404;

export class TermConflictError extends Error {
  constructor() {
    super("Term key or name is ambiguous");
    this.name = "TermConflictError";
    this.code = "ambiguous_term";
  }
}

function assertKind(kind) {
  if (!knownKinds.has(kind)) throw new TypeError("Unknown term kind");
}

function termNames({ key, label, synonyms }) {
  return [key, label, ...synonyms].map(normalizeTermName);
}

function matchName(terms, name) {
  const normalized = normalizeTermName(name);
  const matches = terms.filter((term) => termNames(term).includes(normalized));
  if (matches.length > 1) throw new TermConflictError();
  return matches[0];
}

async function termsOfKind(db, kind) {
  const { rows } = await db.query(
    "SELECT id, kind, key, label, synonyms, parent_id FROM kb.term WHERE kind = $1 ORDER BY key",
    [kind],
  );
  return rows;
}

export async function findTerm(db, kind, name) {
  assertKind(kind);
  return matchName(await termsOfKind(db, kind), name);
}

export async function lockTermKinds(tx, kinds) {
  // Take locks in the same order when a transaction can add terms of several kinds.
  const orderedKinds = [...new Set(kinds)].sort();
  orderedKinds.forEach(assertKind);
  for (const kind of orderedKinds) {
    await tx.query("SELECT pg_catalog.pg_advisory_xact_lock($1, pg_catalog.hashtext($2))", [termLockNamespace, kind]);
  }
}

function keyFromLabel(label) {
  return normalizeTermName(label).normalize("NFKD").replace(/\p{M}/gu, "")
    .replace(/[^a-z0-9]+/gu, "-").replace(/^-|-$/gu, "");
}

function uniqueSynonyms(synonyms) {
  const seen = new Set();
  return synonyms.filter((name) => {
    const normalized = normalizeTermName(name);
    if (!normalized || seen.has(normalized)) return false;
    seen.add(normalized);
    return true;
  });
}

async function putTerm(tx, kind, label, { key, synonyms = [], parentId, createId = randomUUID }) {
  if (!normalizeTermName(label)) throw new TermConflictError();
  const terms = await termsOfKind(tx, kind);
  const existing = matchName(terms, label);
  if (existing && (key !== undefined && key !== existing.key
      || parentId !== undefined && parentId !== existing.parent_id)) {
    throw new TermConflictError();
  }

  const canonicalKey = existing?.key ?? key ?? keyFromLabel(label);
  if (!keyPattern.test(canonicalKey)) throw new TermConflictError();

  const names = {
    key: canonicalKey,
    label: existing?.label ?? label,
    synonyms: [...(existing?.synonyms ?? []), ...synonyms],
  };
  const normalizedSynonyms = uniqueSynonyms(names.synonyms);
  for (const name of [names.key, names.label, ...normalizedSynonyms]) {
    const owner = matchName(terms, name);
    if (owner && owner.id !== existing?.id) throw new TermConflictError();
  }

  if (existing) {
    if (normalizedSynonyms.length === existing.synonyms.length) return existing;
    const { rows: [updated] } = await tx.query(
      "UPDATE kb.term SET synonyms = $2 WHERE id = $1 RETURNING *",
      [existing.id, normalizedSynonyms],
    );
    return updated;
  }

  const { rows: [created] } = await tx.query(
    `INSERT INTO kb.term (id, kind, key, label, synonyms, parent_id)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
    [createId(), kind, canonicalKey, label, normalizedSynonyms, parentId ?? null],
  );
  return created;
}

// The caller holds a transaction. Lock all required kinds first when inserting several kinds.
export async function ensureTerm(tx, kind, label, options = {}) {
  await lockTermKinds(tx, [kind]);
  return putTerm(tx, kind, label, options);
}

export async function seedCatalogTerms(pool, { createId = randomUUID } = {}) {
  return withTransaction(pool, async (tx) => {
    await lockTermKinds(tx, knownKinds);
    for (const { kind, key, label, aliases } of seedTerms) {
      await putTerm(tx, kind, label, { key, synonyms: aliases, createId });
    }
  });
}
