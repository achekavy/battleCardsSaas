import assert from "node:assert/strict";
import test from "node:test";
import {
  DIFF_LIMIT_CHARS, changedExcerpt, fingerprint, htmlText, normalizeLines, quoteFound, readPageText,
} from "../src/watch/text.mjs";

// No network and no stored files: HTML is inline, the PDF is built here with one text stream.

const lines = (html) => normalizeLines(htmlText(html)).split("\n");
const long = (text) => `${text} ${"Included in every plan, see the terms for details. ".repeat(5)}`;

function pdfWith(textLines) {
  const shows = textLines.map((line) => `(${line}) Tj 0 -16 Td`).join(" ");
  const stream = `BT /F1 12 Tf 72 720 Td ${shows} ET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let out = "%PDF-1.4\n";
  const offsets = objects.map((body, index) => {
    const offset = Buffer.byteLength(out);
    out += `${index + 1} 0 obj\n${body}\nendobj\n`;
    return offset;
  });
  const xref = Buffer.byteLength(out);
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
    + offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")
    + `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

test("htmlText leaves out scripts, styles, templates, svg and the head", () => {
  const html = `<!DOCTYPE html><html><head><title>Plans</title><style>p { color: red }</style></head>
    <body><script>var price = 49;</script><noscript>Enable JS</noscript><template>Hidden</template>
    <svg><text>Icon</text></svg><p>Starter plan</p></body></html>`;
  assert.deepEqual(lines(html), ["Starter plan"]);
});

test("block elements start new lines, inline elements stay on one line", () => {
  const html = `<div><span>Pro</span> <b>plan</b></div><p>$49 per month</p>
    <ul><li>One</li><li>Two</li></ul><table><tr><td>Seats</td><td>5</td></tr></table>`;
  assert.deepEqual(lines(html), ["Pro plan", "$49 per month", "One", "Two", "Seats", "5"]);
});

test("entities are decoded and non-breaking spaces become spaces", () => {
  assert.deepEqual(lines("<p>Price&nbsp;&amp;&nbsp;terms&euro;49</p>"), ["Price & terms€49"]);
  assert.deepEqual(lines("<p>Price\u00a0\u00a0 per\u2003seat</p>"), ["Price per seat"]);
});

test("a quote that spans a line break is found", () => {
  const text = normalizeLines(htmlText("<h2>Starter</h2><p>plan</p><p>$49 per month</p>"));
  assert.equal(quoteFound("Starter plan $49", text), true);
  assert.equal(quoteFound("Starter\nplan", text), true);
});

test("a quote does not match inside a different number", () => {
  const text = normalizeLines(htmlText("<p>$149 per month</p>"));
  assert.equal(quoteFound("$49 per month", text), false);
  assert.equal(quoteFound("49", text), false);
  assert.equal(quoteFound("149", text), true);
  assert.equal(quoteFound("   ", text), false);
});

test("the same text gives the same fingerprint, a changed number gives another", async () => {
  const page = (markup) => readPageText({ body: Buffer.from(markup), contentType: "text/html" });
  const first = await page(`<div><p>${long("Starter plan $49.")}</p></div>`);
  const same = await page(`<section>\n  <p>${long("Starter   plan\t$49.")}</p>\n</section>`);
  const other = await page(`<p>${long("Starter plan $59.")}</p>`);
  assert.equal(first.outcome, "read");
  assert.equal(first.fingerprint, fingerprint(first.text));
  assert.equal(same.fingerprint, first.fingerprint);
  assert.notEqual(other.fingerprint, first.fingerprint);
});

test("pages with under 200 characters of text are empty", async () => {
  const short = await readPageText({ body: Buffer.from("<html><body><p>Hi</p></body></html>"), contentType: "text/html" });
  assert.equal(short.outcome, "empty");
  assert.equal(short.text, "Hi");
  const enough = await readPageText({ body: Buffer.from(`<p>${long("Starter plan")}</p>`), contentType: "text/html" });
  assert.equal(enough.outcome, "read");
});

test("PDF text goes through the same line rules and quote check", async () => {
  // Lines stay inside the page width: pdf.js drops glyphs that run past the right edge.
  const body = pdfWith([
    "Starter plan costs $49 per month.",
    "Included in every plan, see the terms for details.",
    "Included in every plan, see the terms for details.",
    "Included in every plan, see the terms for details.",
    "Included in every plan, see the terms for details.",
  ]);
  const result = await readPageText({ body, contentType: "application/pdf" });
  assert.equal(result.outcome, "read");
  assert.ok(result.text.includes("see the terms for details."));
  assert.equal(quoteFound("Starter plan costs $49", result.text), true);
  assert.equal(quoteFound("costs $149", result.text), false);
});

test("PDF without text and damaged PDF are empty, with a safe error code for damage", async () => {
  const scan = await readPageText({ body: pdfWith([]), contentType: "application/pdf" });
  assert.equal(scan.outcome, "empty");
  const damaged = await readPageText({ body: Buffer.from("not a pdf at all"), contentType: "application/pdf" });
  assert.equal(damaged.outcome, "empty");
  assert.equal(damaged.error, "unreadable_pdf");
});

test("changedExcerpt shows removed and changed lines with one neighbour", () => {
  const before = ["Intro", "Starter plan $49 per month", "Terms apply", "Footer"].join("\n");
  const after = ["Intro", "Starter plan $59 per month", "Terms apply", "Footer"].join("\n");
  assert.equal(
    changedExcerpt(before, after),
    "- Starter plan $49 per month\n\nIntro\nStarter plan $59 per month\nTerms apply",
  );
});

test("changedExcerpt is null when the excerpt passes the limit", () => {
  const before = "Old line";
  const after = Array.from({ length: 90 }, (_, index) => `Plan ${index} ${"x".repeat(100)}`).join("\n");
  assert.ok(Array.from(after).length > DIFF_LIMIT_CHARS);
  assert.equal(changedExcerpt(before, after), null);
  assert.equal(changedExcerpt(after, after), "");
});
