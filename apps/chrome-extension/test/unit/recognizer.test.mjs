import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadScripts } from '../helpers/load-scripts.mjs';

// Rules of docs/design/03-trigger.md. The card set here is a small one of its own, not data/cardset.json.
const BC = loadScripts(['extension/shared/contracts.js', 'extension/background/recognizer.js']);
const { normalize } = BC.recognizer;

const cardsFor = (competitorId, topics) =>
  topics.map((topic) => ({ id: `${competitorId}.${topic}`, competitorId, topic, title: 'Title', body: 'Body' }));

const CARDSET = {
  companyId: 'test',
  competitors: [
    {
      id: 'optimove',
      name: 'Optimove',
      aliases: ['optimove', 'opti move', 'optimo'],
      blocked: ['optimal'],
      featureKeywords: ['AI', 'machine learning', 'optimize automatically'],
    },
    {
      id: 'smartico',
      name: 'Smartico',
      aliases: ['smartico', 'smart ico', 'smartiko'],
      blocked: ['smart'],
      featureKeywords: ['gamification', 'mini games'],
    },
    {
      id: 'mindbox',
      name: 'Mindbox',
      aliases: ['mindbox', 'mind box'],
      blocked: [],
      featureKeywords: ['loyalty'],
    },
  ],
  topicKeywords: {
    price: ['price', 'cheaper', 'cost', 'cheap'],
    integrations: ['integrate', 'integration', 'api'],
  },
  // mindbox.feature is missing on purpose: a card outside the set must be skipped with 'no_card'.
  cards: [
    ...cardsFor('optimove', ['summary', 'price', 'integrations', 'feature']),
    ...cardsFor('smartico', ['summary', 'price', 'integrations', 'feature']),
    ...cardsFor('mindbox', ['summary', 'price', 'integrations']),
  ],
};

const T = 1000000;
const engine = () => BC.recognizer.create(CARDSET);
const lead = (eng, text, at) => eng.phrase({ track: 'lead', text, at });
// The cards that are sent (no skip), by id.
const shown = (decision) => (decision ? decision.cards.filter((c) => !c.skip).map((c) => c.cardId) : null);
const skipped = (decision) => decision.cards.filter((c) => c.skip).map((c) => `${c.cardId}:${c.skip}`);

test('normalize: lowercase, possessive removed, punctuation becomes spaces', () => {
  assert.equal(normalize("Optimove's pricing!"), ' optimove pricing ');
  assert.equal(normalize('mini-games'), ' mini games ');
  assert.equal(normalize('Optimove’s pricing'), ' optimove pricing ');
  assert.equal(normalize('It‘s cheaper'), ' it cheaper ');
  assert.equal(normalize("it's"), ' it ');
  assert.equal(normalize('AI 2024'), ' ai 2024 ');
});

test('normalize: no words gives an empty string', () => {
  assert.equal(normalize(''), '');
  assert.equal(normalize('  ?! ... '), '');
});

test('a two-word alias is found; smart, optimal and mindful are not (aim: next test)', () => {
  const eng = engine();
  const mind = lead(eng, 'We use Mind box today', T);
  assert.deepEqual(mind.competitors, [{ id: 'mindbox', from: 'phrase', word: 'mind box' }]);

  for (const text of ['Smart choice for you', 'Optimal results', 'We are mindful of it']) {
    const d = lead(engine(), text, T);
    assert.equal(d.none, 'no_competitor', text);
    assert.deepEqual(d.competitors, [], text);
  }
});

test('a feature word that is only a prefix does not match: "aim" is not "AI"', () => {
  const eng = engine();
  lead(eng, 'We use Optimove today', T);
  const d = lead(eng, 'We aim high', T + 1000);
  assert.equal(d.none, 'no_topic');
  assert.deepEqual(d.topics, []);
});

test('manager phrase is ignored: no decision, and the competitor it names is not remembered', () => {
  const eng = engine();
  assert.equal(eng.phrase({ track: 'rep', text: 'We use Optimove', at: T }), null);
  const d = lead(eng, 'It is cheaper', T + 1000);
  assert.equal(d.none, 'no_competitor');
  assert.deepEqual(d.cards, []);
});

test('empty phrase gives no decision', () => {
  assert.equal(lead(engine(), '...', T), null);
});

test('a named competitor without a topic gets its summary card', () => {
  const d = lead(engine(), 'We use Optimove today.', T);
  assert.deepEqual(shown(d), ['optimove.summary']);
});

test('one competitor with price, integrations and feature: cards in that order, whatever the phrase order', () => {
  const d = lead(engine(), 'AI, an API, and the price is fair, Optimove', T);
  assert.deepEqual(shown(d), ['optimove.price', 'optimove.integrations', 'optimove.feature']);
});

test('two competitors named: cards follow their order in the phrase', () => {
  assert.deepEqual(shown(lead(engine(), 'Optimove and Mind box cost more', T)), ['optimove.price', 'mindbox.price']);
  assert.deepEqual(shown(lead(engine(), 'Mind box and Optimove cost more', T)), ['mindbox.price', 'optimove.price']);
});

test('a feature of another competitor is not this competitor\'s feature: summary, and the topic is still listed', () => {
  const d = lead(engine(), 'Optimove also has gamification', T);
  assert.deepEqual(shown(d), ['optimove.summary']);
  assert.deepEqual(d.topics, [{ topic: 'feature', competitorId: 'smartico', word: 'gamification' }]);
});

test('rule A: a topic in a phrase that names a competitor belongs only to that competitor', () => {
  const eng = engine();
  lead(eng, 'We use Smartico', T - 10000);
  const d = lead(eng, 'Optimove is cheaper', T);
  assert.deepEqual(shown(d), ['optimove.price']);
  assert.deepEqual(d.competitors, [{ id: 'optimove', from: 'phrase', word: 'optimove' }]);
});

test('a topic without a competitor in the phrase uses the competitor named 30 seconds ago', () => {
  const eng = engine();
  lead(eng, 'We use Mind box', T);
  const d = lead(eng, 'It is cheaper', T + 30000);
  assert.deepEqual(shown(d), ['mindbox.price']);
  assert.deepEqual(d.competitors, [{ id: 'mindbox', from: 'context', agoMs: 30000 }]);
  assert.equal(d.none, undefined);
});

test('30 001 ms after the mention the competitor is out of the window: no card, no_competitor', () => {
  const eng = engine();
  lead(eng, 'We use Mind box', T);
  const d = lead(eng, 'It is cheaper', T + 30001);
  assert.equal(d.none, 'no_competitor');
  assert.deepEqual(d.cards, []);
  assert.deepEqual(d.competitors, []);
});

test('the window counts from the naming, not from the last card: no refresh', () => {
  const eng = engine();
  lead(eng, 'We use Mind box', T);
  assert.deepEqual(shown(lead(eng, 'It is cheaper', T + 20000)), ['mindbox.price']);
  assert.equal(lead(eng, 'It is cheaper', T + 31000).none, 'no_competitor');
});

test('a competitor in the window but no topic: no_topic, and no summary card', () => {
  const eng = engine();
  lead(eng, 'We use Optimove', T);
  const d = lead(eng, 'Let us talk on Monday', T + 5000);
  assert.equal(d.none, 'no_topic');
  assert.deepEqual(d.cards, []);
  assert.deepEqual(d.competitors, [{ id: 'optimove', from: 'context', agoMs: 5000 }]);
});

test('two competitors in the window: the older one first', () => {
  const eng = engine();
  lead(eng, 'We use Mind box', T);
  lead(eng, 'Smartico is also here', T + 5000);
  assert.deepEqual(shown(lead(eng, 'It is cheaper', T + 8000)), ['mindbox.price', 'smartico.price']);
});

test('two competitors named in one phrase, then in the window: phrase order, whatever was named before', () => {
  const eng = engine();
  lead(eng, 'We looked at Mind box', T - 60000);
  lead(eng, 'We also talked to Smartico and Mind box', T - 10000);
  assert.deepEqual(shown(lead(eng, 'Is it cheaper?', T)), ['smartico.price', 'mindbox.price']);
});

test('a collapsed card does not come back for 2 minutes; 119 999 ms is still blocked, 120 000 ms is not', () => {
  const eng = engine();
  eng.cardEvent({ cardId: 'optimove.price', action: 'collapsed', at: T });
  const blocked = lead(eng, 'Optimove is cheaper', T + 119999);
  assert.deepEqual(skipped(blocked), ['optimove.price:collapsed']);
  assert.deepEqual(shown(blocked), []);
  assert.deepEqual(shown(lead(eng, 'Optimove is cheaper', T + 120000)), ['optimove.price']);
});

test('a collapsed card does not block another topic of the same competitor', () => {
  const eng = engine();
  eng.cardEvent({ cardId: 'optimove.price', action: 'collapsed', at: T });
  assert.deepEqual(shown(lead(eng, 'Optimove has an API', T + 1000)), ['optimove.integrations']);
});

test('expanded lifts the block at once', () => {
  const eng = engine();
  eng.cardEvent({ cardId: 'optimove.price', action: 'collapsed', at: T });
  eng.cardEvent({ cardId: 'optimove.price', action: 'expanded', at: T + 1000 });
  assert.deepEqual(shown(lead(eng, 'Optimove is cheaper', T + 2000)), ['optimove.price']);
});

test('a card that is not in the card set is skipped with no_card', () => {
  const d = lead(engine(), 'Mind box has loyalty', T);
  assert.deepEqual(skipped(d), ['mindbox.feature:no_card']);
  assert.deepEqual(shown(d), []);
  assert.equal(d.none, undefined);
});

test('reset forgets the mentions and the collapses', () => {
  const eng = engine();
  lead(eng, 'We use Optimove', T);
  eng.cardEvent({ cardId: 'optimove.price', action: 'collapsed', at: T });
  eng.reset();
  assert.equal(lead(eng, 'It is cheaper', T + 1000).none, 'no_competitor');
  assert.deepEqual(shown(lead(eng, 'Optimove is cheaper', T + 1000)), ['optimove.price']);
});

test('word is as written in the card set; the decision has the agreed shape', () => {
  const d = lead(engine(), 'Opti move is cheaper than you.', T);
  assert.deepEqual(d, {
    phrase: 'Opti move is cheaper than you.',
    at: T,
    competitors: [{ id: 'optimove', from: 'phrase', word: 'opti move' }],
    topics: [{ topic: 'price', word: 'cheaper' }],
    cards: [{ cardId: 'optimove.price', competitorId: 'optimove', topic: 'price' }],
  });
  // A word whose written form differs from its normalized form: 'AI', not 'ai'.
  assert.deepEqual(lead(engine(), 'Optimove has ai', T).topics, [{ topic: 'feature', competitorId: 'optimove', word: 'AI' }]);
});

test('word is the dictionary word that comes first in the phrase, not first in the dictionary', () => {
  // Dictionary order: price, cheaper, cost. Phrase order: cost, price.
  assert.deepEqual(lead(engine(), 'Optimove cost and price', T).topics, [{ topic: 'price', word: 'cost' }]);
});
