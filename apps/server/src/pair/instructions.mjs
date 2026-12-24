import { readFileSync } from "node:fs";

// The manual generator instruction stays the single source of editorial rules.
// The server takes its brief, document and card sections, never the research
// section, and puts the server-specific rules first.
const agentDirectory = new URL("../../../../agents/battlecard-generator/", import.meta.url);
const read = (name) => readFileSync(new URL(name, agentDirectory), "utf8");

export const EDITORIAL_SECTIONS = {
  brief: "Справка о нас",
  document: "Документ по конкуренту",
  cards: "Карточки на звонок",
};

function sections(markdown) {
  const result = new Map();
  for (const block of markdown.split(/^(?=## )/m).slice(1)) {
    const [heading, ...body] = block.split("\n");
    result.set(heading.slice(3).trim(), body.join("\n").trim());
  }
  return result;
}

export function editorialRules(markdown = read("instructions.md")) {
  const found = sections(markdown);
  return Object.fromEntries(Object.entries(EDITORIAL_SECTIONS).map(([part, heading]) => {
    const body = found.get(heading);
    if (!body) throw new Error(`Editorial section is missing or empty: ${heading}`);
    return [part, `## ${heading}\n\n${body}`];
  }));
}

const stages = {
  brief: { file: "pair-build.md", parts: ["brief"], line: "Стадия: справка продавца. Верни только сторону seller." },
  pair: { file: "pair-build.md", parts: ["document", "cards"], line: "Стадия: документ и карточки одной пары за один ответ." },
  verify: { file: "pair-verify.md", parts: ["brief", "document", "cards"], line: "Стадия: независимая сверка переданного текста." },
};

export const STAGES = Object.keys(stages);

export function getInstruction(stage) {
  const config = stages[stage];
  if (!config) throw new TypeError(`Unknown pair stage: ${stage}`);
  const rules = editorialRules();
  const server = read(config.file).trim();
  if (!server) throw new Error(`Server instruction is empty: ${config.file}`);
  return [server, "# Редакционные правила", ...config.parts.map((part) => rules[part]), config.line].join("\n\n");
}
