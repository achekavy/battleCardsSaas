// Test cards with delay: PRD 1, "Тестовый вызов подсказок".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServiceWorker, meetSender, extPageSender, settle } from '../helpers/fake-chrome.mjs';

const sentCards = (fake) =>
  fake.callsTo('tabs.sendMessage').filter(([, m]) => m.type === 'ShowCard').map(([tabId, m, o]) => [tabId, m.payload, o]);

async function onInTab7() {
  const { BC, fake } = startServiceWorker();
  await fake.dispatch({ to: 'sw', type: 'session/start', payload: { pageId: 'p1' } }, meetSender(7));
  return { BC, fake };
}

async function tick(t, ms) {
  t.mock.timers.tick(ms);
  for (let i = 0; i < 5; i++) await settle();
}

test('a card in 5 s arrives after 5000 ms, not earlier', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { BC, fake } = await onInTab7();
  await BC.testMenu.showCards({ cardIds: ['optimove.price'], delayMs: 5000 });
  await tick(t, 4999);
  assert.deepEqual(sentCards(fake), []);
  await tick(t, 1);
  const sent = sentCards(fake);
  assert.equal(sent.length, 1);
  const [tabId, card, opts] = sent[0];
  assert.equal(tabId, 7);
  assert.deepEqual(opts, { frameId: 0 });
  assert.equal(card.cardId, 'optimove.price');
  assert.equal(card.source, 'test');
  assert.equal(card.reason, undefined);
  assert.deepEqual(BC.contracts.check.ShowCard(card), []);
});

test('two cards arrive in order', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { BC, fake } = await onInTab7();
  await BC.testMenu.showCards({ cardIds: ['smartico.integrations', 'mindbox.feature'], delayMs: 0 });
  await tick(t, 0);
  assert.deepEqual(sentCards(fake).map(([, c]) => c.cardId), ['smartico.integrations', 'mindbox.feature']);
});

test('unknown id or wrong delay is an error and nothing is sent', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { BC, fake } = await onInTab7();
  await assert.rejects(() => BC.testMenu.showCards({ cardIds: ['mindbox.price', 'zoom.price'], delayMs: 0 }), /unknown card id: "zoom.price"/);
  await assert.rejects(() => BC.testMenu.showCards({ cardIds: [], delayMs: 0 }), /non-empty array/);
  await assert.rejects(() => BC.testMenu.showCards({ cardIds: ['mindbox.price'], delayMs: 10001 }), /delayMs/);
  await assert.rejects(() => BC.testMenu.showCards({ cardIds: ['mindbox.price'], delayMs: -1 }), /delayMs/);
  await assert.rejects(() => BC.testMenu.showCards({ cardIds: ['mindbox.price'] }), /delayMs/);
  await tick(t, 10000);
  assert.deepEqual(sentCards(fake), []);
});

test('test/show-cards through the router: ok, then the card; error for an unknown id', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { fake } = await onInTab7();
  const msg = (cardIds, delayMs) => ({ to: 'sw', type: 'test/show-cards', payload: { cardIds, delayMs } });
  assert.deepEqual(await fake.dispatch(msg(['mindbox.integrations'], 5000), extPageSender('popup')), { ok: true });
  assert.deepEqual(sentCards(fake), []);
  await tick(t, 5000);
  assert.deepEqual(sentCards(fake).map(([, c]) => c.cardId), ['mindbox.integrations']);
  const bad = await fake.dispatch(msg(['nope'], 0), extPageSender('popup'));
  assert.equal(bad.ok, false);
  assert.match(bad.error, /unknown card id/);
});

test('cards are dropped if the assistant was turned off during the delay', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { BC, fake } = await onInTab7();
  await BC.testMenu.showCards({ cardIds: ['optimove.feature'], delayMs: 5000 });
  await BC.session.stop('user');
  await tick(t, 5000);
  assert.deepEqual(sentCards(fake), []);
});
