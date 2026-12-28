import { createHash, randomUUID } from "node:crypto";
import { validateFindingBatch } from "../contracts/validate.mjs";
import { verifyPublicUrl } from "./public-url.mjs";

const readOutcomes = new Set(["read", "partial"]);

export class BatchRunError extends Error {
  constructor() {
    super("Batch does not belong to this run");
    this.name = "BatchRunError";
    this.code = "batch_run_mismatch";
  }
}

function sha256(text) {
  return createHash("sha256").update(text).digest("hex");
}

export function normalizeWhitespace(text) {
  return text.replace(/\s+/gu, " ").trim();
}

function timestamp(value) {
  return Date.parse(value);
}

// run is the ops.collector_run row the batch claims to come from.
export function verifyBatchRun(batch, run) {
  validateFindingBatch(batch);
  if (
    !run || batch.runId !== run.id || batch.batchId !== run.batch_id
    || batch.taskId !== run.task?.taskId || batch.collector !== run.collector
    || batch.productId !== run.task.productId || (batch.identity !== undefined && run.task.mode !== "identify")
  ) {
    throw new BatchRunError();
  }
  return batch;
}

function readingFor(attempt, pages) {
  if (!readOutcomes.has(attempt.outcome)) return null;
  const start = timestamp(attempt.startedAt);
  const end = timestamp(attempt.finishedAt);
  const candidates = pages.filter(({ readAt }) => {
    const at = timestamp(readAt);
    // The provider can truncate retrieval time to whole seconds.
    const earliest = readAt.includes(".") ? start : Math.floor(start / 1_000) * 1_000;
    return at >= earliest && at <= end;
  });
  // One URL with different texts inside one attempt stays ambiguous until a new read.
  if (new Set(candidates.map(({ text }) => text)).size > 1) return null;
  return candidates.sort((left, right) => timestamp(right.readAt) - timestamp(left.readAt))[0] ?? null;
}

// A quote must not cut a number: "49 per month" is not on a page that says "$149 per month".
export function quoteOnPage(quote, text) {
  for (let at = text.indexOf(quote); at !== -1; at = text.indexOf(quote, at + 1)) {
    const before = text.slice(Math.max(0, at - 2), at);
    const after = text.slice(at + quote.length, at + quote.length + 2);
    const cutsStart = /^\p{N}/u.test(quote) && /\p{N}[.,]?$/u.test(before);
    const cutsEnd = /\p{N}$/u.test(quote) && /^[.,]?\p{N}/u.test(after);
    if (!cutsStart && !cutsEnd) return true;
  }
  return false;
}

const bareHost = (host) => host.toLowerCase().replace(/^www\./u, "");

// vendorHosts: hosts the registry links to this vendor, main domain first. Subdomains count.
// Every page there is published by the vendor and named by the main domain, so the vendor's
// own subdomains and extra domains never look like independent publishers.
function publisherOf(url, vendorHosts) {
  const host = bareHost(new URL(url).hostname);
  const bases = vendorHosts.map(bareHost);
  const onVendorSite = bases.some((base) => host === base || host.endsWith(`.${base}`));
  return { publisher: onVendorSite ? bases[0] : host, onVendorSite };
}

// Batch pages, attempts and quotes -> verified records keyed by batch key, plus rejections.
// Runs outside the transaction: it resolves DNS for every address in the batch.
export async function prepareEvidence(batch, run, { lookup, vendorHosts = [] } = {}) {
  verifyBatchRun(batch, run);
  const verifiedUrls = new Map();
  function canonicalUrl(input) {
    if (!verifiedUrls.has(input)) {
      const verification = verifyPublicUrl(input, { external: false, lookup }).catch(() => null);
      verifiedUrls.set(input, verification);
    }
    return verifiedUrls.get(input);
  }
  const rejected = [];
  const reads = new Map();

  for (const page of batch.pages) {
    const url = await canonicalUrl(page.url);
    if (!url) continue;
    const entries = reads.get(url) ?? [];
    entries.push({ ...page, url });
    reads.set(url, entries);
  }

  const attempts = new Map();
  for (const attempt of batch.attempts) {
    const url = attempt.url === undefined ? null : await canonicalUrl(attempt.url);
    if (attempt.url !== undefined && !url) {
      rejected.push({ key: attempt.key, reason: "non_public_attempt_url" });
      continue;
    }
    if (timestamp(attempt.startedAt) > timestamp(attempt.finishedAt)) {
      rejected.push({ key: attempt.key, reason: "invalid_attempt_interval" });
      continue;
    }
    const page = url ? readingFor(attempt, reads.get(url) ?? []) : null;
    const publisher = url ? publisherOf(url, vendorHosts).publisher : null;
    attempts.set(attempt.key, { ...attempt, url, page, publisher });
  }

  const evidence = new Map();
  for (const item of batch.evidence) {
    const attempt = attempts.get(item.attemptKey);
    const url = await canonicalUrl(item.url);
    const quote = normalizeWhitespace(item.quote);
    const site = url ? publisherOf(url, vendorHosts) : null;
    let reason;
    if (!url) reason = "non_public_evidence_url";
    else if (!attempt || !attempt.page) reason = "missing_reading";
    else if (attempt.url !== url) reason = "attempt_url_mismatch";
    else if (!quote || Array.from(quote).length > 500 || !quoteOnPage(quote, normalizeWhitespace(attempt.page.text))) {
      reason = "quote_not_found";
    } else if (item.authorType === "vendor" && !site.onVendorSite) {
      reason = "author_not_vendor";
    }
    if (reason) {
      rejected.push({ key: item.key, reason });
      continue;
    }
    const quoteHash = sha256(quote);
    evidence.set(item.key, {
      ...item, url, quote, quoteHash, observedAt: attempt.page.readAt, publisher: site.publisher,
      // Mirrors and reprints of one quote share an origin and are not independent support.
      originKey: quoteHash,
    });
  }

  return { batch, attempts, evidence, rejected };
}

async function sourceId(tx, url, publisher, createId) {
  await tx.query(`
    INSERT INTO kb.source (id, url, publisher) VALUES ($1, $2, $3)
    ON CONFLICT (url) DO NOTHING
  `, [createId(), url, publisher]);
  const { rows } = await tx.query("SELECT id FROM kb.source WHERE url = $1 FOR UPDATE", [url]);
  return rows[0].id;
}

async function updateSource(tx, id, attempt) {
  // The latest outcome is tracked separately; a failure never erases the last text.
  await tx.query(`
    UPDATE kb.source SET last_outcome = $2, last_outcome_at = $3
    WHERE id = $1 AND (last_outcome_at IS NULL OR last_outcome_at < $3)
  `, [id, attempt.outcome, attempt.finishedAt]);
  if (!attempt.page) return;
  // Only a fresher completed read replaces the text; a late delivery keeps the newer one.
  await tx.query(`
    UPDATE kb.source
    SET last_text = $2, last_text_hash = $3, last_read_at = $4, last_read_outcome = $5
    WHERE id = $1 AND (last_read_at IS NULL OR last_read_at < $4)
  `, [id, attempt.page.text, sha256(attempt.page.text), attempt.page.readAt, attempt.outcome]);
}

async function knownQuestions(tx, productId, attempts) {
  const ids = [...new Set([...attempts.values()].flatMap(({ questionId }) => questionId ?? []))];
  if (!ids.length) return new Set();
  const { rows } = await tx.query(
    "SELECT id FROM kb.question WHERE id = ANY($1) AND product_id IS NOT DISTINCT FROM $2",
    [ids, productId ?? null],
  );
  return new Set(rows.map(({ id }) => id));
}

// Writes pages, attempts and quotes inside the intake transaction. Claims are not touched.
// Returns server IDs by batch key; anything resting on a rejected attempt is rejected too.
export async function recordEvidence(tx, prepared, { productId = prepared.batch.productId, createId = randomUUID } = {}) {
  const { batch } = prepared;
  const rejected = [...prepared.rejected];
  const questions = await knownQuestions(tx, productId, prepared.attempts);
  const attempts = new Map();

  // Lock sources in URL order: batches reading the same pages in another order must not deadlock.
  const byUrl = [...prepared.attempts.values()].map((attempt) => [attempt.url ?? "", attempt]);
  byUrl.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  for (const [, attempt] of byUrl) {
    if (attempt.questionId !== undefined && !questions.has(attempt.questionId)) {
      rejected.push({ key: attempt.key, reason: "unknown_question" });
      continue;
    }
    const source = attempt.url ? await sourceId(tx, attempt.url, attempt.publisher, createId) : null;
    const { rows } = await tx.query(`
      INSERT INTO kb.check_attempt
        (id, run_id, batch_id, key, product_id, source_id, question_id, scope,
         started_at, finished_at, read_at, outcome, read_summary, error)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
      ON CONFLICT (run_id, batch_id, key) DO NOTHING
      RETURNING id
    `, [
      createId(), batch.runId, batch.batchId, attempt.key, productId ?? null, source,
      attempt.questionId ?? null, attempt.scope, attempt.startedAt, attempt.finishedAt,
      attempt.page?.readAt ?? null, attempt.outcome, attempt.readSummary ?? null, attempt.error ?? null,
    ]);
    const id = rows[0]?.id ?? (await tx.query(
      "SELECT id FROM kb.check_attempt WHERE run_id = $1 AND batch_id = $2 AND key = $3",
      [batch.runId, batch.batchId, attempt.key],
    )).rows[0].id;
    if (source) await updateSource(tx, source, attempt);
    attempts.set(attempt.key, { ...attempt, id, sourceId: source });
  }

  const evidence = new Map();
  for (const item of prepared.evidence.values()) {
    const attempt = attempts.get(item.attemptKey);
    if (!attempt) {
      rejected.push({ key: item.key, reason: "rejected_dependency" });
      continue;
    }
    const inserted = await tx.query(`
      INSERT INTO kb.evidence
        (id, source_id, locator, quote, quote_hash, author_type, material_type, published_at,
         first_seen_at, origin_key)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
      ON CONFLICT (source_id, locator, quote_hash) DO NOTHING
    `, [
      createId(), attempt.sourceId, item.locator ?? null, item.quote, item.quoteHash, item.authorType,
      item.materialType, item.publishedAt ?? null, item.observedAt, item.originKey,
    ]);
    // A stored quote is immutable: a later delivery gets its first author and material type.
    const { rows } = await tx.query(`
      SELECT id, author_type, material_type, to_char(published_at, 'YYYY-MM-DD') AS published_at
      FROM kb.evidence
      WHERE source_id = $1 AND locator IS NOT DISTINCT FROM $2 AND quote_hash = $3
    `, [attempt.sourceId, item.locator ?? null, item.quoteHash]);
    const [{ id, author_type: authorType, material_type: materialType, published_at: publishedAt }] = rows;
    // A later delivery of an older read moves the first sighting back.
    await tx.query(
      "UPDATE kb.evidence SET first_seen_at = $2 WHERE id = $1 AND first_seen_at > $2",
      [id, item.observedAt],
    );
    await tx.query(`
      INSERT INTO kb.evidence_attempt (evidence_id, check_attempt_id) VALUES ($1, $2)
      ON CONFLICT DO NOTHING
    `, [id, attempt.id]);
    const { publishedAt: _delivered, ...delivered } = item;
    evidence.set(item.key, {
      ...delivered, authorType, materialType, ...(publishedAt ? { publishedAt } : {}),
      id, attemptId: attempt.id, sourceId: attempt.sourceId, created: inserted.rowCount === 1,
    });
  }

  return { attempts, evidence, rejected };
}
