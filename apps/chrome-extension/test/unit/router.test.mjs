// Message routing: "Конверт" and "Каталог сообщений PRD 1" in docs/design/01-hint-display.md.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServiceWorker, meetSender, extPageSender, offscreenSender, NO_RESPONSE, settle } from '../helpers/fake-chrome.mjs';

const sw = (type, payload = {}) => ({ to: 'sw', type, payload });
const showCards = (fake) => fake.callsTo('tabs.sendMessage').filter(([, m]) => m.type === 'ShowCard');
const showCard = (cardId = 'mindbox.price') => ({ cardId, source: 'test', at: Date.now() });

test('listeners are registered synchronously in start()', () => {
  const { fake } = startServiceWorker();
  assert.equal(fake.chrome.runtime.onMessage.listeners.length, 1);
  assert.equal(fake.chrome.tabs.onRemoved.listeners.length, 1);
  assert.equal(fake.chrome.tabs.onUpdated.listeners.length, 1);
  assert.equal(fake.chrome.runtime.onInstalled.listeners.length, 1);
});

// "Сеанс": navigation to another page in the session tab ends the call. A site without a content
// script sends no page/hello; Chrome hides its address (no host permission), so tab.url is absent.
test('the session tab leaves Meet for another site -> off (call_ended); Meet pages and other tabs do not', async () => {
  const { BC, fake } = startServiceWorker();
  await fake.dispatch(sw('session/start', { pageId: 'p1' }), meetSender(7));
  const fire = (tabId, changeInfo, tab) => fake.chrome.tabs.onUpdated.fire(tabId, changeInfo, { id: tabId, ...tab });
  const meetUrl = 'https://meet.google.com/abc-defg-hij';
  fire(7, { title: 'Meet' }, {}); // no status, no url: not a navigation
  fire(7, { status: 'loading' }, { url: meetUrl }); // a new Meet page: its page/hello decides
  fire(7, { status: 'complete', url: 'https://meet.google.com/xyz-abcd-efg' }, { url: 'https://meet.google.com/xyz-abcd-efg' });
  fire(8, { status: 'complete' }, {}); // another tab
  await settle();
  assert.equal((await BC.session.get()).state, 'on');
  fire(7, { status: 'loading' }, {}); // Chrome hid the address: not Meet
  await settle();
  assert.deepEqual(BC.session.publicState(), { state: 'off', stopReason: 'call_ended' });
});

test('welcome page opens on install only, not on update', async () => {
  const { fake } = startServiceWorker();
  fake.chrome.runtime.onInstalled.fire({ reason: 'update', previousVersion: '0.0.9' });
  fake.chrome.runtime.onInstalled.fire({ reason: 'chrome_update' });
  fake.chrome.runtime.onInstalled.fire({});
  await settle();
  assert.deepEqual(fake.callsTo('tabs.create'), []);
  fake.chrome.runtime.onInstalled.fire({ reason: 'install' });
  await settle();
  assert.deepEqual(fake.callsTo('tabs.create'), [[{ url: 'chrome-extension://testextid/pages/welcome.html' }]]);
});

test('messages for other receivers get no answer', async () => {
  const { fake } = startServiceWorker();
  assert.equal(await fake.dispatch({ to: 'page', type: 'ShowCard', payload: showCard() }, extPageSender('popup')), NO_RESPONSE);
  assert.equal(await fake.dispatch({ to: 'offscreen', type: 'session/get', payload: {} }, extPageSender('popup')), NO_RESPONSE);
  assert.equal(await fake.dispatch('hello', extPageSender('popup')), NO_RESPONSE);
  assert.equal(await fake.dispatch(null, extPageSender('popup')), NO_RESPONSE);
});

test('unknown type gets {ok: false, error}', async () => {
  const { fake } = startServiceWorker();
  const r = await fake.dispatch(sw('session/explode'), extPageSender('popup'));
  assert.equal(r.ok, false);
  assert.match(r.error, /unknown type/);
  assert.equal((await fake.dispatch(sw('toString'), extPageSender('popup'))).ok, false);
});

test('cardset/get gives the card set with 12 cards', async () => {
  const { fake } = startServiceWorker();
  const set = await fake.dispatch(sw('cardset/get'), meetSender(7));
  assert.equal(set.companyId, 'own');
  assert.equal(set.cards.length, 12);
});

test('session/get: off, then on with the session tab', async () => {
  const { fake } = startServiceWorker();
  assert.deepEqual(await fake.dispatch(sw('session/get'), extPageSender('popup')), { session: { state: 'off' }, tabId: null, transcriber: null, hasKey: false });
  const on = await fake.dispatch(sw('session/start', { pageId: 'p1' }), meetSender(7));
  assert.equal(on.state, 'on');
  assert.deepEqual(await fake.dispatch(sw('session/get'), extPageSender('popup')), { session: on, tabId: 7, transcriber: null, hasKey: false });
});

test('session/start is accepted only from the main frame of a Meet tab', async () => {
  const { BC, fake } = startServiceWorker();
  const notMeet = { ...meetSender(7), url: 'https://evil.example/meet.google.com/', origin: 'https://evil.example', tab: { id: 7, url: 'https://evil.example/' } };
  const subframe = { ...meetSender(7), frameId: 3 };
  for (const sender of [notMeet, subframe, extPageSender('popup')]) {
    const r = await fake.dispatch(sw('session/start', { pageId: 'p1' }), sender);
    assert.equal(r.ok, false);
    assert.match(r.error, /only from a Meet tab/);
  }
  const noPage = await fake.dispatch(sw('session/start', {}), meetSender(7));
  assert.equal(noPage.ok, false);
  assert.equal((await BC.session.get()).state, 'off');
});

test('page/hello answers the state of this page', async () => {
  const { fake } = startServiceWorker();
  assert.deepEqual(await fake.dispatch(sw('page/hello', { pageId: 'p1' }), meetSender(7)), { state: 'off' });
  const on = await fake.dispatch(sw('session/start', { pageId: 'p1' }), meetSender(7));
  assert.deepEqual(await fake.dispatch(sw('page/hello', { pageId: 'p1' }), meetSender(7)), on);
  assert.deepEqual(await fake.dispatch(sw('page/hello', { pageId: 'p2' }), meetSender(7)), { state: 'off' });
  assert.deepEqual(await fake.dispatch(sw('session/get'), extPageSender('popup')), {
    session: { state: 'off', stopReason: 'call_ended' },
    tabId: null,
    transcriber: null,
    hasKey: false,
  });
  assert.equal((await fake.dispatch(sw('page/hello', { pageId: 'p1' }), extPageSender('popup'))).ok, false);
});

test('session/stop: from the menu always, from a Meet tab only for its own session', async () => {
  const { fake } = startServiceWorker();
  await fake.dispatch(sw('session/start', { pageId: 'p1' }), meetSender(7));
  // another tab gets "off" (its own state), not the SessionState of tab 7, and the session stays on
  const other = await fake.dispatch(sw('session/stop', { reason: 'call_ended' }), meetSender(8));
  assert.deepEqual(other, { state: 'off' });
  assert.equal((await fake.dispatch(sw('session/get'), extPageSender('popup'))).tabId, 7);
  const bad = await fake.dispatch(sw('session/stop', { reason: 'time_limit' }), extPageSender('popup'));
  assert.equal(bad.ok, false);
  const own = await fake.dispatch(sw('session/stop', { reason: 'call_ended' }), meetSender(7));
  assert.deepEqual(own, { state: 'off', stopReason: 'call_ended' });
  await fake.dispatch(sw('session/start', { pageId: 'p1' }), meetSender(7));
  assert.deepEqual(await fake.dispatch(sw('session/stop', { reason: 'user' }), extPageSender('popup')), { state: 'off', stopReason: 'user' });
  // the menu opened as a page in a tab (as in the e2e tests) is still the menu
  await fake.dispatch(sw('session/start', { pageId: 'p1' }), meetSender(7));
  const inTab = { ...extPageSender('popup'), tab: { id: 9 } };
  assert.deepEqual(await fake.dispatch(sw('session/stop', { reason: 'user' }), inTab), { state: 'off', stopReason: 'user' });
});

test('a failed session init is retried by the next message', async () => {
  let failed = false;
  const { fake } = startServiceWorker({
    // the first read of chrome.storage.session fails
    beforeStart(fake) {
      const area = fake.chrome.storage.session;
      const realGet = area.get;
      area.get = async (keys) => {
        if (failed) return realGet(keys);
        failed = true;
        throw new Error('storage is not ready');
      };
    },
  });
  await settle();
  assert.ok(failed);
  assert.deepEqual(await fake.dispatch(sw('session/get'), extPageSender('popup')), { session: { state: 'off' }, tabId: null, transcriber: null, hasKey: false });
});

test('ShowCard goes only when the session is on, only to the session tab, frameId 0', async () => {
  const { BC, fake } = startServiceWorker();
  assert.equal(await BC.router.deliverShowCard(showCard()), false);
  assert.deepEqual(showCards(fake), []);

  await fake.dispatch(sw('page/hello', { pageId: 'x' }), meetSender(5)); // another Meet tab
  await fake.dispatch(sw('session/start', { pageId: 'p1' }), meetSender(7));
  const card = showCard('optimove.integrations');
  assert.equal(await BC.router.deliverShowCard(card), true);
  assert.deepEqual(showCards(fake), [[7, { to: 'page', type: 'ShowCard', payload: card }, { frameId: 0 }]]);

  await fake.dispatch(sw('session/stop', { reason: 'user' }), extPageSender('popup'));
  assert.equal(await BC.router.deliverShowCard(showCard()), false);
  assert.equal(showCards(fake).length, 1);
});

test('deliverShowCard refuses a broken ShowCard and reports a tab that did not answer ok', async () => {
  const { BC, fake } = startServiceWorker();
  await fake.dispatch(sw('session/start', { pageId: 'p1' }), meetSender(7));
  assert.equal(await BC.router.deliverShowCard({ cardId: 'mindbox.price', source: 'robot', at: 1 }), false);
  assert.equal(await BC.router.deliverShowCard({ cardId: 'mindbox.price' }), false);
  assert.equal(showCards(fake).length, 0);
  fake.chrome.tabs.reply = async () => {
    throw new Error('Could not establish connection. Receiving end does not exist.');
  };
  assert.equal(await BC.router.deliverShowCard(showCard()), false);
  fake.chrome.tabs.reply = async () => undefined;
  assert.equal(await BC.router.deliverShowCard(showCard()), false);
});

test('log/append and CardUserEvent go to the log only in test mode, with who wrote them', async () => {
  const { BC, fake } = startServiceWorker();
  const entry = { t: 1, type: 'share', data: { state: 'tab' } };
  assert.deepEqual(await fake.dispatch(sw('log/append', { entries: [entry] }), meetSender(7)), { ok: true });
  assert.deepEqual(await BC.diagLog.read(), []);

  await fake.chrome.storage.local.set({ testMode: true });
  await fake.dispatch(sw('log/append', { entries: [entry, 'junk', { type: 'no-time' }] }), meetSender(7));
  await fake.dispatch(sw('log/append', { entries: [{ t: 2, type: 'click', data: {} }] }), extPageSender('popup'));
  await fake.dispatch(sw('log/append', { entries: [{ t: 3, type: 'toggle', data: {} }] }), extPageSender('options'));
  const event = { cardId: 'smartico.price', action: 'collapsed', at: 4 };
  assert.deepEqual(await fake.dispatch(sw('CardUserEvent', event), meetSender(7)), { ok: true });
  const bad = await fake.dispatch(sw('CardUserEvent', { cardId: 'smartico.price', action: 'deleted', at: 4 }), meetSender(7));
  assert.equal(bad.ok, false);

  const log = await BC.diagLog.read();
  assert.deepEqual(log.slice(0, 3), [
    { ...entry, ctx: 'page' },
    { t: 2, type: 'click', data: {}, ctx: 'popup' },
    { t: 3, type: 'toggle', data: {}, ctx: 'options' },
  ]);
  assert.deepEqual(log.slice(3).map((e) => [e.type, e.ctx, e.data]), [['CardUserEvent', 'sw', event]]);

  await BC.diagLog.clear();
  assert.deepEqual(await BC.diagLog.read(), []);
});

test('log/clear: only the settings page clears the log, pending entries included', async () => {
  const { BC, fake } = startServiceWorker();
  await fake.chrome.storage.local.set({ testMode: true });
  BC.diagLog.append([{ t: 1, type: 'a', data: {} }], 'sw');
  await BC.diagLog.flush();

  for (const sender of [meetSender(7), extPageSender('popup')]) {
    const r = await fake.dispatch(sw('log/clear'), sender);
    assert.equal(r.ok, false);
  }
  assert.equal((await fake.chrome.storage.local.get('diagLog')).diagLog.length, 1);

  BC.diagLog.append([{ t: 2, type: 'pending', data: {} }], 'sw');
  // The settings page opens in a tab (options_page): it is still the settings page.
  const optionsInTab = { ...extPageSender('options'), tab: { id: 9 } };
  assert.deepEqual(await fake.dispatch(sw('log/clear'), optionsInTab), { ok: true });
  assert.deepEqual(await BC.diagLog.read(), []);
});

test('the log keeps the last LOG_LIMIT entries', async () => {
  const { BC, fake } = startServiceWorker();
  await fake.chrome.storage.local.set({ testMode: true });
  const n = BC.config.LOG_LIMIT + 5;
  BC.diagLog.append(Array.from({ length: n }, (_, i) => ({ t: i, type: 'x', data: null })), 'sw');
  const log = await BC.diagLog.read();
  assert.equal(log.length, BC.config.LOG_LIMIT);
  assert.equal(log[0].t, 5);
  assert.equal(log.at(-1).t, n - 1);
});

test('diagLog accepts the offscreen context and still rejects unknown ones', async () => {
  const { BC, fake } = startServiceWorker();
  await fake.chrome.storage.local.set({ testMode: true });
  BC.diagLog.append([{ t: 1, type: 'audio', data: {} }], 'offscreen');
  BC.diagLog.append([{ t: 2, type: 'audio', data: {} }], 'worker');
  await BC.diagLog.flush();
  assert.deepEqual(await BC.diagLog.read(), [{ t: 1, type: 'audio', data: {}, ctx: 'offscreen' }]);
});

test('log/append from the hidden page gets the offscreen context', async () => {
  const { BC, fake } = startServiceWorker({ storage: { local: new Map([['testMode', true]]), session: new Map() } });
  await fake.dispatch(sw('log/append', { entries: [{ t: 5, type: 'track/state', data: {} }] }), offscreenSender);
  await BC.diagLog.flush();
  assert.equal((await BC.diagLog.read()).at(-1).ctx, 'offscreen');
});

test('session/presentation: only from the menu, with boolean on and callId', async () => {
  const { fake } = startServiceWorker();
  const on = await fake.dispatch(sw('session/start', { pageId: 'p1' }), meetSender(7));

  // from the menu
  const menu = await fake.dispatch(sw('session/presentation', { on: true, callId: on.callId }), extPageSender('popup'));
  assert.deepEqual(menu, { ...on, presentation: true });

  // not from a Meet tab
  const meet = await fake.dispatch(sw('session/presentation', { on: false, callId: on.callId }), meetSender(7));
  assert.equal(meet.ok, false);
  assert.match(meet.error, /only from the menu/);

  // not from options
  const opts = await fake.dispatch(sw('session/presentation', { on: false, callId: on.callId }), extPageSender('options'));
  assert.equal(opts.ok, false);

  // not from offscreen
  const offscreen = await fake.dispatch(sw('session/presentation', { on: false, callId: on.callId }), offscreenSender);
  assert.equal(offscreen.ok, false);

  // bad on
  const badOn = await fake.dispatch(sw('session/presentation', { on: 'yes', callId: on.callId }), extPageSender('popup'));
  assert.equal(badOn.ok, false);
  assert.match(badOn.error, /must be a boolean/);

  // bad callId
  const badId = await fake.dispatch(sw('session/presentation', { on: true, callId: '' }), extPageSender('popup'));
  assert.equal(badId.ok, false);
  assert.match(badId.error, /callId must be a non-empty string/);

  // no callId
  const noId = await fake.dispatch(sw('session/presentation', { on: true }), extPageSender('popup'));
  assert.equal(noId.ok, false);
});

test('the live-feed port listener is registered synchronously in start()', () => {
  const { fake } = startServiceWorker();
  assert.equal(fake.chrome.runtime.onConnect.listeners.length, 1);
});

// PRD 2, "Каталог сообщений": transcript and usage messages come only from the hidden page (no tab, its own address).
test('TranscriptSegment, UtteranceEnd and UsageRecord are rejected from anywhere but the hidden page', async () => {
  const { BC, fake } = startServiceWorker();
  const heard = [];
  BC.transcript.subscribe((type) => heard.push(type));
  const segment = { track: 'lead', text: 'hi', isFinal: false, startMs: 0, endMs: 100, receivedAt: 1, engine: 'assemblyai' };
  const messages = [
    ['TranscriptSegment', segment],
    ['UtteranceEnd', { track: 'lead', at: 5 }],
    ['UsageRecord', { callId: 'c1', engine: 'assemblyai', track: 'lead', audioSeconds: 10 }],
  ];
  for (const sender of [meetSender(7), extPageSender('popup'), { ...offscreenSender, tab: { id: 3 } }]) {
    for (const [type, payload] of messages) {
      const r = await fake.dispatch(sw(type, payload), sender);
      assert.equal(r.ok, false);
      assert.match(r.error, /only from the hidden page/);
    }
  }
  assert.deepEqual(heard, []);
  assert.deepEqual(await fake.dispatch(sw('TranscriptSegment', segment), offscreenSender), { ok: true });
  assert.deepEqual(await fake.dispatch(sw('UtteranceEnd', { track: 'lead', at: 5 }), offscreenSender), { ok: true });
  assert.deepEqual(heard, ['TranscriptSegment', 'UtteranceEnd']);
});

test('a broken TranscriptSegment from the hidden page gets an error and reaches nobody', async () => {
  const { BC, fake } = startServiceWorker();
  const heard = [];
  BC.transcript.subscribe((type) => heard.push(type));
  const r = await fake.dispatch(sw('TranscriptSegment', { track: 'mic', text: 'hi' }), offscreenSender);
  assert.equal(r.ok, false);
  assert.match(r.error, /track must be one of lead \| rep/);
  assert.deepEqual(heard, []);
});

const liveSends = (fake) => fake.callsTo('tabs.sendMessage').filter(([, m]) => m.type === 'transcript/segment');
const leadSegment = (text) => ({
  track: 'lead', text, isFinal: true, startMs: 0, endMs: 100, receivedAt: 1, engine: 'assemblyai',
});

test('with test mode off, only the current call goes to its page and top frame; hub payloads stay unchanged', async () => {
  const { BC, fake } = startServiceWorker();
  const heard = [];
  BC.transcript.subscribe((type, p) => { if (type === 'TranscriptSegment') heard.push(p); });
  const { callId } = await fake.dispatch(sw('session/start', { pageId: 'p1' }), meetSender(7));
  await fake.dispatch(sw('page/hello', { pageId: 'p2' }), meetSender(8));
  const segment = leadSegment('Current');
  const current = { ...segment, callId };

  assert.equal((await fake.dispatch(sw('TranscriptSegment', current), meetSender(7))).ok, false);
  assert.equal((await fake.dispatch(sw('TranscriptSegment', { ...current, callId: '' }), offscreenSender)).ok, false);
  assert.equal((await fake.dispatch(sw('TranscriptSegment', { ...current, isFinal: 'yes' }), offscreenSender)).ok, false);
  await fake.dispatch(sw('TranscriptSegment', leadSegment('Untagged')), offscreenSender);
  await fake.dispatch(sw('TranscriptSegment', { ...leadSegment('Old'), callId: 'old-call' }), offscreenSender);
  assert.deepEqual(await fake.dispatch(sw('TranscriptSegment', current), offscreenSender), { ok: true });
  await settle();
  assert.deepEqual(liveSends(fake), [[7, {
    to: 'page', type: 'transcript/segment', payload: { callId, pageId: 'p1', segment },
  }, { frameId: 0 }]]);

  await fake.dispatch(sw('session/stop', { reason: 'user' }), meetSender(7));
  await fake.dispatch(sw('TranscriptSegment', { ...leadSegment('Off'), callId }), offscreenSender);
  await settle();
  assert.equal(liveSends(fake).length, 1);
  assert.deepEqual(heard, ['Untagged', 'Old', 'Current', 'Off'].map(leadSegment));
});

test('speech activity is accepted only from offscreen for the current call', async () => {
  const { fake } = startServiceWorker();
  const { callId } = await fake.dispatch(sw('session/start', { pageId: 'p1' }), meetSender(7));
  const current = { callId, speaking: true };
  assert.equal((await fake.dispatch(sw('transcript/speech', current), meetSender(7))).ok, false);
  assert.equal((await fake.dispatch(sw('transcript/speech', { ...current, speaking: 'yes' }), offscreenSender)).ok, false);
  await fake.dispatch(sw('transcript/speech', { ...current, callId: 'old' }), offscreenSender);
  assert.deepEqual(await fake.dispatch(sw('transcript/speech', current), offscreenSender), { ok: true });
  await settle();
  assert.deepEqual(fake.callsTo('tabs.sendMessage').filter(([, msg]) => msg.type === 'transcript/speech'), [[7, {
    to: 'page', type: 'transcript/speech', payload: { ...current, pageId: 'p1' },
  }, { frameId: 0 }]]);
});

test('the live route rechecks queued calls and continues after a tab delivery fails', async () => {
  const { BC, fake } = startServiceWorker();
  const heard = [];
  BC.transcript.subscribe((type, payload) => heard.push([type, payload]));
  const start = (tabId, pageId) => fake.dispatch(sw('session/start', { pageId }), meetSender(tabId));
  const send = (callId, text) => fake.dispatch(sw('TranscriptSegment', { ...leadSegment(text), callId }), offscreenSender);
  const first = await start(7, 'p1');
  const delivery = Promise.withResolvers();
  fake.chrome.tabs.reply = async (_tabId, message) => {
    if (message.type === 'transcript/segment' && message.payload.segment.text === 'First') return delivery.promise;
    return { ok: true };
  };
  assert.deepEqual(await send(first.callId, 'First'), { ok: true });
  assert.deepEqual(await send(first.callId, 'Queued old'), { ok: true });
  const end = { track: 'lead', at: 5 };
  assert.deepEqual(await fake.dispatch(sw('UtteranceEnd', end), offscreenSender), { ok: true });
  await settle();
  assert.equal(liveSends(fake).length, 1);
  assert.deepEqual(heard, [
    ['TranscriptSegment', leadSegment('First')],
    ['TranscriptSegment', leadSegment('Queued old')],
    ['UtteranceEnd', end],
  ]);

  const next = await start(8, 'p2');
  await send(next.callId, 'Next');
  await send(next.callId, 'Last');
  delivery.reject(new Error('tab closed'));
  await settle();
  assert.deepEqual(
    liveSends(fake).map(([tabId, { payload }]) => [tabId, payload.pageId, payload.segment.text]),
    [[7, 'p1', 'First'], [8, 'p2', 'Next'], [8, 'p2', 'Last']],
  );
});

test('UsageRecord from the hidden page counts for the current call; another call is only logged', async () => {
  const { BC, fake } = startServiceWorker({ storage: { local: new Map([['testMode', true]]), session: new Map() } });
  await BC.usage.startCall({ callId: 'c1', startedAt: Date.now() });
  assert.deepEqual(await fake.dispatch(sw('UsageRecord', { callId: 'c1', engine: 'assemblyai', track: 'lead', audioSeconds: 10 }), offscreenSender), { ok: true });
  assert.deepEqual(await fake.dispatch(sw('UsageRecord', { callId: 'c2', engine: 'assemblyai', track: 'lead', audioSeconds: 99 }), offscreenSender), { ok: true });
  assert.equal((await BC.usage.read()).month.byEngine.assemblyai.lead, 10);
  await BC.diagLog.flush();
  const last = (await BC.diagLog.read()).at(-1);
  assert.equal(last.type, 'UsageRecord/other-call');
  assert.equal(last.ctx, 'sw');
});

test('session/get says whether the key is saved and gives the transcriber status, never the key', async () => {
  const transcriber = { state: 'live', engine: 'assemblyai', since: 1 };
  const { fake } = startServiceWorker({
    storage: { local: new Map([['assemblyaiKey', 'test-key']]), session: new Map([['transcriber', transcriber]]) },
  });
  const r = await fake.dispatch(sw('session/get'), extPageSender('popup'));
  assert.deepEqual(r, { session: { state: 'off' }, tabId: null, transcriber, hasKey: true });
  assert.ok(!JSON.stringify(r).includes('test-key'));
});
