import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { checkCardFormat } from "../src/verify/format.mjs";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const validator = join(root, "agents/battlecard-generator/scripts/validate.py");
const control = JSON.parse(await readFile(join(root, "docs/battlecards/snitcher/leadfeeder.json"), "utf8"));
const clone = (value) => structuredClone(value);

// Runs the original Python validator on one file. A launch failure is a test
// failure, never a card rejection.
function runValidator(file) {
  return new Promise((resolve, reject) => {
    execFile("uv", ["run", "--offline", "--quiet", validator, file], { cwd: root, timeout: 60_000 }, (error, stdout, stderr) => {
      const code = error ? error.code : 0;
      if (code !== 0 && code !== 1) {
        reject(new Error(`validate.py did not run (${error?.code ?? error?.message}): ${stderr}`));
        return;
      }
      resolve({ code, stdout });
    });
  });
}

const twoSummaries = clone(control);
twoSummaries[1] = { ...clone(control[0]), id: "leadfeeder.summary.second" };

const cases = [
  { name: "positive control set", key: "leadfeeder", cards: control, js: null, py: "формат проверен" },
  { name: "empty set", key: "leadfeeder", cards: [], js: "empty", py: "Нет подтверждённых карточек" },
  { name: "repeated ID", key: "leadfeeder", cards: [...clone(control), clone(control[3])], js: "/13/id is repeated", py: "повтор id" },
  { name: "wrong prefix", key: "dealfront", cards: control, js: "/0/id does not match", py: "id не совпадает с именем файла или темой" },
  {
    name: "wrong topic",
    key: "leadfeeder",
    cards: control.map((card, index) => (index === 1 ? { ...card, topic: "support" } : card)),
    js: "/1/id does not match",
    py: "[1] leadfeeder.price.free: id не совпадает",
  },
  { name: "two summaries", key: "leadfeeder", cards: twoSummaries, js: "/ has more than one summary card", py: "Больше одной общей карточки" },
  {
    name: "private source",
    key: "leadfeeder",
    cards: control.map((card, index) => (index === 2 ? { ...card, sources: [{ ...card.sources[0], kind: "private" }] } : card)),
    js: "/2/sources/0/kind must be public",
    py: "непубличный источник",
  },
  {
    name: "impossible date",
    key: "leadfeeder",
    cards: control.map((card, index) => (index === 0 ? { ...card, sources: [{ ...card.sources[0], checkedAt: "2026-02-30" }] } : card)),
    js: "/0/sources/0/checkedAt must match format \"date\"",
    py: "$[0].sources[0].checkedAt: '2026-02-30' is not a 'date'",
  },
  {
    name: "extra field",
    key: "leadfeeder",
    cards: control.map((card, index) => (index === 0 ? { ...card, confidence: "high" } : card)),
    js: "/0/confidence must NOT have additional properties",
    py: "'confidence' was unexpected",
  },
  {
    name: "missing feature",
    key: "leadfeeder",
    cards: control.map((card, index) => {
      if (index !== 4) return card;
      const { feature, ...rest } = card;
      return rest;
    }),
    js: "/4/feature must have required property 'feature'",
    py: "'feature' is a required property",
  },
  {
    name: "31 words in say",
    key: "leadfeeder",
    cards: control.map((card, index) => (index === 0 ? { ...card, say: Array.from({ length: 31 }, (_, n) => `word${n}`).join(" ") } : card)),
    js: "/0/say must match pattern",
    py: ["$[0].say: 'word0 word1", "word30' does not match"],
  },
  {
    name: "two questions in ask",
    key: "leadfeeder",
    cards: control.map((card, index) => (index === 0 ? { ...card, ask: "Which plan did they quote? And when?" } : card)),
    js: "/0/ask must match pattern",
    py: "$[0].ask: 'Which plan did they quote? And when?' does not match",
  },
  // Other examples from "Проверка кодом", item 4.
  {
    name: "feature on another topic",
    key: "leadfeeder",
    cards: control.map((card, index) => (index === 1 ? { ...card, feature: "free-plan" } : card)),
    js: "/1 must NOT be valid",
    py: ["$[1]: {", "should not be valid under {'required': ['feature']}"],
  },
  {
    name: "four lead replies",
    key: "leadfeeder",
    cards: control.map((card, index) => (index === 0 ? { ...card, leadSays: card.leadSays.slice(0, 4) } : card)),
    js: "/0/leadSays must NOT have fewer than 5 items",
    py: ["$[0].leadSays: [", "is too short"],
  },
  {
    name: "four points",
    key: "leadfeeder",
    cards: control.map((card, index) => (index === 0 ? { ...card, points: [...card.points, "One more", "And another"].slice(0, 4) } : card)),
    js: "/0/points must NOT have more than 3 items",
    py: ["$[0].points: [", "is too long"],
  },
  {
    name: "title without quotes",
    key: "leadfeeder",
    cards: control.map((card, index) => (index === 0 ? { ...card, title: card.title.slice(1, -1) } : card)),
    js: "/0/title must match pattern",
    py: ["$[0].title: \"We're looking at Leadfeeder too\" does not match"],
  },
  // Python's \s also matches U+001C-U+001F and U+0085, JavaScript's does not:
  // without the extra rule these two passed here and failed in validate.py.
  {
    name: "31 words joined by U+001C",
    key: "leadfeeder",
    cards: control.map((card, index) => (index === 0 ? { ...card, say: Array.from({ length: 31 }, (_, n) => `word${n}`).join("\u001c") } : card)),
    js: "/0/say has a control character",
    py: ["$[0].say: 'word0\\x1cword1", "does not match"],
  },
  {
    name: "blank point made of U+0085",
    key: "leadfeeder",
    cards: control.map((card, index) => (index === 0 ? { ...card, points: ["\u0085", card.points[1]] } : card)),
    js: "/0/points/0 has a control character",
    py: "$[0].points[0]: '\\x85' does not match '\\\\S'",
  },
];

// Ajv follows ECMA-262 regexes, Python's re is looser in these spots. The server
// keeps the stricter result while validate.py accepts the same file.
const serverStricter = [
  { name: "ID with trailing newline", cards: control.map((card, index) => (index === 1 ? { ...card, id: `${card.id}\n` } : card)), js: "/1/id must match pattern" },
  { name: "ask with trailing newline", cards: control.map((card, index) => (index === 0 ? { ...card, ask: `${card.ask}\n` } : card)), js: "/0/ask must match pattern" },
  { name: "carriage return in title", cards: control.map((card, index) => (index === 0 ? { ...card, title: "\"Both\rsides\"" } : card)), js: "/0/title must match pattern" },
  { name: "point made of U+FEFF", cards: control.map((card, index) => (index === 0 ? { ...card, points: ["﻿", card.points[1]] } : card)), js: "/0/points/0 must match pattern" },
];

// The validator compares the file stem with the ID prefix, so each case gets its own folder.
async function validatorRun(directory, name, key, cards) {
  const folder = join(directory, name.replace(/[^a-z0-9]+/gi, "-"));
  await mkdir(folder);
  const file = join(folder, `${key}.json`);
  await writeFile(file, JSON.stringify(cards));
  return runValidator(file);
}

test("the control set and every negative case agree with validate.py", async (t) => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "pair-format-")));
  t.after(() => rm(directory, { recursive: true, force: true }));
  assert.ok(relative(root, directory).startsWith(".."), "temporary files must stay outside the repository");

  for (const entry of cases) {
    const result = checkCardFormat(entry.key, entry.cards);
    if (entry.js === null) {
      assert.deepEqual(result, { empty: false, formatErrors: [] }, entry.name);
    } else if (entry.js === "empty") {
      assert.deepEqual(result, { empty: true, formatErrors: [] }, entry.name);
    } else {
      assert.equal(result.empty, false, entry.name);
      assert.ok(result.formatErrors.some((error) => error.startsWith(entry.js)), `${entry.name}: ${JSON.stringify(result.formatErrors)}`);
    }

    const python = await validatorRun(directory, entry.name, entry.key, entry.cards);
    const accepted = entry.js === null;
    assert.equal(python.code, accepted ? 0 : 1, `${entry.name}: exit code\n${python.stdout}`);
    for (const reason of [entry.py].flat()) {
      assert.ok(python.stdout.includes(reason), `${entry.name}: expected "${reason}" in\n${python.stdout}`);
    }
    assert.equal(result.formatErrors.length === 0 && !result.empty, accepted, `${entry.name}: both must agree`);
  }
});

test("where regexes differ, the server stays stricter than validate.py", async (t) => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "pair-format-")));
  t.after(() => rm(directory, { recursive: true, force: true }));

  for (const entry of serverStricter) {
    const result = checkCardFormat("leadfeeder", entry.cards);
    assert.ok(result.formatErrors.some((error) => error.startsWith(entry.js)), `${entry.name}: ${JSON.stringify(result.formatErrors)}`);
    const python = await validatorRun(directory, entry.name, "leadfeeder", entry.cards);
    assert.equal(python.code, 0, `${entry.name}: validate.py rejects it now, move the case to the shared list\n${python.stdout}`);
  }
});

test("schema errors come first, like in the validator", () => {
  const broken = control.map((card, index) => (index === 0 ? { ...card, id: "Leadfeeder.summary.shortlist" } : card));
  broken.push(clone(control[1]));
  const { formatErrors } = checkCardFormat("leadfeeder", broken);
  assert.ok(formatErrors.some((error) => error.startsWith("/0/id must match pattern")));
  assert.ok(!formatErrors.some((error) => error.includes("is repeated")), "extra rules wait for a clean schema pass");
});

test("non-array input is rejected, not treated as empty", () => {
  assert.equal(checkCardFormat("leadfeeder", {}).empty, false);
  assert.ok(checkCardFormat("leadfeeder", {}).formatErrors[0].startsWith("/ must be array"));
  assert.equal(checkCardFormat("leadfeeder", null).empty, false);
});
