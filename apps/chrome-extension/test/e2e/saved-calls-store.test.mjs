// Saved calls in real Chrome: the IndexedDB store (task 4), its session and message wiring (task 5),
// and the whole path from the fake AssemblyAI to the store. docs/design/saved-transcripts.md.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { launch, sleep } from './harness.mjs';
import { startFakeAssemblyAI } from '../helpers/fake-assemblyai.mjs';

let b;

const call = (callId, overrides = {}) => ({ callId, startedAt: 1000, meetCode: 'abc-defg-hij', ...overrides });
const segment = (track, startMs, text, overrides = {}) => ({ callId: 'unused', track, startMs, endMs: startMs + 10, text, isFinal: true, ...overrides });
const evalStore = (expression) => b.evalSW(expression);
const getCall = (callId) => evalStore(`BC.callStore.get(${JSON.stringify(callId)})`);
const sessionNow = () => evalStore('BC.session.get()');

async function waitFor(fn, timeoutMs, what) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > timeoutMs) throw new Error(`timeout: ${what}`);
    await sleep(100);
  }
}

// The menu's Turn off: session/stop from the menu page, as pages/popup.js sends it.
async function turnOffFromMenu() {
  const menu = await b.openExtPage('pages/popup.html', { newWindow: true });
  try {
    const r = await menu.eval("chrome.runtime.sendMessage({ to: 'sw', type: 'session/stop', payload: { reason: 'user' } })");
    assert.equal(r.state, "off", JSON.stringify(r)); // the answer is the SessionState after the stop
  } finally {
    await menu.close();
  }
}

// Waits until the call is closed in the store (the session's listener closes it without waiting).
async function closedCall(callId) {
  try {
    return await waitFor(async () => { const r = await getCall(callId); return r?.call.status === 'closed' && r; }, 5000, `call ${callId} closed`);
  } catch (e) {
    e.message += ` (session ${JSON.stringify(await sessionNow())}, call ${JSON.stringify((await getCall(callId))?.call)})`;
    throw e;
  }
}

describe('call store and its session wiring', () => {
before(async () => { b = await launch({ picker: null }); });
after(async () => { if (b) await b.close(); });

test('call store persists, filters, orders, sweeps and recovers IndexedDB writes', async () => {
  await evalStore("chrome.storage.local.set({ saveTranscripts: true }); BC.callStore.removeAll()");

  // begin, three phrases, end, list and chronological get order
  await evalStore("BC.callStore.begin({callId:'basic',startedAt:1000,meetCode:null})");
  for (const [at, text] of [[300, 'third'], [100, 'first'], [200, 'second']]) {
    await evalStore(`BC.callStore.addPhrase('basic', ${JSON.stringify(segment('lead', at, text))})`);
  }
  await evalStore("BC.callStore.end({callId:'basic',stopReason:'call_ended',endedAt:500})");
  let rows = await evalStore("BC.callStore.list()");
  assert.equal(rows.find((x) => x.callId === 'basic').phraseCount, 3);
  let result = await evalStore("BC.callStore.get('basic')");
  assert.deepEqual(result.phrases.map((p) => p.text), ['first', 'second', 'third']);

  // drafts, whitespace and unknown call are dropped
  await evalStore("BC.callStore.begin({callId:'filter',startedAt:1000})");
  assert.equal(await evalStore(`BC.callStore.addPhrase('filter', ${JSON.stringify(segment('lead', 1, 'draft', { isFinal: false }))})`), false);
  assert.equal(await evalStore(`BC.callStore.addPhrase('filter', ${JSON.stringify(segment('lead', 2, '   '))})`), false);
  assert.equal(await evalStore(`BC.callStore.addPhrase('missing', ${JSON.stringify(segment('lead', 3, 'orphan'))})`), false);
  await evalStore(`BC.callStore.end({callId:'filter',stopReason:'call_ended',endedAt:${Date.now()}})`);
  assert.equal((await evalStore("BC.callStore.get('filter')")).call.phraseCount, 0);

  // sequence follows arrival; get sorts by time across tracks
  await evalStore("BC.callStore.begin({callId:'tracks',startedAt:1000})");
  for (const [track, at, text] of [['rep', 300, 'late'], ['lead', 100, 'early'], ['rep', 200, 'middle']]) {
    await evalStore(`BC.callStore.addPhrase('tracks', ${JSON.stringify(segment(track, at, text))})`);
  }
  await evalStore("BC.callStore.end({callId:'tracks',stopReason:'call_ended',endedAt:900})");
  result = await evalStore("BC.callStore.get('tracks')");
  assert.deepEqual(result.phrases.map((p) => p.seq), [2, 3, 1]);
  assert.deepEqual(result.phrases.map((p) => p.text), ['early', 'middle', 'late']);

  // late final after end adds text but leaves the close timestamp intact
  await evalStore(`BC.callStore.addPhrase('tracks', ${JSON.stringify(segment('lead', 400, 'late arrival'))})`);
  result = await evalStore("BC.callStore.get('tracks')");
  assert.equal(result.call.endedAt, 900);
  assert.equal(result.call.phraseCount, 4);

  // toggle prevents new calls and phrases while retaining prior text
  await evalStore("chrome.storage.local.set({saveTranscripts:false}); BC.callStore.begin({callId:'disabled',startedAt:1})");
  assert.equal(await evalStore("BC.callStore.get('disabled')"), null);
  await evalStore("chrome.storage.local.set({saveTranscripts:true}); BC.callStore.begin({callId:'toggle',startedAt:1})");
  await evalStore(`BC.callStore.addPhrase('toggle', ${JSON.stringify(segment('lead', 10, 'kept'))})`);
  await evalStore("chrome.storage.local.set({saveTranscripts:false})");
  await evalStore(`BC.callStore.addPhrase('toggle', ${JSON.stringify(segment('lead', 20, 'dropped'))})`);
  assert.equal((await evalStore("BC.callStore.get('toggle')")).call.phraseCount, 1);
  await evalStore("chrome.storage.local.set({saveTranscripts:true})");

  // interrupted close, empty call removal, empty grace period
  await evalStore("BC.callStore.begin({callId:'interrupted',startedAt:1})");
  await evalStore(`BC.callStore.addPhrase('interrupted', ${JSON.stringify(segment('lead', 77, 'last'))})`);
  await evalStore("BC.callStore.begin({callId:'empty-open',startedAt:1})");
  await evalStore("BC.callStore.begin({callId:'empty-closed',startedAt:1}); BC.callStore.end({callId:'empty-closed',stopReason:'call_ended',endedAt:1000})");
  await evalStore("BC.callStore.begin({callId:'empty-expired',startedAt:1}); BC.callStore.end({callId:'empty-expired',stopReason:'call_ended',endedAt:1000})");
  rows = await evalStore("BC.callStore.list({now:62001})");
  result = await evalStore("BC.callStore.get('interrupted')");
  // lastPhraseAt is the END of the last phrase (endMs = startMs + 10), and an interrupted call ends there.
  assert.equal(result.call.status, 'closed'); assert.equal(result.call.stopReason, 'interrupted'); assert.equal(result.call.endedAt, 87);
  assert.equal(result.call.lastPhraseAt, 87);
  assert.deepEqual(Object.keys(result.phrases[0]).sort(), ['at', 'callId', 'seq', 'text', 'track'], 'SavedPhrase has exactly its contract fields');
  assert.equal(await evalStore("BC.callStore.get('empty-open')"), null);
  assert.equal(await evalStore("BC.callStore.get('empty-expired')"), null);
  assert.ok(rows.every((x) => x.callId !== 'empty-closed'));

  // current session survives sweep and cannot be removed; removeAll deletes only closed calls and phrases
  await evalStore("BC.callStore.begin({callId:'active',startedAt:1})");
  await evalStore(`BC.callStore.addPhrase('active', ${JSON.stringify(segment('rep', 1, 'active phrase'))})`);
  const protection = await evalStore("(() => { const old=BC.session.get; BC.session.get=async()=>({state:'on',callId:'active'}); return BC.callStore.list().then(async()=>({call:await BC.callStore.get('active'),remove:await BC.callStore.remove('active'),deleted:await BC.callStore.removeAll()})).finally(()=>BC.session.get=old); })()");
  assert.equal(protection.call.call.status, 'open'); assert.equal(protection.remove, 'in_progress');
  assert.ok((await evalStore("BC.callStore.get('active')")).call);
  assert.equal(await evalStore("BC.callStore.remove('basic')"), true);
  assert.equal(await evalStore("BC.callStore.get('basic')"), null);

  // many serialized writes have exact byte/count/sequence totals
  await evalStore("BC.callStore.begin({callId:'bulk',startedAt:1})");
  for (let i = 1; i <= 200; i++) await evalStore(`BC.callStore.addPhrase('bulk', ${JSON.stringify(segment(i % 2 ? 'lead' : 'rep', i, `phrase ${i}`))})`);
  result = await evalStore("BC.callStore.get('bulk')");
  assert.equal(result.call.phraseCount, 200);
  assert.equal(result.call.bytes, result.phrases.reduce((sum, p) => sum + new TextEncoder().encode(p.text).length, 0));
  assert.deepEqual(result.phrases.map((p) => p.seq).sort((x, y) => x - y), Array.from({ length: 200 }, (_, i) => i + 1));

  // reopening after worker sleep must preserve data and continue sequence
  await evalStore("BC.callStore.end({callId:'bulk',stopReason:'call_ended',endedAt:999})");
  await evalStore("BC.callStore._closeForTest()");
  await evalStore(`BC.callStore.addPhrase('bulk', ${JSON.stringify(segment('lead', 300, 'after reopen'))})`);
  result = await evalStore("BC.callStore.get('bulk')");
  assert.equal(result.call.phraseCount, 201);
  assert.equal(result.phrases.filter((p) => p.seq === 201).length, 1);
});

test('turning on creates an open call with the Meet code; Turn off, closed tab and limit close it with their reasons', async () => {
  await evalStore("chrome.storage.local.set({ saveTranscripts: true }).then(() => BC.callStore.removeAll())");

  // Turn on, then Turn off from the menu
  let meet = await b.openMeet();
  await b.turnOn(meet);
  const { callId } = await sessionNow();
  let saved = await waitFor(() => getCall(callId), 5000, 'saved call created on turn on');
  assert.equal(saved.call.status, 'open');
  assert.equal(saved.call.meetCode, 'abc-defg-hij');
  assert.equal(saved.call.startedAt, (await sessionNow()).startedAt);
  await evalStore(`BC.callStore.addPhrase(${JSON.stringify(callId)}, ${JSON.stringify(segment('lead', Date.now(), 'hello there'))})`);
  await turnOffFromMenu();
  saved = await closedCall(callId);
  assert.equal(saved.call.stopReason, 'user');
  assert.equal(typeof saved.call.endedAt, 'number');
  assert.equal(saved.phrases.length, 1);

  // The Meet tab is closed: call_ended
  await b.turnOn(meet);
  const closedTabCall = (await sessionNow()).callId;
  await waitFor(() => getCall(closedTabCall), 5000, 'second call created');
  await evalStore(`BC.callStore.addPhrase(${JSON.stringify(closedTabCall)}, ${JSON.stringify(segment('rep', Date.now(), 'bye'))})`);
  await evalStore(`chrome.tabs.remove(${await meet.tabId()})`);
  assert.equal((await closedCall(closedTabCall)).call.stopReason, 'call_ended');

  // The time limit fires: time_limit
  meet = await b.openMeet();
  await b.turnOn(meet);
  const limitCall = (await sessionNow()).callId;
  await waitFor(() => getCall(limitCall), 5000, 'third call created');
  await evalStore(`BC.callStore.addPhrase(${JSON.stringify(limitCall)}, ${JSON.stringify(segment('lead', Date.now(), 'time is up'))})`);
  await evalStore("BC.audioControl.onAlarm({ name: 'bc-session-limit' })");
  assert.equal((await closedCall(limitCall)).call.stopReason, 'time_limit');
});

test('the list read right while the call is turned off: the call closes with its own reason, not as interrupted', async () => {
  await evalStore("chrome.storage.local.set({ saveTranscripts: true }).then(() => BC.callStore.removeAll())");
  const meet = await b.openMeet();
  await b.turnOn(meet);
  const { callId } = await sessionNow();
  await waitFor(() => getCall(callId), 5000, 'call created');
  await evalStore(`BC.callStore.addPhrase(${JSON.stringify(callId)}, ${JSON.stringify(segment('lead', 1000, 'said once', { endMs: 2000 }))})`);
  const listed = await evalStore("Promise.all([BC.session.stop('user'), BC.callStore.list()]).then(([, calls]) => calls)");
  const row = listed.find((c) => c.callId === callId);
  assert.equal(row.status, 'closed');
  assert.equal(row.stopReason, 'user');
  assert.notEqual(row.endedAt, 2000, 'ended when turned off, not at the end of the last phrase');
});

test('quick off and on: two calls; late words of the old call stay with it', async () => {
  await evalStore("chrome.storage.local.set({ saveTranscripts: true }).then(() => BC.callStore.removeAll())");
  const meet = await b.openMeet();
  await b.turnOn(meet);
  const first = (await sessionNow()).callId;
  await waitFor(() => getCall(first), 5000, 'first call created');
  await evalStore(`BC.callStore.addPhrase(${JSON.stringify(first)}, ${JSON.stringify(segment('lead', 100, 'before off'))})`);
  await turnOffFromMenu();
  await b.turnOn(meet);
  const second = (await sessionNow()).callId;
  assert.notEqual(second, first);
  await waitFor(() => getCall(second), 5000, 'second call created');
  // The old call's last words arrive after the new call is on (the hidden page sends them with the old callId).
  await evalStore(`BC.callStore.addPhrase(${JSON.stringify(first)}, ${JSON.stringify(segment('rep', 200, 'late words'))})`);
  await evalStore(`BC.callStore.addPhrase(${JSON.stringify(second)}, ${JSON.stringify(segment('lead', 300, 'new call'))})`);
  const old = await getCall(first);
  const now = await getCall(second);
  assert.deepEqual(old.phrases.map((p) => p.text), ['before off', 'late words']);
  assert.equal(old.call.status, 'closed');
  assert.deepEqual(now.phrases.map((p) => p.text), ['new call']);
  assert.equal(now.call.status, 'open');
  const listed = await evalStore('BC.callStore.list()');
  assert.deepEqual(listed.map((c) => c.callId).sort(), [first, second].sort());
  assert.equal(listed.find((c) => c.callId === second).status, 'open', 'the call in progress is not closed by the sweep');
  await turnOffFromMenu();
  await closedCall(second);
});

test('saving turned off: turning on writes no call and no phrases', async () => {
  await evalStore("chrome.storage.local.set({ saveTranscripts: false }).then(() => BC.callStore.removeAll())");
  const meet = await b.openMeet();
  await b.turnOn(meet);
  const callId = (await sessionNow()).callId;
  assert.equal(await evalStore(`BC.callStore.addPhrase(${JSON.stringify(callId)}, ${JSON.stringify(segment('lead', 1, 'not saved'))})`), false);
  await turnOffFromMenu();
  await sleep(300); // the session listener's begin/end would have run by now
  assert.equal(await getCall(callId), null);
  assert.deepEqual(await evalStore('BC.callStore.list()'), []);
  await evalStore('chrome.storage.local.set({ saveTranscripts: true })');
});
});

// The real chain: the fake Meet call and the fake AssemblyAI, the hidden page, router, store.
describe('the whole path: both tracks from the fake AssemblyAI to the store, across a stopped service worker', () => {
  let srv;
  let meet;

  before(async () => {
    srv = await startFakeAssemblyAI();
    b = await launch({ audio: true });
    await b.setTestMode(true); // the log keeps entries only in test mode: the check below must see them
    await b.evalSW(`(() => {
      BC.config.ASSEMBLYAI_URL = ${JSON.stringify(srv.url)};
      BC.config.ASSEMBLYAI_TOKEN_URL = ${JSON.stringify(srv.tokenUrl)};
      return chrome.storage.local.set({ assemblyaiKey: 'test-key', saveTranscripts: true });
    })()`);
    meet = await b.openMeet();
    await waitFor(() => meet.evalMain(`(window.__pcs || []).some((pc) => pc.connectionState === 'connected')`), 10000, 'fake Meet call connected');
  });

  after(async () => {
    if (b) await b.close();
    if (srv) await srv.stop();
  });

  test('three finals on both tracks are saved once each, with their tracks; drafts are not saved', async () => {
    // The menu's part of Turn on: the test microphone as the tab's sound, then turn on.
    const menu = await b.openExtPage('pages/popup.html', { newWindow: true });
    try {
      const r = await menu.eval(`chrome.runtime.sendMessage({ to: 'sw', type: 'audio/stream-id', payload: { tabId: ${await meet.tabId()}, source: 'device' } })`);
      assert.equal(r.ok, true, JSON.stringify(r));
    } finally {
      await menu.close();
    }
    await b.turnOn(meet);
    await waitFor(() => srv.connections.length === 2 && srv.connections.every((c) => c.audioBytes > 0), 10000, 'two live sessions');
    const { callId } = await sessionNow();
    const phraseCount = async () => (await getCall(callId))?.call.phraseCount ?? 0;

    srv.say(0, 'We may go with another vendor'); // drafts word by word, then the final
    await waitFor(async () => (await phraseCount()) === 1, 10000, 'lead phrase saved');

    // The service worker sleeps mid-call. The next final from the hidden page wakes a NEW worker.
    await evalStore('globalThis.__beforeSleep = true');
    await b.stopServiceWorker();
    srv.say(1, 'Why would you do that');
    await waitFor(async () => (await phraseCount()) === 2, 15000, 'rep phrase saved by the woken worker');
    assert.equal(await evalStore('globalThis.__beforeSleep === undefined'), true, 'the worker really restarted');
    assert.equal((await sessionNow()).callId, callId, 'the session survived the sleep');
    const listed = await evalStore('BC.callStore.list()');
    assert.equal(listed.find((c) => c.callId === callId)?.status, 'open', 'the woken worker does not take the call for interrupted');

    srv.say(0, 'Their price is much lower');
    await waitFor(async () => (await phraseCount()) === 3, 10000, 'third phrase saved');
    await turnOffFromMenu();
    const saved = await closedCall(callId);

    assert.equal(saved.call.stopReason, 'user');
    assert.equal(saved.call.meetCode, 'abc-defg-hij');
    assert.equal(saved.call.phraseCount, 3);
    const byText = Object.fromEntries(saved.phrases.map((p) => [p.text, p.track]));
    assert.deepEqual(byText, {
      'We may go with another vendor': 'lead',
      'Why would you do that': 'rep',
      'Their price is much lower': 'lead',
    }, 'exactly the three finals, no drafts, no duplicates, right tracks');
    assert.deepEqual(saved.phrases.map((p) => p.seq).sort(), [1, 2, 3]);
    const ats = saved.phrases.map((p) => p.at);
    assert.deepEqual(ats, [...ats].sort((x, y) => x - y), 'phrases come in the order they were started');
    assert.ok(ats.every((at) => at >= saved.call.startedAt - 5000 && at <= saved.call.endedAt), 'phrase times are wall-clock times of this call');
    assert.ok(saved.call.lastPhraseAt >= Math.max(...ats));
    assert.equal(saved.call.bytes, saved.phrases.reduce((sum, p) => sum + new TextEncoder().encode(p.text).length, 0));
    // Saved calls log without text ("Журнал тестового режима"). transcript/final with text is PRD 2's own record.
    const callsLog = await waitFor(async () => {
      const entries = (await b.diagLog()).filter((e) => e.type.startsWith('calls/'));
      return entries.some((e) => e.type === 'calls/end') && entries;
    }, 3000, 'calls/end in the log');
    assert.deepEqual(callsLog.find((e) => e.type === 'calls/begin').data, { callId, meetCode: 'abc-defg-hij' });
    assert.deepEqual(callsLog.find((e) => e.type === 'calls/end').data, { callId, stopReason: 'user', phraseCount: 3 });
    assert.ok(!JSON.stringify(callsLog).match(/vendor|would you|price/), 'phrase text never reaches calls/* log records');
  });
});
