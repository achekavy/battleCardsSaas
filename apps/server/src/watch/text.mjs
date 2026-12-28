import { createHash } from "node:crypto";
import { parseDocument } from "htmlparser2";
import { readPdf } from "../collector/read-log.mjs";
import { normalizeWhitespace, quoteOnPage } from "../intake/evidence.mjs";

// Page text for the nightly watcher: HTML or PDF -> lines -> outcome, fingerprint,
// quote check and a bounded diff. Pure functions, no network and no database.

export const MIN_TEXT_CHARS = 200;
export const DIFF_LIMIT_CHARS = 8_000;

const SKIPPED = new Set(["script", "style", "noscript", "template", "svg", "head"]);
const LINE_BREAKS = new Set([
  "address", "article", "aside", "blockquote", "br", "dd", "div", "dl", "dt", "figcaption", "figure",
  "footer", "form", "h1", "h2", "h3", "h4", "h5", "h6", "header", "hr", "li", "main", "nav", "ol", "p",
  "pre", "section", "table", "td", "th", "tr", "ul",
]);

const ELEMENT_TYPES = new Set(["tag", "script", "style"]);

// Raw text of an HTML body: block elements as line breaks, skipped subtrees left out.
// Entities are decoded by the parser; iterative walk keeps deep pages off the call stack.
export function htmlText(html) {
  const pieces = [];
  const stack = parseDocument(html).children.slice().reverse();
  while (stack.length > 0) {
    const item = stack.pop();
    if (typeof item === "string") {
      pieces.push(item);
    } else if (item.type === "text") {
      pieces.push(item.data);
    } else if (ELEMENT_TYPES.has(item.type) && !SKIPPED.has(item.name)) {
      const block = LINE_BREAKS.has(item.name);
      if (block) stack.push("\n");
      for (let index = item.children.length - 1; index >= 0; index -= 1) stack.push(item.children[index]);
      if (block) stack.push("\n");
    }
  }
  return pieces.join("");
}

// Collapses spaces inside each line, drops empty lines. Non-breaking spaces count as spaces.
export function normalizeLines(raw) {
  return raw
    .split("\n")
    .map((line) => line.replace(/\s+/gu, " ").trim())
    .filter(Boolean)
    .join("\n");
}

// Outcome of the extraction itself. The caller keeps `partial` from the download as is.
const PDF_OUTCOME = {
  protected_pdf: "blocked",
  unreadable_pdf: "empty",
  pdf_page_limit: "partial",
  pdf_time_limit: "partial",
  document_size_limit: "partial",
  document_text_limit: "partial",
  read_interrupted: "partial",
};

// body: Buffer from the page reader. Returns { outcome, text, fingerprint, error? }.
export async function readPageText({ body, contentType }) {
  let raw;
  if (contentType === "application/pdf") {
    const extracted = await readPdf(body.toString("base64"));
    if (extracted.error) {
      return { outcome: PDF_OUTCOME[extracted.error] ?? "empty", text: "", fingerprint: fingerprint(""), error: extracted.error };
    }
    raw = extracted.text;
  } else {
    raw = htmlText(body.toString("utf8"));
  }
  const text = normalizeLines(raw);
  const outcome = Array.from(text).length < MIN_TEXT_CHARS ? "empty" : "read";
  return { outcome, text, fingerprint: fingerprint(text) };
}

export function fingerprint(text) {
  return createHash("sha256").update(text).digest("hex");
}

// Same whitespace rules as the intake: a quote must be a whole run of the page text.
export function quoteFound(quote, text) {
  const needle = normalizeWhitespace(quote);
  return needle !== "" && quoteOnPage(needle, normalizeWhitespace(text));
}

// Indexes of lines that have no unused equal line in `others` (multiset comparison).
function unmatchedIndexes(lines, others) {
  const available = new Map();
  for (const line of others) available.set(line, (available.get(line) ?? 0) + 1);
  const unmatched = [];
  lines.forEach((line, index) => {
    const count = available.get(line) ?? 0;
    if (count > 0) available.set(line, count - 1);
    else unmatched.push(index);
  });
  return unmatched;
}

// Removed lines as "- line", then new lines that changed, each with one neighbour line on both sides.
// Returns null when the excerpt is longer than the limit: the page then goes to the model at once.
export function changedExcerpt(before, after, limit = DIFF_LIMIT_CHARS) {
  const oldLines = before === "" ? [] : before.split("\n");
  const newLines = after === "" ? [] : after.split("\n");
  const removed = unmatchedIndexes(oldLines, newLines).map((index) => `- ${oldLines[index]}`);
  const shown = new Set();
  for (const index of unmatchedIndexes(newLines, oldLines)) {
    for (let near = index - 1; near <= index + 1; near += 1) {
      if (near >= 0 && near < newLines.length) shown.add(near);
    }
  }
  const added = [...shown].sort((left, right) => left - right).map((index) => newLines[index]);
  const excerpt = [removed.join("\n"), added.join("\n")].filter(Boolean).join("\n\n");
  return Array.from(excerpt).length > limit ? null : excerpt;
}
