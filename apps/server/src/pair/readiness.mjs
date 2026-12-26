// State of a pair from the final overlay: the current release, the verified
// changes and the explained gaps. The number of cards never decides the state.
//   not_ready — no verified card at all, with a concrete reason;
//   partial   — at least one card, but a topic is not reviewed or an important answer is not proven;
//   ready     — at least one card, all requested topics reviewed, nothing blocks a useful answer.

export const TOPICS = ["summary", "price", "feature", "integrations", "security", "implementation", "support", "reputation"];
// Codes that explain a topic without leaving the manager short of an answer: a proven
// absence of a difference, a topic that does not apply, no shared job, a deal detail.
// Every other code — missing_data, conflict or anything unknown — blocks "ready".
export const EXPLAINED_GAPS = new Set(["no_difference", "not_applicable", "no_shared_job", "deal_detail"]);
const blocks = ({ code }) => !EXPLAINED_GAPS.has(code);

// current: cards of the release [{ id, topic }]; changes: { cards: verified new or replaced
// cards, removed: IDs whose reason was confirmed gone }; gaps: [{ topic, code, explanation }].
// A card the model simply left out is kept: only a confirmed removal drops it.
export function pairState({ current = [], changes = { cards: [], removed: [] }, gaps = [], topics = TOPICS }) {
  const cards = new Map(current.map((card) => [card.id, card]));
  for (const id of changes.removed ?? []) cards.delete(id);
  for (const card of changes.cards ?? []) cards.set(card.id, card);
  const final = [...cards.values()];

  if (final.length === 0) {
    const reason = gaps.find(({ code }) => code === "no_shared_job")?.explanation ?? gaps[0]?.explanation ?? "No verified comparison yet.";
    return { state: "not_ready", reason, cards: final, missingTopics: topics, blocking: gaps.filter(blocks) };
  }
  const withCard = new Set(final.map(({ topic }) => topic));
  const explained = new Set(gaps.filter((gap) => !blocks(gap)).map(({ topic }) => topic));
  // An open blocking gap is an obstacle even when another situation of its topic has a card;
  // the caller resolves the gap once a verified card answers it.
  const blocking = gaps.filter(blocks);
  const missingTopics = topics.filter((topic) => !withCard.has(topic) && !explained.has(topic));
  const state = missingTopics.length === 0 && blocking.length === 0 ? "ready" : "partial";
  return { state, cards: final, missingTopics, blocking };
}
