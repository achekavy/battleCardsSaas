import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadScripts, ROOT } from '../helpers/load-scripts.mjs';

const BC = loadScripts(['extension/shared/contracts.js', 'extension/background/cardset.js']);
const FILE = resolve(ROOT, 'extension/data/cardset.json');
const real = () => JSON.parse(readFileSync(FILE, 'utf8'));

test('the real card set is valid and has 9 cards', () => {
  const set = real();
  assert.deepEqual(BC.cardset.validate(set), []);
  assert.equal(set.cards.length, 9);
  assert.equal(set.companyId, 'own');
  assert.deepEqual(set.competitors.map((c) => c.id), ['mindbox', 'smartico', 'optimove']);
  for (const c of set.cards) assert.equal(c.id, `${c.competitorId}.${c.topic}`);
});

test('aliases and blocked words come from the epic table', () => {
  const byId = Object.fromEntries(real().competitors.map((c) => [c.id, c]));
  assert.deepEqual(byId.mindbox.aliases, ['mindbox', 'mind box', 'mine box', 'mint box', 'mean box']);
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

test('load() reads data/cardset.json through fetch and caches it', async () => {
  let calls = 0;
  globalThis.chrome = { runtime: { getURL: (p) => `chrome-extension://x/${p}` } };
  globalThis.fetch = async (url) => {
    calls++;
    assert.equal(url, 'chrome-extension://x/data/cardset.json');
    return { ok: true, json: async () => real() };
  };
  const set = await BC.cardset.load();
  assert.equal(set.cards.length, 9);
  await BC.cardset.load();
  assert.equal(calls, 1);
});

const broken = (mutate) => {
  const set = real();
  mutate(set);
  return BC.cardset.validate(set);
};

test('broken copies give errors', () => {
  assert.match(broken((s) => (s.cards[1].id = s.cards[0].id)).join('\n'), /not unique/);
  assert.match(broken((s) => (s.cards[0].competitorId = 'acme')).join('\n'), /competitorId "acme"/);
  assert.match(broken((s) => (s.cards[0].topic = 'pricing')).join('\n'), /topic must be one of/);
  assert.match(broken((s) => (s.cards[0].id = 'mindbox.feature')).join('\n'), /must be "mindbox.price"/);
  assert.match(broken((s) => (s.cards[0].id = 'x')).join('\n'), /must be "mindbox.price"/);
  assert.match(broken((s) => (s.cards[0].body = 'a\nb\nc\nd\ne\nf')).join('\n'), /at most 5 lines/);
  assert.match(broken((s) => (s.cards[0].body = 'x'.repeat(401))).join('\n'), /body must be 1-400/);
  assert.match(broken((s) => (s.cards[0].body = '')).join('\n'), /body must be 1-400/);
  assert.match(broken((s) => (s.cards[0].title = 'x'.repeat(121))).join('\n'), /title must be 1-120/);
  assert.match(broken((s) => delete s.companyId).join('\n'), /companyId/);
  assert.match(broken((s) => (s.competitors[0].aliases = 'mindbox')).join('\n'), /aliases/);
  assert.match(broken((s) => delete s.topicKeywords.price).join('\n'), /topicKeywords.price/);
  assert.match(broken((s) => (s.competitors[1].id = 'mindbox')).join('\n'), /not unique/);
  assert.ok(BC.cardset.validate(null).length > 0);
  assert.ok(BC.cardset.validate([]).length > 0);
});

test('load() throws with the list of problems and does not cache a bad set', async () => {
  // an earlier test cached a good set in the shared module: load a fresh copy
  delete globalThis.BC;
  const BC2 = loadScripts(['extension/shared/contracts.js', 'extension/background/cardset.js']);
  const bad = real();
  bad.cards[0].topic = 'pricing';
  globalThis.fetch = async () => ({ ok: true, json: async () => bad });
  await assert.rejects(() => BC2.cardset.load(), /cardset.json is invalid[\s\S]*topic must be one of/);
  globalThis.fetch = async () => ({ ok: true, json: async () => real() });
  assert.equal((await BC2.cardset.load()).cards.length, 9);
});
