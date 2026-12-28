import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";

const maxPdfBytes = 2 * 1024 * 1024;
const maxPdfPages = 40;
const maxTextBytes = 512 * 1024;
const maxPdfTimeMs = 3_000;
const pdfWorkerTask = "collector-pdf-text";

const blockedToolErrors = new Set([
  "invalid_tool_input", "max_uses_exceeded", "unsupported_content_type",
  "url_not_allowed", "url_not_in_prior_context", "url_too_long",
  "query_too_long", "request_too_large",
]);
const unavailableToolErrors = new Set(["too_many_requests", "unavailable", "url_not_accessible"]);

function callFailure(content) {
  const code = content?.error_code;
  if (blockedToolErrors.has(code)) return { outcome: "blocked", error: code };
  if (unavailableToolErrors.has(code)) return { outcome: "unreachable", error: code };
  if (code === "content_too_large") return { outcome: "partial", error: code };
  return { outcome: "unreachable", error: "invalid_tool_result" };
}

function utcTimestamp(value) {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString() : undefined;
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(value)) {
    return undefined;
  }
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 19) === value.slice(0, 19)
    ? value
    : undefined;
}

function safeQuery(value) {
  if (typeof value !== "string" || !value.trim() || value.length > 500 || /[\x00-\x1f\x7f]/u.test(value)) {
    return undefined;
  }
  if (/\b(?:access[_ -]?token|api[_ -]?key|password|signature|secret|token)\s*[=:]|\bbearer\s+\S/iu.test(value)) {
    return undefined;
  }
  return value;
}

function withAbort(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason);

  return new Promise((resolve, reject) => {
    const abort = () => {
      signal.removeEventListener("abort", abort);
      reject(signal.reason);
    };
    signal.addEventListener("abort", abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

async function pdfText(base64) {
  const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const load = getDocument({
    data: new Uint8Array(Buffer.from(base64, "base64")),
    disableFontFace: true,
    maxImageSize: 0,
    stopAtErrors: true,
    useSystemFonts: false,
    useWasm: false,
    useWorkerFetch: false,
  });
  try {
    const document = await load.promise;
    if (document.numPages > maxPdfPages) return { error: "pdf_page_limit" };

    const passages = [];
    let byteCount = 0;
    for (let index = 1; index <= document.numPages; index += 1) {
      const page = await document.getPage(index);
      const content = await page.getTextContent();
      const text = content.items
        .filter((item) => typeof item.str === "string")
        .map((item) => item.hasEOL ? `${item.str}\n` : item.str)
        .join("");
      page.cleanup();
      byteCount += Buffer.byteLength(text) + 1;
      if (byteCount > maxTextBytes) return { error: "document_text_limit" };
      passages.push(text);
    }
    return { text: passages.join("\n") };
  } catch (error) {
    return { error: error?.name === "PasswordException" ? "protected_pdf" : "unreadable_pdf" };
  } finally {
    await load.destroy();
  }
}

if (!isMainThread && workerData?.task === pdfWorkerTask) {
  const result = await pdfText(workerData.base64).catch(() => ({ error: "unreadable_pdf" }));
  parentPort.postMessage(result);
}

export async function readPdf(base64, signal) {
  if (base64.length > Math.ceil(maxPdfBytes / 3) * 4) return { error: "document_size_limit" };
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(base64) || base64.length % 4 !== 0) {
    return { error: "unreadable_pdf" };
  }
  if (Buffer.byteLength(base64, "base64") > maxPdfBytes) return { error: "document_size_limit" };
  if (signal?.aborted) return { error: "read_interrupted" };

  const worker = new Worker(new URL(import.meta.url), {
    workerData: { task: pdfWorkerTask, base64 },
    resourceLimits: { maxOldGenerationSizeMb: 96, maxYoungGenerationSizeMb: 24 },
    stdout: true,
    stderr: true,
  });
  worker.stdout.resume();
  worker.stderr.resume();
  let timer;
  try {
    const extracted = new Promise((resolve) => {
      timer = setTimeout(() => resolve({ error: "pdf_time_limit" }), maxPdfTimeMs);
      worker.once("message", resolve);
      worker.once("error", () => resolve({ error: "unreadable_pdf" }));
      worker.once("exit", () => resolve({ error: "unreadable_pdf" }));
    });
    return await withAbort(extracted, signal).catch(() => ({ error: "read_interrupted" }));
  } finally {
    clearTimeout(timer);
    await worker.terminate();
  }
}

async function readDocument(source, signal) {
  if (typeof source?.data !== "string") return { error: "unsupported_content_type" };
  if (source.type === "text") {
    return Buffer.byteLength(source.data) <= maxTextBytes ? { text: source.data } : { error: "document_size_limit" };
  }
  if (source.type === "base64" && source.media_type === "application/pdf") return readPdf(source.data, signal);
  return { error: "unsupported_content_type" };
}

export function createReadLog({ verifyUrl, allowedUrls, scope = [], questionId }) {
  if (typeof verifyUrl !== "function") throw new TypeError("A public URL verifier is required");
  const allowed = allowedUrls === undefined ? null : new Set(allowedUrls);
  const attemptScope = [...scope];
  const calls = new Map();
  let latestFinishedAt;
  let sealed = false;

  async function publicUrl(value, signal) {
    if (typeof value !== "string" || signal?.aborted) return undefined;
    try {
      const url = await withAbort(Promise.resolve().then(() => verifyUrl(value)), signal);
      return typeof url === "string" && url ? url : undefined;
    } catch {
      return undefined;
    }
  }

  async function publicQuery(value, signal) {
    const query = safeQuery(value);
    if (!query) return undefined;
    for (const match of query.matchAll(/https?:\/\/[^\s]+/giu)) {
      const literal = match[0];
      const url = await publicUrl(literal, signal);
      if (url !== literal && url !== `${literal}/`) return undefined;
    }
    return query;
  }

  function withinScope(url) {
    return url && (allowed === null || allowed.has(url));
  }

  function attempt(call, finishedAt, details) {
    return {
      key: call.key,
      scope: [...attemptScope],
      ...(questionId && { questionId }),
      startedAt: call.startedAt,
      finishedAt,
      ...details,
    };
  }

  async function recordSearch(call, content, finishedAt, signal) {
    const urls = new Set();
    const successful = Array.isArray(content);
    for (const item of successful ? content : []) {
      if (item?.type !== "web_search_result") continue;
      const url = await publicUrl(item.url, signal);
      if (withinScope(url)) urls.add(url);
    }

    call.billable = successful;
    const details = !successful ? callFailure(content) : {
      outcome: content.length ? "read" : "empty",
      readSummary: "Web search completed",
    };
    call.entry = {
      attempt: attempt(call, finishedAt, details),
      ...(call.query && { query: call.query }),
      urls: [...urls],
    };
  }

  async function recordFetch(call, content, finishedAt, signal) {
    const requested = call.requested;
    const isDocument = content?.type === "web_fetch_result";
    const url = isDocument ? await publicUrl(content.url, signal) : requested;
    const record = (details, page) => {
      call.entry = {
        attempt: attempt(call, finishedAt, {
          ...(withinScope(url) && { url }),
          ...details,
        }),
        ...(page && { page }),
      };
    };
    if (signal?.aborted) return record({ outcome: "partial", error: "read_interrupted" });
    if (!withinScope(requested) || !withinScope(url)) {
      return record({ outcome: "blocked", error: "url_not_allowed" });
    }
    if (!isDocument) return record(callFailure(content));

    const readAt = utcTimestamp(content.retrieved_at);
    if (!readAt || Date.parse(readAt) > Date.parse(finishedAt)) {
      return record({ outcome: "partial", error: "missing_read_time" });
    }
    if (content.content?.type !== "document") return record({ outcome: "partial", error: "invalid_tool_result" });
    const { text, error } = await readDocument(content.content.source, signal);
    if (error) {
      return record({
        outcome: error === "protected_pdf" || error === "unsupported_content_type" ? "blocked" : "partial",
        error,
      });
    }
    if (!text.trim()) return record({ outcome: "empty", readSummary: "Document has no extractable text" });
    return record({ outcome: "read", readSummary: "Document text retrieved" }, { url, readAt, text });
  }

  function snapshot() {
    const pages = [];
    const attempts = [];
    const searches = [];
    const reads = [];
    // A call counts once, in the response that carries its result: after pause_turn the API
    // runs a pending call in the next request. Calls refused by max_uses never ran.
    const toolCalls = { searches: 0, fetches: 0, billableSearches: 0, pendingSearches: 0, pendingFetches: 0 };
    for (const call of calls.values()) {
      const counter = !call.resolved ? "pending" : call.refused ? null : "done";
      if (call.tool === "web_search") {
        if (counter === "done") toolCalls.searches += 1;
        if (counter === "pending") toolCalls.pendingSearches += 1;
        if (call.billable) toolCalls.billableSearches += 1;
        if (call.entry) searches.push(call.entry);
      } else {
        if (counter === "done") toolCalls.fetches += 1;
        if (counter === "pending") toolCalls.pendingFetches += 1;
        if (call.entry) {
          reads.push(call.entry);
          if (call.entry.page) pages.push(call.entry.page);
        }
      }
      if (call.entry) attempts.push(call.entry.attempt);
    }
    return structuredClone({ pages, attempts, searches, reads, toolCalls });
  }

  async function append(message, { startedAt, finishedAt, signal }) {
    if (sealed) throw new Error("Read log is closed");
    const start = utcTimestamp(startedAt);
    const finish = utcTimestamp(finishedAt);
    if (!start || !finish || Date.parse(start) > Date.parse(finish)) throw new TypeError("Invalid tool call interval");
    latestFinishedAt = finish;
    const blocks = Array.isArray(message?.content) ? message.content : [];

    for (const block of blocks) {
      if (block?.type !== "server_tool_use" || (block.name !== "web_search" && block.name !== "web_fetch")) continue;
      if (block.caller && block.caller.type !== "direct") continue;
      if (typeof block.id !== "string" || !block.id || calls.has(block.id)) continue;
      const search = block.name === "web_search";
      calls.set(block.id, {
        key: `${search ? "search" : "read"}-${calls.size + 1}`,
        tool: block.name,
        ...(search
          ? { query: await publicQuery(block.input?.query, signal) }
          : { requested: await publicUrl(block.input?.url, signal) }),
        startedAt: start,
      });
    }
    for (const block of blocks) {
      if (block?.type !== "web_search_tool_result" && block?.type !== "web_fetch_tool_result") continue;
      const call = calls.get(block.tool_use_id);
      if (!call || call.entry || block.type !== `${call.tool}_tool_result`) continue;
      call.resolved = true;
      call.refused = block.content?.error_code === "max_uses_exceeded";
      if (call.tool === "web_search") await recordSearch(call, block.content, finish, signal);
      else await recordFetch(call, block.content, finish, signal);
    }
    return snapshot();
  }

  function finish() {
    sealed = true;
    for (const call of calls.values()) {
      if (call.entry) continue;
      call.entry = {
        attempt: attempt(call, latestFinishedAt, {
          ...(withinScope(call.requested) && { url: call.requested }),
          outcome: "unreachable",
          error: "tool_result_missing",
        }),
        ...(call.tool === "web_search" && { ...(call.query && { query: call.query }), urls: [] }),
      };
    }
    return snapshot();
  }

  return { append, snapshot, finish };
}
