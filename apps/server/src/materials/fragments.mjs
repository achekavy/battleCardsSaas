// Text of one field or row assembled from model parts, with exact boundaries.
// Offsets are Unicode code points of the version text before display links are
// substituted, as half-open intervals: "@start-end".

export class FragmentError extends Error {
  constructor(code, message = code) {
    super(message);
    this.name = "FragmentError";
    this.code = code;
  }
}

const codePoints = (text) => Array.from(text);

// A part is factual when it carries any basis: supports, a calculation or an assumption.
export const isFactual = (part) => part.supportKeys.length > 0 || part.calculationKey !== "" || part.assumption !== "";

export function assembleField(parts) {
  if (!Array.isArray(parts) || parts.length === 0) throw new FragmentError("empty_field");
  let text = "";
  let offset = 0;
  const spans = parts.map((part, index) => {
    if (typeof part.text !== "string" || part.text === "") throw new FragmentError("empty_part", `Part ${index} is empty`);
    const length = codePoints(part.text).length;
    const span = { start: offset, end: offset + length, part, index };
    text += part.text;
    offset += length;
    return span;
  });
  return { text, spans };
}

export function slice(text, start, end) {
  return codePoints(text).slice(start, end).join("");
}

// One factual part keeps the bare address; several get "@start-end" each.
export function spanLocators(base, spans) {
  const factual = spans.filter(({ part }) => isFactual(part));
  return factual.map((span) => ({ span, locator: factual.length === 1 ? base : `${base}@${span.start}-${span.end}` }));
}

// Parses "points[0]@3-19" into its base and range; checks the range against the text.
export function parseLocator(locator, text) {
  const match = /^(.+?)(?:@(\d+)-(\d+))?$/.exec(locator);
  const [, base, start, end] = match;
  if (start === undefined) return { base, start: 0, end: codePoints(text).length };
  const range = { base, start: Number(start), end: Number(end) };
  if (range.end <= range.start || range.end > codePoints(text).length) throw new FragmentError("bad_range", locator);
  return range;
}

// Unverified model text is plain text in Markdown: no headings, links, HTML or images survive.
export function escapeMarkdown(text, { lineStart = true } = {}) {
  const inline = text
    .replace(/\s+/g, " ")
    .replace(/[\\`*_[\]<>|~!]/g, (character) => `\\${character}`);
  if (!lineStart) return inline;
  return inline
    .replace(/^(\s*)([#+-])/, (_, space, marker) => `${space}\\${marker}`)
    .replace(/^(\s*\d+)([.)])/, (_, number, marker) => `${number}\\${marker}`);
}

// Markdown of one assembled field with [[e:<evidenceId>]] markers after each supported span.
// A span is at the line start while everything before it is blank, so a heading
// or list marker after a whitespace-only part is escaped too.
export function renderWithMarkers(text, spans, evidenceOfSpan) {
  let markdown = "";
  for (const span of spans) {
    const markers = isFactual(span.part) ? [...new Set(evidenceOfSpan(span))].map((id) => `[[e:${id}]]`).join("") : "";
    markdown += `${escapeMarkdown(slice(text, span.start, span.end), { lineStart: markdown.trim() === "" })}${markers}`;
  }
  return markdown;
}
