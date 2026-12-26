import { readFileSync } from "node:fs";

const rules = readFileSync(new URL(
  "../../../../agents/competitor-finder/instructions.md", import.meta.url,
), "utf8");
const section = rules.match(/^## Собери кандидатов\s*\n([\s\S]*?)(?=^## |(?![\s\S]))/mu);
if (!section?.[1].trim()) throw new Error("Missing competitor-finder research rules");

export function alternativesInstruction({ mode, sections }) {
  if (mode !== "research" || sections?.length !== 2 || !sections.includes(1) || !sections.includes(8)) return "";
  return `\n\n## Собери кандидатов\n\n${section[1].trim()}

Запиши находки в events, mentions и evidence. Утверждения и пробелы относятся только к изучаемому продукту. Условия остальных продуктов проверяются отдельными заданиями.`;
}
