// Trigger wiring: "trigger.js" in docs/design/03-trigger.md, through the fake chrome of the service worker.
// Messages come from the hidden page (offscreenSender), the window's answers from the Meet tab (meetSender).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServiceWorker, meetSender, offscreenSender, settle } from '../helpers/fake-chrome.mjs';

const sw = (type, payload = {}) => ({ to: 'sw', type, payload });
const T = 1000000; // "at" of the events in these tests; endMs of the segments is Date.now() (lagMs is measured from it)

// Loads the card set first: then every step is promise-only and settle() is enough. Without it, the
// first step reads the file and the tests would have to wait for real I/O.
async function startCall({ testMode = false } = {}) {
  const env = startServiceWorker();
  if (testMode) await env.fake.chrome.storage.local.set({ testMode: true });
  await env.BC.cardset.load();
  await env.fake.dispatch(sw('session/start', { pageId: 'p1' }), meetSender(7));
  return env;
}

const segment = (track, text, isFinal, endMs = Date.now()) => ({
  track,
  text,
  isFinal,
  startMs: endMs - 1000,
  endMs,
  receivedAt: endMs,
  engine: 'assemblyai',
});
const finalSeg = (fake, track, text) => fake.dispatch(sw('TranscriptSegment', segment(track, text, true)), offscreenSender);
const draftSeg = (fake, track, text) => fake.dispatch(sw('TranscriptSegment', segment(track, text, false)), offscreenSender);
const utteranceEnd = (fake, track, at) => fake.dispatch(sw('UtteranceEnd', { track, at }), offscreenSender);
const collapse = (fake, cardId, at) => fake.dispatch(sw('CardUserEvent', { cardId, action: 'collapsed', at }), meetSender(7));

// The ShowCard commands the service worker sent to the session tab, in order.
const shown = (fake) =>
  fake.callsTo('tabs.sendMessage')
    .filter(([, m]) => m.type === 'ShowCard')
    .map(([tabId, m]) => ({ tabId, cardId: m.payload.cardId, source: m.payload.source, reason: m.payload.reason }));

const decisions = async (BC) => (await BC.diagLog.read()).filter((e) => e.type === 'trigger/decision');

// Waits for a condition that depends on real file reads (the card set after a failed load).
async function until(check) {
  for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(check(), 'timed out');
}

test('a finished phrase of the lead sends one trigger card to the session tab, with its reason', async () => {
  const { fake } = await startCall();
  await draftSeg(fake, 'lead', 'Optimove is cheap');
  await finalSeg(fake, 'lead', 'Optimove is cheaper than you.');
  await utteranceEnd(fake, 'lead', T);
  await settle();
  assert.deepEqual(shown(fake), [
    {
      tabId: 7,
      cardId: 'optimove.price',
      source: 'trigger',
      reason: { phrase: 'Optimove is cheaper than you.', competitorId: 'optimove', topic: 'price' },
    },
  ]);
});

test('a draft alone shows nothing; final segments before one UtteranceEnd are one phrase', async () => {
  const { fake } = await startCall();
  await draftSeg(fake, 'lead', 'Optimove is cheaper');
  await utteranceEnd(fake, 'lead', T);
  await settle();
  assert.deepEqual(shown(fake), []);

  await finalSeg(fake, 'lead', 'Optimove is');
  await settle();
  assert.deepEqual(shown(fake), []); // no UtteranceEnd yet: nothing decided
  await finalSeg(fake, 'lead', 'cheaper than you.');
  await utteranceEnd(fake, 'lead', T + 1000);
  await settle();
  assert.equal(shown(fake).length, 1);
  assert.equal(shown(fake)[0].reason.phrase, 'Optimove is cheaper than you.');
});

test('the manager’s phrases send nothing, log nothing and do not count as context', async () => {
  const { BC, fake } = await startCall({ testMode: true });
  await finalSeg(fake, 'rep', 'We use Optimove.');
  await utteranceEnd(fake, 'rep', T);
  await settle();
  assert.deepEqual(shown(fake), []);
  assert.deepEqual(await decisions(BC), []);

  // The lead's topic 5 s later: Optimove was named by the manager only, so there is no competitor to attach it to.
  await finalSeg(fake, 'lead', 'Our price is higher.');
  await utteranceEnd(fake, 'lead', T + 5000);
  await settle();
  assert.deepEqual(shown(fake), []);
  const [only] = await decisions(BC);
  assert.equal(only.data.none, 'no_competitor');
});

test('a card the manager collapsed does not come back for 2 minutes; the next topic of that competitor does', async () => {
  const { BC, fake } = await startCall({ testMode: true });
  await finalSeg(fake, 'lead', 'Optimove is cheaper than you.');
  await utteranceEnd(fake, 'lead', T);
  await settle();
  assert.equal(shown(fake).length, 1);

  await collapse(fake, 'optimove.price', T + 1000);
  await finalSeg(fake, 'lead', 'Optimove is cheaper than you.');
  await utteranceEnd(fake, 'lead', T + 60000);
  await settle();
  assert.equal(shown(fake).length, 1); // still collapsed
  const blocked = (await decisions(BC)).at(-1).data;
  assert.deepEqual(blocked.cards, [{ cardId: 'optimove.price', result: 'collapsed' }]);
  assert.equal(blocked.lagMs, null); // no card was sent

  await finalSeg(fake, 'lead', 'Optimove is cheaper than you.');
  await utteranceEnd(fake, 'lead', T + 130000); // 2 minutes passed since the collapse
  await settle();
  assert.equal(shown(fake).length, 2);
});

test('a new call forgets the collapses and the mentions of the old one', async () => {
  const { fake } = await startCall();
  await finalSeg(fake, 'lead', 'We use Optimove.');
  await utteranceEnd(fake, 'lead', T); // no topic: Optimove's summary card
  await settle();
  assert.deepEqual(shown(fake).map((c) => c.cardId), ['optimove.summary']);
  await collapse(fake, 'optimove.summary', T + 1000);

  await fake.dispatch(sw('session/stop', { reason: 'user' }), meetSender(7));
  await fake.dispatch(sw('session/start', { pageId: 'p2' }), meetSender(7));

  await finalSeg(fake, 'lead', 'Our price is higher.'); // Optimove is no longer remembered
  await utteranceEnd(fake, 'lead', T + 5000);
  await finalSeg(fake, 'lead', 'We use Optimove.'); // the collapse is no longer remembered
  await utteranceEnd(fake, 'lead', T + 6000);
  await settle();
  assert.deepEqual(shown(fake).map((c) => c.cardId), ['optimove.summary', 'optimove.summary']);
});

test('the journal records each decision in test mode only, with the words that made the card', async () => {
  const { BC, fake } = await startCall({ testMode: true });
  await finalSeg(fake, 'lead', 'Optimove is cheaper than you.');
  await utteranceEnd(fake, 'lead', T);
  await settle();
  const [entry] = await decisions(BC);
  const { lagMs, ...data } = entry.data;
  assert.equal(typeof lagMs, 'number');
  assert.ok(lagMs >= 0);
  assert.deepEqual(data, {
    phrase: 'Optimove is cheaper than you.',
    at: T,
    competitors: [{ id: 'optimove', from: 'phrase', word: 'optimove' }],
    topics: [{ topic: 'price', word: 'cheaper' }],
    cards: [{ cardId: 'optimove.price', result: 'shown' }],
  });
  assert.equal(entry.ctx, 'sw');
});

test('outside test mode the journal stays empty, the card still goes out', async () => {
  const { BC, fake } = await startCall();
  await finalSeg(fake, 'lead', 'Optimove is cheaper than you.');
  await utteranceEnd(fake, 'lead', T);
  await settle();
  assert.equal(shown(fake).length, 1);
  assert.deepEqual(await BC.diagLog.read(), []);
});

test('two phrases in a row send their cards in the order of the phrases', async () => {
  const { fake } = await startCall();
  await Promise.all([
    finalSeg(fake, 'lead', 'Optimove is cheaper than you.'),
    utteranceEnd(fake, 'lead', T),
    finalSeg(fake, 'lead', 'Mindbox has loyalty.'),
    utteranceEnd(fake, 'lead', T + 5000),
  ]);
  await settle();
  assert.deepEqual(shown(fake).map((c) => c.cardId), ['optimove.price', 'mindbox.feature']);
});

test('a card set that does not load is logged, the phrase is skipped, the next phrase tries again', async () => {
  const { BC, fake } = startServiceWorker();
  await fake.chrome.storage.local.set({ testMode: true });
  const realFetch = globalThis.fetch;
  let broken = true;
  globalThis.fetch = async (url) => (broken ? { ok: false, status: 500 } : realFetch(url));
  await fake.dispatch(sw('session/start', { pageId: 'p1' }), meetSender(7));

  await finalSeg(fake, 'lead', 'Optimove is cheaper than you.');
  await utteranceEnd(fake, 'lead', T);
  await settle();
  const errors = (await BC.diagLog.read()).filter((e) => e.type === 'trigger/error');
  assert.equal(errors.length, 1);
  assert.match(errors[0].data.error, /HTTP 500/);
  assert.deepEqual(shown(fake), []);

  broken = false;
  await finalSeg(fake, 'lead', 'Smartico is cheaper than you.');
  await utteranceEnd(fake, 'lead', T + 5000);
  await until(() => shown(fake).length === 1);
  assert.equal(shown(fake)[0].cardId, 'smartico.price');
  assert.equal(shown(fake)[0].reason.phrase, 'Smartico is cheaper than you.');
  globalThis.fetch = realFetch;
});
