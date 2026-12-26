import { validateFindingBatch, validateResearchTask } from "../contracts/validate.mjs";
import { normalizePublicUrl, verifyPublicUrl } from "../intake/public-url.mjs";
import { normalizeDraft } from "./draft-schema.mjs";

const fitForEvidence = new Set(["read", "partial"]);
// A search that ran, even with no results, is a check. A read counts only with its text:
// an empty or failed document (a scan, a block) says nothing about what the page lacks.
const searchChecks = new Set(["read", "empty"]);
const failureCodes = new Set([
  "budget_exhausted", "deadline_exceeded", "max_tokens", "pause_without_progress", "refusal",
  "request_aborted", "tool_budget_exceeded", "transport_error", "unexpected_stop_reason", "usage_unavailable",
]);
const findingLists = ["evidence", "claims", "events", "gaps", "mentions"];

function canonicalUrl(value) {
  try {
    return normalizePublicUrl(value, { external: false });
  } catch {
    return null;
  }
}

function providerPages(log) {
  const attempts = new Map(log.attempts.map((attempt) => [attempt.key, attempt]));
  const pages = [];
  const byUrl = new Map();
  for (const reading of log.reads) {
    const attempt = attempts.get(reading.attempt.key);
    const page = reading.page;
    if (!attempt || !fitForEvidence.has(attempt.outcome) || !page || attempt.url !== page.url) continue;
    const entries = byUrl.get(page.url) ?? [];
    if (!entries.some(({ page: earlier }) => earlier.readAt === page.readAt && earlier.text === page.text)) {
      pages.push({ url: page.url, readAt: page.readAt, text: page.text });
    }
    entries.push({ attempt, page });
    byUrl.set(page.url, entries);
  }
  return { pages, byUrl };
}

function matchingEvidence(item, reads) {
  const url = canonicalUrl(item.url);
  if (!url) return { reason: "non_public_evidence_url" };
  const entries = reads.get(url);
  if (!entries?.length) return { reason: "missing_reading" };
  if (new Set(entries.map(({ page }) => page.text)).size > 1) return { reason: "ambiguous_reading" };
  const latest = entries.reduce((best, candidate) => {
    const readDifference = Date.parse(candidate.page.readAt) - Date.parse(best.page.readAt);
    if (readDifference) return readDifference > 0 ? candidate : best;
    return Date.parse(candidate.attempt.finishedAt) >= Date.parse(best.attempt.finishedAt) ? candidate : best;
  });
  return { item: { ...item, url, attemptKey: latest.attempt.key } };
}

function inQuestionScope(attempt, gap, task) {
  if (attempt.questionId && task.questionIds?.length && !task.questionIds.includes(attempt.questionId)) return false;
  const sections = attempt.scope.filter((value) => /^[1-9]$/.test(value));
  const predicates = attempt.scope.filter((value) => !/^[1-9]$/.test(value));
  return (!sections.length || sections.includes(String(gap.section))) &&
    (!predicates.length || predicates.includes(gap.predicate));
}

function matchingGap(gap, log, task, reads) {
  const scoped = [...log.reads, ...log.searches].filter(({ attempt }) => inQuestionScope(attempt, gap, task));
  const checked = new Set();
  let usable = false;
  for (const entry of gap.checked) {
    const url = canonicalUrl(entry);
    const links = scoped.filter(({ attempt, query }) => query === entry || (url && attempt.url === url));
    if (!links.length) continue;
    const query = links.find((link) => link.query === entry);
    checked.add(query ? entry : url);
    for (const { attempt, page, urls } of links) {
      if (urls) {
        if (searchChecks.has(attempt.outcome)) usable = true;
        continue;
      }
      const urlReads = reads.get(attempt.url) ?? [];
      if (page && new Set(urlReads.map((reading) => reading.page.text)).size === 1) usable = true;
    }
  }
  if (gap.kind === "not_found" && !usable) return { reason: "missing_checked_attempt" };
  return { item: { ...gap, checked: [...checked] } };
}

async function checkedIdentity(identity, verifyUrl) {
  const checked = new Map();
  function verify(value) {
    const canonical = canonicalUrl(value);
    if (!canonical) return null;
    if (!checked.has(canonical)) checked.set(canonical, Promise.resolve().then(() => verifyUrl(canonical)).catch(() => null));
    return checked.get(canonical);
  }
  const vendorUrl = await verify(identity.vendor.domain);
  if (!vendorUrl) return null;
  const vendor = new URL(vendorUrl);
  if (vendor.pathname !== "/" || vendor.search || vendor.hash) return null;
  const products = await Promise.all(identity.products.map(async (product) => {
    const urls = await Promise.all(product.urls.map(verify));
    return urls.every(Boolean) ? { ...product, urls: [...new Set(urls)] } : null;
  }));
  if (products.some((product) => !product)) return null;
  return { ...identity, vendor: { ...identity.vendor, domain: vendor.hostname }, products };
}

function uniqueKeys(draft) {
  return findingLists.every((field) => {
    const entries = draft[field] ?? [];
    return new Set(entries.map(({ key }) => key)).size === entries.length;
  });
}

export async function buildFindingBatch({
  task, batchId, runId, message, log, error = null,
  verifyUrl = (url) => verifyPublicUrl(url, { external: false }),
}) {
  validateResearchTask(task);
  const batch = {
    batchId,
    taskId: task.taskId,
    runId,
    collector: "checklist@1",
    ...(task.productId === undefined ? {} : { productId: task.productId }),
    pages: [],
    attempts: log.attempts,
    evidence: [],
    claims: [],
    events: [],
    gaps: [],
    mentions: [],
  };
  validateFindingBatch(batch);
  const failure = (code) => ({ batch, error: code, rejected: [] });
  if (error) return failure(failureCodes.has(error) ? error : "collector_failed");
  if (message?.stop_reason !== "end_turn") {
    const stop = message?.stop_reason;
    return failure(failureCodes.has(stop) ? stop : "unexpected_stop_reason");
  }

  const lastText = Array.isArray(message.content) ? message.content.findLast((block) => block?.type === "text") : null;
  if (typeof lastText?.text !== "string" || !lastText.text.trim()) return failure("missing_final_draft");
  let decoded;
  try {
    decoded = JSON.parse(lastText.text);
  } catch {
    return failure("invalid_draft_json");
  }
  let draft;
  try {
    draft = normalizeDraft(task.mode, decoded);
  } catch {
    return failure("invalid_draft_shape");
  }
  if (!uniqueKeys(draft)) return failure("duplicate_finding_key");

  const { pages, byUrl } = providerPages(log);
  const rejected = [];
  const evidence = [];
  for (const draftEvidence of draft.evidence) {
    const { item, reason } = matchingEvidence(draftEvidence, byUrl);
    if (reason) rejected.push({ key: draftEvidence.key, reason });
    else evidence.push(item);
  }
  const keys = new Set(evidence.map(({ key }) => key));
  const dependenciesExist = (entry) => (entry.evidenceKeys ?? []).every((key) => keys.has(key));
  const checkDependencies = (entries) => entries.filter((entry) => {
    if (dependenciesExist(entry)) return true;
    rejected.push({ key: entry.key, reason: "missing_evidence_dependency" });
    return false;
  });

  const gaps = [];
  for (const gap of checkDependencies(draft.gaps ?? [])) {
    const { item, reason } = matchingGap(gap, log, task, byUrl);
    if (reason) rejected.push({ key: gap.key, reason });
    else gaps.push(item);
  }

  const candidate = draft.identity?.[0];
  let identity;
  if (candidate) {
    // Unreachability comes from the real reads (intake derives it), never from the model.
    if (candidate.verdict === "unreachable") {
      rejected.push({ key: "identity", reason: "unreachable_not_from_reads" });
    } else if (!candidate.evidenceKeys.length || !dependenciesExist(candidate)) {
      rejected.push({ key: "identity", reason: "missing_evidence_dependency" });
    } else {
      identity = await checkedIdentity(candidate, verifyUrl);
      if (!identity) rejected.push({ key: "identity", reason: "non_public_identity_url" });
    }
  }

  const findings = {
    ...batch,
    ...(identity && { identity }),
    pages,
    evidence,
    claims: checkDependencies(draft.claims ?? []),
    events: checkDependencies(draft.events ?? []),
    gaps,
    mentions: checkDependencies(draft.mentions),
  };
  try {
    return { batch: validateFindingBatch(findings), error: null, rejected };
  } catch {
    return failure("invalid_finding_batch");
  }
}
