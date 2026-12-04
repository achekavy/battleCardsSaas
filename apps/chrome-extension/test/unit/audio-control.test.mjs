// Recording control (PRD 2, "Управление записью (фоновая часть)"): the session starts and stops the hidden page.
// Fake chrome.* only; the hidden page itself is checked in test/e2e/audio-flow.test.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServiceWorker, meetSender, extPageSender, offscreenSender, settle } from '../helpers/fake-chrome.mjs';

const KEY = 'test-key';
const STREAM = 'stream-1';
const TAB = 7;

const sw = (type, payload = {}) => ({ to: 'sw', type, payload });

// Waits until pred() is true; fails after `ms`.
async function until(pred, what, ms = 3000) {
  const deadline = Date.now() + ms;
  for (;;) {
    if (await pred()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

// A worker with the given chrome.storage contents. The stream id wait is shortened for the tests.
function setup({ local = {}, session = {}, offscreenOpen = false } = {}) {
  const storage = {
    local: new Map(Object.entries({ assemblyaiKey: KEY, testMode: false, ...local })),
    session: new Map(Object.entries(session)),
  };
  const r = startServiceWorker({ storage, offscreenOpen });
  r.BC.config.STREAM_ID_WAIT_MS = 300;
  return r;
}

const toOffscreen = (fake) => fake.calls.filter((c) => c.api === 'runtime.sendMessage').map((c) => c.args[0]);
const ofType = (fake, type) => toOffscreen(fake).filter((m) => m.type === type);
const tabStatuses = (fake) =>
  fake
    .callsTo('tabs.sendMessage')
    .map(([, m]) => m)
    .filter((m) => m.type === 'TranscriberStatus')
    .map((m) => m.payload);

const menuStream = (fake, payload) => fake.dispatch(sw('audio/stream-id', payload), extPageSender('popup'));
const turnOn = (fake, tabId = TAB, pageId = 'p1') => fake.dispatch(sw('session/start', { pageId }), meetSender(tabId));
const turnOff = (fake) => fake.dispatch(sw('session/stop', { reason: 'user' }), extPageSender('popup'));

test('stream id before the turn on: audio/start once, with the tab stream id and the engine settings', async () => {
  const { BC, fake } = setup();
  await menuStream(fake, { tabId: TAB, streamId: STREAM });
  await turnOn(fake);
  await until(() => ofType(fake, 'audio/start').length === 1, 'audio/start');
  await settle();
  assert.equal(ofType(fake, 'audio/start').length, 1);
  const [start] = ofType(fake, 'audio/start');
  assert.deepEqual(start.payload.lead, { kind: 'tab', streamId: STREAM });
  assert.equal(start.payload.callId, (await BC.session.get()).callId);
  assert.deepEqual(start.payload.mic, { sending: false, label: '' });
  const { engine } = start.payload;
  assert.equal(engine.name, 'assemblyai');
  assert.equal(engine.url, BC.config.ASSEMBLYAI_URL);
  assert.equal(engine.tokenUrl, BC.config.ASSEMBLYAI_TOKEN_URL);
  assert.equal(engine.model, BC.config.ASSEMBLYAI_MODEL);
  assert.equal(engine.mode, BC.config.ASSEMBLYAI_MODE);
  assert.equal(engine.maxSessionSeconds, BC.config.ASSEMBLYAI_MAX_SESSION_S);
  assert.equal(engine.apiKey, KEY);
  const names = (await BC.cardset.load()).competitors.map((c) => c.name);
  assert.deepEqual(engine.terms, names.filter((n) => n.length <= 50).slice(0, 100));
  assert.equal(fake.scheduledAlarms.get('bc-session-limit')?.when, (await BC.session.get()).startedAt + BC.config.SESSION_LIMIT_MS);
});

test('stream id after the turn on, within the wait: audio/start still once', async () => {
  const { fake } = setup();
  await turnOn(fake);
  await new Promise((r) => setTimeout(r, 50));
  await menuStream(fake, { tabId: TAB, streamId: STREAM });
  await until(() => ofType(fake, 'audio/start').length === 1, 'audio/start');
  await settle();
  assert.equal(ofType(fake, 'audio/start').length, 1);
});

test('no stream id within the wait: stop with error, status error/other, no hidden page', async () => {
  const { BC, fake } = setup();
  await turnOn(fake);
  await until(async () => (await BC.session.get()).state === 'off', 'session off');
  assert.deepEqual(BC.session.publicState(), { state: 'off', stopReason: 'error' });
  assert.equal(fake.offscreenState.open, false);
  const status = tabStatuses(fake).at(-1);
  assert.equal(status.state, 'error');
  assert.equal(status.error, 'other');
});

test('the menu sends an error for the tab: stop with error', async () => {
  const { BC, fake } = setup();
  await menuStream(fake, { tabId: TAB, error: 'NotAllowedError' });
  await turnOn(fake);
  await until(async () => (await BC.session.get()).state === 'off', 'session off');
  assert.equal(BC.session.publicState().stopReason, 'error');
  assert.equal(tabStatuses(fake).at(-1).error, 'other');
});

test('no key: stop with error and transcriber.error bad_key', async () => {
  const { BC, fake } = setup({ local: { assemblyaiKey: undefined } });
  await menuStream(fake, { tabId: TAB, streamId: STREAM });
  await turnOn(fake);
  await until(async () => (await BC.session.get()).state === 'off', 'session off');
  assert.equal(BC.session.publicState().stopReason, 'error');
  const { transcriber } = await fake.chrome.storage.session.get('transcriber');
  assert.equal(transcriber.error, 'bad_key');
  assert.equal(ofType(fake, 'audio/start').length, 0);
});

test('competitor names: at most 100, longer than 50 characters dropped', async () => {
  const { BC, fake } = setup();
  const long = 'x'.repeat(51);
  const names = [long, ...Array.from({ length: 150 }, (_, i) => `Brand ${i}`)];
  BC.cardset.load = async () => ({ competitors: names.map((name) => ({ name })) });
  await menuStream(fake, { tabId: TAB, streamId: STREAM });
  await turnOn(fake);
  await until(() => ofType(fake, 'audio/start').length === 1, 'audio/start');
  const terms = ofType(fake, 'audio/start')[0].payload.engine.terms;
  assert.equal(terms.length, 100);
  assert.ok(!terms.includes(long));
  assert.equal(terms[0], 'Brand 0');
});

test('the diagnostic log never has the key', async () => {
  const { BC, fake } = setup({ local: { testMode: true } });
  await menuStream(fake, { tabId: TAB, streamId: STREAM });
  await turnOn(fake);
  await until(() => ofType(fake, 'audio/start').length === 1, 'audio/start');
  await turnOff(fake);
  await until(() => ofType(fake, 'audio/stop').length === 1, 'audio/stop');
  await BC.diagLog.flush();
  const log = fake.stores.local.get('diagLog') || [];
  assert.ok(log.length > 0, 'the log has entries');
  assert.ok(!JSON.stringify(log).includes(KEY), 'the key is in the log');
});

test('turn off: audio/stop, page closed, limit alarm cleared, status stopped', async () => {
  const { BC, fake } = setup();
  await menuStream(fake, { tabId: TAB, streamId: STREAM });
  await turnOn(fake);
  await until(() => ofType(fake, 'audio/start').length === 1, 'audio/start');
  await turnOff(fake);
  await until(() => fake.offscreenState.open === false, 'page closed');
  assert.equal(ofType(fake, 'audio/stop').length, 1);
  assert.ok(fake.calls.some((c) => c.api === 'offscreen.closeDocument'));
  assert.ok(fake.calls.some((c) => c.api === 'alarms.clear' && c.args[0] === 'bc-session-limit'));
  assert.equal(fake.scheduledAlarms.has('bc-session-limit'), false);
  await until(() => tabStatuses(fake).at(-1)?.state === 'stopped', 'status stopped');
  assert.equal(tabStatuses(fake).at(-1).state, 'stopped');
  assert.equal(BC.session.publicState().state, 'off');
});

test('usage from audio/stop is counted: the last call and the month', async () => {
  const { BC, fake } = setup();
  const callOf = () => ofType(fake, 'audio/start').at(-1)?.payload.callId;
  fake.chrome.runtime.offscreenReply = async (m) =>
    m.type === 'audio/stop'
      ? { ok: true, usage: [{ callId: callOf(), engine: 'assemblyai', track: 'lead', audioSeconds: 12 }] }
      : { ok: true, usage: [] };
  await menuStream(fake, { tabId: TAB, streamId: STREAM });
  await turnOn(fake);
  await until(() => ofType(fake, 'audio/start').length === 1, 'audio/start');
  const callId = callOf();
  await turnOff(fake);
  await until(() => fake.offscreenState.open === false, 'page closed');
  await until(async () => (await BC.usage.read()).month.byEngine.assemblyai?.lead === 12, 'usage counted');
  assert.equal((await BC.usage.read()).lastCall.callId, callId);
});

test('limit alarm: stop with time_limit', async () => {
  const { BC, fake } = setup();
  await menuStream(fake, { tabId: TAB, streamId: STREAM });
  await turnOn(fake);
  await until(() => ofType(fake, 'audio/start').length === 1, 'audio/start');
  fake.chrome.alarms.onAlarm.fire({ name: 'bc-session-limit' });
  await until(async () => (await BC.session.get()).state === 'off', 'session off');
  assert.deepEqual(BC.session.publicState(), { state: 'off', stopReason: 'time_limit' });
  await until(() => fake.offscreenState.open === false, 'page closed');
});

test('a foreign alarm does nothing', async () => {
  const { BC, fake } = setup();
  await menuStream(fake, { tabId: TAB, streamId: STREAM });
  await turnOn(fake);
  await until(() => ofType(fake, 'audio/start').length === 1, 'audio/start');
  fake.chrome.alarms.onAlarm.fire({ name: 'something-else' });
  await settle();
  assert.equal(BC.session.publicState().state, 'on');
  await turnOff(fake);
});

test('the test-mode limit from the settings applies only in test mode', async () => {
  for (const [testMode, want] of [
    [false, 7200000],
    [true, 30000],
  ]) {
    const { BC, fake } = setup({ local: { testMode, testSessionLimitMs: 30000 } });
    await menuStream(fake, { tabId: TAB, streamId: STREAM });
    await turnOn(fake);
    await until(() => ofType(fake, 'audio/start').length === 1, 'audio/start');
    const { startedAt } = await BC.session.get();
    assert.equal(fake.scheduledAlarms.get('bc-session-limit').when, startedAt + want, `test mode ${testMode}`);
    await turnOff(fake);
    await until(async () => (await BC.session.get()).state === 'off', 'session off');
  }
});

test('TranscriberStatus error from the hidden page: stop with error, status to the tab, kept after the stop', async () => {
  const { BC, fake } = setup();
  await menuStream(fake, { tabId: TAB, streamId: STREAM });
  await turnOn(fake);
  await until(() => ofType(fake, 'audio/start').length === 1, 'audio/start');
  const status = { state: 'error', error: 'bad_key', engine: 'assemblyai', since: Date.now() };
  await fake.dispatch(sw('TranscriberStatus', status), offscreenSender);
  await until(async () => (await BC.session.get()).state === 'off', 'session off');
  assert.deepEqual(BC.session.publicState(), { state: 'off', stopReason: 'error' });
  assert.deepEqual(tabStatuses(fake).at(-1), status);
  const r = await fake.dispatch(sw('session/get'), extPageSender('popup'));
  assert.equal(r.transcriber.error, 'bad_key', 'the stop does not overwrite the error');
});

test('a late status after the stop is not sent to the tab', async () => {
  const { BC, fake } = setup();
  await turnOn(fake);
  await turnOff(fake);
  await until(() => tabStatuses(fake).at(-1)?.state === 'stopped', 'stopped status');
  const before = tabStatuses(fake).length;
  await fake.dispatch(sw('TranscriberStatus', { state: 'live', engine: 'assemblyai', since: Date.now() }), offscreenSender);
  await settle();
  assert.equal(tabStatuses(fake).length, before);
});

// A quick turn off and on: messages of the earlier call's page may still be in the queue after the new call began.
test('a status or audio/ended from an earlier call does not touch the call that is on now', async () => {
  const { BC, fake } = setup();
  const subscribed = [];
  BC.transcript.subscribe((type, p) => subscribed.push([type, p]));
  await menuStream(fake, { tabId: TAB, streamId: STREAM });
  await turnOn(fake);
  await until(() => ofType(fake, 'audio/start').length === 1, 'first audio/start');
  const first = await BC.session.get();
  await turnOff(fake);
  await new Promise((r) => setTimeout(r, 5)); // the next call starts on a later clock tick
  await menuStream(fake, { tabId: TAB, streamId: STREAM });
  await turnOn(fake);
  await until(() => ofType(fake, 'audio/start').length === 2, 'second audio/start');
  const second = await BC.session.get();
  assert.notEqual(second.callId, first.callId);
  const before = tabStatuses(fake).length;

  const stale = { state: 'error', error: 'other', engine: 'assemblyai', since: second.startedAt - 1 };
  await fake.dispatch(sw('TranscriberStatus', stale), offscreenSender);
  await fake.dispatch(sw('audio/ended', { callId: first.callId, track: 'lead', why: 'track ended' }), offscreenSender);
  await settle();
  assert.equal(BC.session.publicState().state, 'on');
  assert.equal(tabStatuses(fake).length, before, 'nothing went to the tab');
  assert.deepEqual(subscribed, [], 'nothing went to subscribers');

  const live = { state: 'live', engine: 'assemblyai', since: second.startedAt };
  await fake.dispatch(sw('TranscriberStatus', live), offscreenSender);
  await until(() => tabStatuses(fake).length === before + 1, 'the status of this call reaches the tab');
  assert.deepEqual(subscribed, [['TranscriberStatus', live]]);
  await turnOff(fake);
});

test('audio/ended without callId is refused', async () => {
  const { fake } = setup();
  const r = await fake.dispatch(sw('audio/ended', { track: 'lead', why: 'track ended' }), offscreenSender);
  assert.equal(r.ok, false);
});

// The hidden page waits up to STOP_WAIT_MS for the engine itself, so its answer may come later than that.
test('turn off: an answer to audio/stop later than STOP_WAIT_MS still counts its usage', async () => {
  const { BC, fake } = setup();
  BC.config.STOP_WAIT_MS = 200;
  const callOf = () => ofType(fake, 'audio/start').at(-1)?.payload.callId;
  fake.chrome.runtime.offscreenReply = async (m) => {
    if (m.type !== 'audio/stop') return { ok: true, usage: [] };
    await new Promise((r) => setTimeout(r, 300)); // the engine took the whole STOP_WAIT_MS and a bit more
    return { ok: true, usage: [{ callId: callOf(), engine: 'assemblyai', track: 'lead', audioSeconds: 7 }] };
  };
  await menuStream(fake, { tabId: TAB, streamId: STREAM });
  await turnOn(fake);
  await until(() => ofType(fake, 'audio/start').length === 1, 'audio/start');
  await turnOff(fake);
  await until(() => fake.offscreenState.open === false, 'page closed');
  assert.equal((await BC.usage.read()).month.byEngine.assemblyai?.lead, 7);
});

test('the lead track ended: stop with error; the manager track ended: the session goes on', async () => {
  const { BC, fake } = setup();
  await menuStream(fake, { tabId: TAB, streamId: STREAM });
  await turnOn(fake);
  await until(() => ofType(fake, 'audio/start').length === 1, 'audio/start');
  const callId = (await BC.session.get()).callId;
  await fake.dispatch(sw('audio/ended', { callId, track: 'rep', why: 'track ended' }), offscreenSender);
  await settle();
  assert.equal(BC.session.publicState().state, 'on');
  await fake.dispatch(sw('audio/ended', { callId, track: 'lead', why: 'track ended' }), offscreenSender);
  await until(async () => (await BC.session.get()).state === 'off', 'session off');
  assert.equal(BC.session.publicState().stopReason, 'error');
  assert.equal(tabStatuses(fake).at(-1).error, 'other');
});

test('the Meet tab was closed: its capture ended, but the call ended (call_ended), not an error', async () => {
  const { BC, fake } = setup();
  await menuStream(fake, { tabId: TAB, streamId: STREAM });
  await turnOn(fake);
  await until(() => ofType(fake, 'audio/start').length === 1, 'audio/start');
  const callId = (await BC.session.get()).callId;
  // The capture's "ended" reaches the worker before tabs.onRemoved does (or tabs.onRemoved never comes).
  fake.closedTabs.add(TAB);
  await fake.dispatch(sw('audio/ended', { callId, track: 'lead', why: 'track ended' }), offscreenSender);
  await until(async () => (await BC.session.get()).state === 'off', 'session off');
  assert.equal(BC.session.publicState().stopReason, 'call_ended');
  assert.equal(tabStatuses(fake).some((st) => st.state === 'error'), false);
  await until(() => fake.offscreenState.open === false, 'page closed');
  // tabs.onRemoved after that changes nothing.
  fake.chrome.tabs.onRemoved.fire(TAB, { windowId: 1, isWindowClosing: false });
  await settle();
  assert.equal(BC.session.publicState().stopReason, 'call_ended');
});

test('mic state of another tab is ignored; of the session tab goes to the hidden page', async () => {
  const { fake } = setup();
  await menuStream(fake, { tabId: TAB, streamId: STREAM });
  await turnOn(fake);
  await until(() => ofType(fake, 'audio/start').length === 1, 'audio/start');
  await fake.dispatch(sw('mic/state', { sending: true, label: 'Mic A' }), meetSender(8));
  await settle();
  assert.equal(ofType(fake, 'audio/mic').length, 0);
  await fake.dispatch(sw('mic/state', { sending: true, label: 'Mic A' }), meetSender(TAB));
  await until(() => ofType(fake, 'audio/mic').length === 1, 'audio/mic');
  assert.deepEqual(ofType(fake, 'audio/mic')[0].payload, { sending: true, label: 'Mic A' });
  await turnOff(fake);
});

test('mic state given before the turn on goes into audio/start', async () => {
  const { fake } = setup();
  await fake.dispatch(sw('mic/state', { sending: true, label: 'Mic A' }), meetSender(TAB));
  await menuStream(fake, { tabId: TAB, streamId: STREAM });
  await turnOn(fake);
  await until(() => ofType(fake, 'audio/start').length === 1, 'audio/start');
  assert.deepEqual(ofType(fake, 'audio/start')[0].payload.mic, { sending: true, label: 'Mic A' });
});

test('mic/permission granted sends the last audio/mic again; denied does nothing', async () => {
  const { fake } = setup();
  await menuStream(fake, { tabId: TAB, streamId: STREAM });
  await fake.dispatch(sw('mic/state', { sending: true, label: 'Mic A' }), meetSender(TAB));
  await turnOn(fake);
  await until(() => ofType(fake, 'audio/start').length === 1, 'audio/start');
  await fake.dispatch(sw('mic/permission', { state: 'denied' }), extPageSender('mic'));
  await settle();
  assert.equal(ofType(fake, 'audio/mic').length, 0);
  await fake.dispatch(sw('mic/permission', { state: 'granted' }), extPageSender('mic'));
  await until(() => ofType(fake, 'audio/mic').length === 1, 'audio/mic again');
  assert.deepEqual(ofType(fake, 'audio/mic')[0].payload, { sending: true, label: 'Mic A' });
  await turnOff(fake);
});

test('a turn on in another tab: the old call stops, the new one starts', async () => {
  const { BC, fake } = setup();
  await menuStream(fake, { tabId: TAB, streamId: STREAM });
  await turnOn(fake);
  await until(() => ofType(fake, 'audio/start').length === 1, 'first audio/start');
  const firstCall = (await BC.session.get()).callId;
  await menuStream(fake, { tabId: 9, streamId: 'stream-2' });
  await turnOn(fake, 9, 'p9');
  await until(() => ofType(fake, 'audio/start').length === 2, 'second audio/start');
  assert.equal(ofType(fake, 'audio/stop').length, 1);
  assert.notEqual(ofType(fake, 'audio/start')[1].payload.callId, firstCall);
  assert.equal(ofType(fake, 'audio/start')[1].payload.lead.streamId, 'stream-2');
  await turnOff(fake);
});

test('stream id from a Meet tab is refused; device source only in test mode', async () => {
  const { fake } = setup();
  const fromMeet = await fake.dispatch(sw('audio/stream-id', { tabId: TAB, streamId: STREAM }), meetSender(TAB));
  assert.equal(fromMeet.ok, false);
  const device = await menuStream(fake, { tabId: TAB, source: 'device' });
  assert.equal(device.ok, false);
  assert.match(device.error, /test mode/);
});

test('a wake-up with the hidden page open and no session: the page is closed', async () => {
  const { fake } = setup({ offscreenOpen: true });
  await until(() => fake.offscreenState.open === false, 'page closed');
  assert.ok(fake.calls.some((c) => c.api === 'offscreen.closeDocument'));
});

test('a wake-up with a session and no hidden page: stop with error', async () => {
  const session = {
    state: 'on',
    callId: 'call-old',
    startedAt: Date.now(),
    tabId: TAB,
    pageId: 'p1',
  };
  const { BC, fake } = setup({ session: { session } });
  await until(async () => (await BC.session.get()).state === 'off', 'session off');
  assert.deepEqual(BC.session.publicState(), { state: 'off', stopReason: 'error' });
  assert.equal(tabStatuses(fake).at(-1).error, 'other');
});

test('devAudioOff: turn on and turn off do not touch recording or the session', async () => {
  const { BC, fake } = setup({ local: { assemblyaiKey: undefined, devAudioOff: true } });
  await turnOn(fake);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(BC.session.publicState().state, 'on');
  assert.equal(toOffscreen(fake).length, 0);
  assert.equal(fake.calls.filter((c) => c.api === 'offscreen.createDocument').length, 0);
  await turnOff(fake);
  assert.equal(BC.session.publicState().state, 'off');
  assert.equal(toOffscreen(fake).length, 0);
});
