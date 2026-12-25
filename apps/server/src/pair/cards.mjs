import { checkDerivedParts, linkField } from "../materials/links.mjs";
import { CONCLUSION_SECTIONS } from "./document.mjs";

// Cards of one pair from the same build answer as the document. A card rests
// only on the rows it names, and those rows must sit in the section of its topic:
// price → 5, reputation → 1 and 8, narrow topics → their group of section 6,
// summary → the conclusions of section 2.

const GROUP_OF_TOPIC = { feature: "features", integrations: "integrations", security: "security", implementation: "implementation", support: "support" };

function rowFits(topic, offered) {
  if (topic === "price") return offered.section === 5;
  if (topic === "reputation") return offered.section === 1 || offered.section === 8;
  if (topic === "summary") return offered.section === 2;
  return offered.section === 6 && offered.group === GROUP_OF_TOPIC[topic];
}

export function assembleCards(value, plan, prepared, sourcesOf) {
  const situations = new Map(prepared.situations.map((situation) => [situation.key, situation]));
  // Supports a conclusion row actually used become available to cards built on it.
  const usedByRow = new Map();
  for (const row of value.rows) {
    const used = usedByRow.get(row.key) ?? new Set();
    for (const part of row.parts) for (const key of part.supportKeys) used.add(key);
    usedByRow.set(row.key, used);
  }

  const cards = [];
  const links = [];
  const evidence = [];
  for (const card of value.cards) {
    const situation = situations.get(card.situationKey);
    const allowed = new Set();
    for (const rowKey of card.rowKeys) {
      const offered = plan.offered.get(rowKey);
      if (!rowFits(situation.topic, offered)) throw Object.assign(new Error("wrong_section"), { code: "wrong_section", card: situation.id, rowKey });
      for (const key of offered.supportKeys) allowed.add(key);
      if (CONCLUSION_SECTIONS.includes(offered.section)) for (const key of usedByRow.get(rowKey) ?? []) allowed.add(key);
    }
    const fields = [["say", card.say], ...card.points.map((point, index) => [`points[${index}]`, point.parts]), ["ask", card.ask]];
    const cardLinks = [];
    const cardEvidence = [];
    const texts = {};
    for (const [base, parts] of fields) {
      checkDerivedParts(parts, allowed, `${situation.id} ${base}`);
      const linked = linkField({ materialKey: situation.id, base, parts, context: plan.context });
      texts[base] = linked.text;
      cardLinks.push(...linked.links);
      cardEvidence.push(...linked.evidence);
    }
    const sources = sourcesOf(cardLinks, cardEvidence);
    if (!Array.isArray(sources) || sources.length === 0) throw Object.assign(new Error("card_without_sources"), { code: "card_without_sources", card: situation.id });
    cards.push({
      id: situation.id,
      topic: situation.topic,
      ...(situation.feature ? { feature: situation.feature } : {}),
      title: card.title,
      leadSays: card.leadSays,
      say: texts.say,
      points: card.points.map((_, index) => texts[`points[${index}]`]),
      ask: texts.ask,
      sources,
    });
    links.push(...cardLinks);
    evidence.push(...cardEvidence);
  }

  // Every requested topic is either a card or an explained gap.
  const covered = new Set([...cards.map(({ topic }) => topic), ...value.gaps.map(({ topic }) => topic)]);
  const blocking = value.gaps.some(({ code }) => code === "missing_data" || code === "conflict");
  const complete = prepared.request.scope.topics.every((topic) => covered.has(topic)) && !blocking;
  return { cards, links, evidence, complete, situations: cards.map(({ id, topic }) => ({ id, topic, key: [...situations.values()].find((entry) => entry.id === id).key })) };
}
