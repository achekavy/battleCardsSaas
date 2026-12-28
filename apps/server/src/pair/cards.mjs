import { checkDerivedParts, linkField } from "../materials/links.mjs";
import { rowFits } from "./document.mjs";

// Cards of one pair from the same build answer as the document. A card rests
// only on the rows it names, those rows must sit in the section of its topic
// (see rowFits), and the card may use only the supports those rows actually
// used in the document written in this operation ("already chosen bases").

// The title is the lead's line in straight quotes; which quotes the model typed is not a claim.
const quoted = (title) => `"${title.trim().replace(/^["“”„«]+|["“”»]+$/gu, "").trim()}"`;

export function assembleCards(value, plan, prepared, sourcesOf, written) {
  const situations = new Map(prepared.situations.map((situation) => [situation.key, situation]));
  const usedByRow = new Map();
  for (const row of written) {
    const used = usedByRow.get(row.key) ?? new Set();
    for (const part of row.parts) for (const key of part.supportKeys) used.add(key);
    usedByRow.set(row.key, used);
  }

  const cards = [];
  const links = [];
  const evidence = [];
  for (const card of value.cards) {
    const situation = situations.get(card.situationKey);
    if (!situation) throw Object.assign(new Error("unknown_situation"), { code: "unknown_situation", key: card.situationKey });
    const allowed = new Set();
    for (const rowKey of card.rowKeys) {
      const offered = plan.offered.get(rowKey);
      if (!rowFits(situation.topic, offered)) throw Object.assign(new Error("wrong_section"), { code: "wrong_section", card: situation.id, rowKey });
      for (const key of usedByRow.get(rowKey) ?? []) allowed.add(key);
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
      title: quoted(card.title),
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
  const rowKeys = new Set(value.cards.filter(({ situationKey }) => situations.has(situationKey)).flatMap(({ rowKeys: keys }) => keys));
  return { cards, links, evidence, complete, rowKeys, situations: cards.map(({ id, topic }, index) => ({ id, topic, key: value.cards[index].situationKey, rowKeys: value.cards[index].rowKeys })) };
}
