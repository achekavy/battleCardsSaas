import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadScripts, ROOT } from '../helpers/load-scripts.mjs';

const BC = loadScripts([
  'extension/shared/contracts.js',
  'extension/background/cardset.js',
  'extension/background/recognizer.js',
]);
const FILE = resolve(ROOT, 'extension/data/cardset.json');
const real = () => JSON.parse(readFileSync(FILE, 'utf8'));

test('the real card set is valid and has 12 cards', () => {
  const set = real();
  assert.deepEqual(BC.cardset.validate(set), []);
  assert.equal(set.cards.length, 12);
  assert.equal(set.companyId, 'own');
  assert.deepEqual(set.competitors.map((c) => c.id), ['mindbox', 'smartico', 'optimove']);
  for (const c of set.cards) assert.equal(c.id, `${c.competitorId}.${c.topic}`);
});

test('each competitor has four cards in order: summary, price, integrations, feature', () => {
  const set = real();
  for (const c of set.competitors) {
    const topics = set.cards.filter((card) => card.competitorId === c.id).map((card) => card.topic);
    assert.deepEqual(topics, ['summary', 'price', 'integrations', 'feature'], c.id);
  }
});

// Normalized like the recognizer compares them: "AI" and "ai", "mini-game" and "mini game" are one word.
// One set for all dictionaries: a word in two of them would give cards on two topics at once.
test('dictionaries are filled in and have no repeats, after normalize, across all of them', () => {
  const set = real();
  const lists = {
    'topicKeywords.price': set.topicKeywords.price,
    'topicKeywords.integrations': set.topicKeywords.integrations,
  };
  for (const c of set.competitors) lists[`${c.id}.featureKeywords`] = c.featureKeywords;
  const seen = new Map();
  for (const [name, words] of Object.entries(lists)) {
    assert.ok(words.length > 0, `${name} is empty`);
    for (const w of words) {
      const norm = BC.recognizer.normalize(w);
      assert.ok(!seen.has(norm), `${name}: "${w}" repeats "${seen.get(norm)}"`);
      seen.set(norm, `${name}: ${w}`);
    }
  }
});

// Exactly the lists and texts of the design, section «Словари и карточки «Кратко»». Words are added
// only in task 3 and only by its rules: change the design first, then this test.
test('dictionaries and summary cards are exactly as in the design', () => {
  const set = real();
  assert.deepEqual(set.topicKeywords, {
    price: ['price', 'prices', 'priced', 'pricing', 'pricey', 'pricier', 'cost', 'costs', 'costly', 'cheap', 'cheaper', 'cheapest', 'expensive', 'budget', 'budgets', 'pay', 'pays', 'paying', 'paid', 'discount', 'discounts', 'quote', 'quotes', 'quoted', 'charge for', 'charges', 'charged', 'fee', 'fees'],
    integrations: ['integrate', 'integrates', 'integrated', 'integrating', 'integration', 'integrations', 'api', 'apis', 'connect', 'connects', 'connected', 'connecting', 'connector', 'connectors', 'sync', 'syncs', 'synced', 'syncing', 'webhook', 'webhooks', 'plug', 'plugs', 'plugged'],
  });
  const byId = Object.fromEntries(set.competitors.map((c) => [c.id, c]));
  assert.deepEqual(byId.mindbox.featureKeywords, ['loyalty', 'points', 'tier', 'tiers', 'reward', 'rewards', 'cashback', 'bonus', 'bonuses']);
  assert.deepEqual(byId.smartico.featureKeywords, ['gamification', 'gamified', 'missions', 'tournament', 'tournaments', 'leaderboard', 'leaderboards', 'badge', 'badges', 'mini game', 'mini games', 'minigames']);
  assert.deepEqual(byId.optimove.featureKeywords, ['AI', 'machine learning', 'predictive', 'optimize automatically', 'optimizes automatically']);

  const summary = (id) => set.cards.find((c) => c.id === `${id}.summary`);
  assert.deepEqual(summary('mindbox'), {
    id: 'mindbox.summary', competitorId: 'mindbox', topic: 'summary',
    title: '"We\'re also looking at Mindbox"',
    body: 'Placeholder text. Mindbox is built for retail and e-commerce: ask how they plan to cover customer-specific scenarios. Name the two strengths of our product that matter most for their goals. Offer a side-by-side comparison after the call.',
  });
  assert.deepEqual(summary('smartico'), {
    id: 'smartico.summary', competitorId: 'smartico', topic: 'summary',
    title: '"We\'re also looking at Smartico"',
    body: 'Placeholder text. Smartico is strongest in gamification: ask whether gamification is their main goal or one of several. Show what we cover beyond it: segmentation, campaigns, analytics. Offer a side-by-side comparison after the call.',
  });
  assert.deepEqual(summary('optimove'), {
    id: 'optimove.summary', competitorId: 'optimove', topic: 'summary',
    title: '"We\'re also looking at Optimove"',
    body: 'Placeholder text. Optimove is a large platform with a long onboarding: ask how fast they need the first campaigns live. Name our typical launch time and who does the setup. Offer a side-by-side comparison after the call.',
  });
});

test('aliases and blocked words come from the epic table', () => {
  const byId = Object.fromEntries(real().competitors.map((c) => [c.id, c]));
  assert.deepEqual(byId.mindbox.aliases, ['mindbox', 'mintbox', 'mind box', 'mine box', 'mint box', 'mean box']);
  assert.deepEqual(byId.mindbox.blocked, []);
  assert.deepEqual(byId.smartico.blocked, ['smart', 'smarty']);
  assert.deepEqual(byId.optimove.blocked, ['optimal', 'optimum', 'optima']);
  assert.ok(byId.smartico.aliases.includes('smartiko'));
});

test('Mindbox · Feature is the loyalty program card', () => {
  const card = real().cards.find((c) => c.id === 'mindbox.feature');
  assert.equal(card.title, 'Mindbox has a loyalty program');
  assert.match(card.body, /loyalty mechanics/);
});

// Each load test gets a fresh copy of the module: load() caches inside it.
const freshCardset = () => {
  delete globalThis.BC;
  return loadScripts(['extension/shared/contracts.js', 'extension/background/cardset.js']).cardset;
};
const fetchReturning = (json) => async () => ({ ok: true, json });

test('load() reads data/cardset.json once, even for parallel calls, and freezes it', async () => {
  const cardset = freshCardset();
  let calls = 0;
  globalThis.chrome = { runtime: { getURL: (p) => `chrome-extension://x/${p}` } };
  globalThis.fetch = async (url) => {
    calls++;
    assert.equal(url, 'chrome-extension://x/data/cardset.json');
    return { ok: true, json: async () => real() };
  };
  const [a, b] = await Promise.all([cardset.load(), cardset.load()]);
  assert.equal(a.cards.length, 12);
  assert.equal(a, b);
  assert.equal(await cardset.load(), a);
  assert.equal(calls, 1);
  assert.ok(Object.isFrozen(a) && Object.isFrozen(a.cards) && Object.isFrozen(a.cards[0]));
  assert.throws(() => a.cards.push({}), TypeError);
});

const broken = (mutate) => {
  const set = real();
  mutate(set);
  return BC.cardset.validate(set);
};

test('broken copies give errors', () => {
  assert.match(broken((s) => (s.cards[2].id = s.cards[1].id)).join('\n'), /not unique/);
  assert.match(broken((s) => (s.cards[1].competitorId = 'acme')).join('\n'), /competitorId "acme"/);
  assert.match(broken((s) => (s.cards[1].topic = 'pricing')).join('\n'), /topic must be one of/);
  assert.match(broken((s) => (s.cards[1].id = 'mindbox.feature')).join('\n'), /must be "mindbox.price"/);
  assert.match(broken((s) => (s.cards[1].id = 'x')).join('\n'), /must be "mindbox.price"/);
  assert.match(broken((s) => (s.cards[1].body = 'a\nb\nc\nd\ne\nf')).join('\n'), /at most 5 lines/);
  assert.match(broken((s) => (s.cards[1].body = 'x'.repeat(401))).join('\n'), /body must be 1-400/);
  assert.match(broken((s) => (s.cards[1].body = '')).join('\n'), /body must be 1-400/);
  assert.match(broken((s) => (s.cards[1].title = 'x'.repeat(121))).join('\n'), /title must be 1-120/);
  assert.match(broken((s) => (s.cards[1].title = '   ')).join('\n'), /title must be/);
  assert.match(broken((s) => (s.cards[1].body = ' \n ')).join('\n'), /body must be/);
  assert.match(broken((s) => delete s.companyId).join('\n'), /companyId/);
  assert.match(broken((s) => (s.competitors[0].aliases = 'mindbox')).join('\n'), /aliases/);
  assert.match(broken((s) => delete s.topicKeywords.price).join('\n'), /topicKeywords.price/);
  assert.match(broken((s) => (s.competitors[1].id = 'mindbox')).join('\n'), /not unique/);
  assert.match(broken((s) => (s.competitors[0].aliases = [''])).join('\n'), /aliases\[0\]/);
  assert.match(broken((s) => (s.competitors[0].aliases = [' mindbox'])).join('\n'), /aliases\[0\]/);
  assert.match(broken((s) => (s.competitors[0].aliases = ['Mindbox'])).join('\n'), /aliases\[0\].*lowercase/);
  assert.match(broken((s) => (s.competitors[1].blocked = ['Smart'])).join('\n'), /blocked\[0\]/);
  assert.match(broken((s) => (s.competitors[0].featureKeywords = [''])).join('\n'), /featureKeywords\[0\]/);
  assert.match(broken((s) => (s.topicKeywords.price = [' price'])).join('\n'), /topicKeywords.price\[0\]/);
  assert.match(broken((s) => s.competitors[1].aliases.push('mind box')).join('\n'), /"mind box" is repeated/);
  assert.match(broken((s) => s.competitors[0].aliases.push('smart')).join('\n'), /"smart" of mindbox is also a blocked word/);
  assert.ok(BC.cardset.validate(null).length > 0);
  assert.ok(BC.cardset.validate([]).length > 0);
});

test('allowed edge cases: a trailing newline does not add a line; uppercase feature words', () => {
  assert.deepEqual(broken((s) => (s.cards[1].body = 'l1\nl2\nl3\nl4\nl5\n')), []);
  assert.deepEqual(broken((s) => (s.competitors[2].featureKeywords = ['AI', 'predictive'])), []);
});

test('a broken competitors list does not add an error for every card', () => {
  assert.deepEqual(broken((s) => (s.competitors = {})), ['competitors must be an array']);
});

test('load() throws with the list of problems and does not cache a bad set', async () => {
  const cardset = freshCardset();
  const bad = real();
  bad.cards[1].topic = 'pricing';
  globalThis.fetch = fetchReturning(async () => bad);
  await assert.rejects(() => cardset.load(), /cardset.json is invalid[\s\S]*topic must be one of/);
  globalThis.fetch = fetchReturning(async () => real());
  assert.equal((await cardset.load()).cards.length, 12);
});

test('load() names the file when the JSON is broken or the fetch fails', async () => {
  let cardset = freshCardset();
  globalThis.fetch = fetchReturning(async () => JSON.parse('{"a": 1,}'));
  await assert.rejects(() => cardset.load(), /^Error: cardset.json: invalid JSON: /);
  cardset = freshCardset();
  globalThis.fetch = async () => ({ ok: false, status: 404 });
  await assert.rejects(() => cardset.load(), /cardset.json: HTTP 404/);
});
