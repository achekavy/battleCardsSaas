// Task 7: the service worker starts and stops the hidden page with the session (PRD 2, "Управление записью").
// Real Chrome: the fake Meet call (its microphone becomes the second track) and the fake AssemblyAI.
// The steps share one browser: each one starts from the state the one before it left.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { launch, sleep } from './harness.mjs';
import { startFakeAssemblyAI } from '../helpers/fake-assemblyai.mjs';

const KEY = 'test-key';

async function waitFor(fn, timeoutMs, what) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > timeoutMs) throw new Error(`timeout: ${what}`);
    await sleep(100);
  }
}

describe('turn on and off: hidden page, two sessions, limit, errors', () => {
  let b;
  let srv;
  let meet;

  const session = () => b.evalSW('BC.session.get()');
  const transcriber = () => b.evalSW("chrome.storage.session.get('transcriber').then((r) => r.transcriber ?? null)");
  const hiddenPageOpen = () =>
    b.evalSW("chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] }).then((c) => c.length > 0)");

  // The menu's part of Turn on: the test microphone as the tab's sound, sent before the session starts.
  async function turnOnCall() {
    const tabId = await meet.tabId();
    const menu = await b.openExtPage('pages/popup.html', { newWindow: true });
    try {
      const r = await menu.eval(
        `chrome.runtime.sendMessage({ to: 'sw', type: 'audio/stream-id', payload: { tabId: ${tabId}, source: 'device' } })`
      );
      assert.equal(r.ok, true, JSON.stringify(r));
    } finally {
      await menu.close();
    }
    return b.turnOn(meet);
  }

  before(async () => {
    srv = await startFakeAssemblyAI();
    b = await launch({ audio: true });
    await b.setTestMode(true);
    // The engine's addresses point at the fake (tests replace them through evalSW), the key is a test key.
    await b.evalSW(`(() => {
      BC.config.ASSEMBLYAI_URL = ${JSON.stringify(srv.url)};
      BC.config.ASSEMBLYAI_TOKEN_URL = ${JSON.stringify(srv.tokenUrl)};
      return chrome.storage.local.set({ assemblyaiKey: '${KEY}' });
    })()`);
    meet = await b.openMeet();
    await waitFor(
      () => meet.evalMain(`(window.__pcs || []).some((pc) => pc.connectionState === 'connected')`),
      10000,
      'fake Meet call connected'
    );
  });

  after(async () => {
    if (b) await b.close();
    if (srv) await srv.stop();
  });

  test('turn on: two sessions, each with its own token; the status is live', async () => {
    await turnOnCall();
    await waitFor(() => srv.connections.length === 2 && srv.connections.every((c) => c.audioBytes > 0), 10000, 'two live sessions');
    await waitFor(async () => (await transcriber())?.state === 'live', 10000, 'status live');

    const [lead, rep] = srv.connections;
    assert.notEqual(lead.query.token, rep.query.token, 'each session has its own token');
    const names = await b.evalSW('BC.cardset.load().then((c) => c.competitors.map((x) => x.name))');
    assert.deepEqual(JSON.parse(lead.query.keyterms_prompt), names.filter((n) => n.length <= 50).slice(0, 100));
    assert.ok(!JSON.stringify(srv.connections).includes(KEY), 'the key reached the session');
  });

  test('speech on the tab: the phrase reaches the service worker subscribers', async () => {
    await b.evalSW(`(() => {
      globalThis.__segments = [];
      BC.transcript.subscribe((type, p) => { if (type === 'TranscriptSegment') __segments.push(p); });
      return true;
    })()`);
    srv.say(0, 'Optimove is cheaper');
    const seg = await waitFor(
      () => b.evalSW("__segments.find((s) => s.isFinal && s.track === 'lead') ?? null"),
      10000,
      'lead phrase'
    );
    assert.equal(seg.text, 'Optimove is cheaper');
    assert.equal(seg.engine, 'assemblyai');
  });

  test('the Meet page reloads: sessions close within 3 s, the hidden page is gone, the call ends with call_ended', async () => {
    await meet.reload();
    await waitFor(() => srv.connections.every((c) => c.closed), 3000, 'sessions closed');
    await waitFor(async () => !(await hiddenPageOpen()), 3000, 'hidden page closed');
    const s = await session();
    assert.equal(s.state, 'off');
    assert.equal(s.stopReason, 'call_ended');
  });

  test('the time limit: the test limit from the settings; the alarm stops the call with time_limit', async () => {
    await b.evalSW('chrome.storage.local.set({ testSessionLimitMs: 30000 })');
    await turnOnCall();
    await waitFor(async () => (await transcriber())?.state === 'live', 10000, 'status live');
    const { startedAt } = await session();
    // The alarm's own time is not waited for: the test fires it (as the design allows).
    const scheduled = await b.evalSW("chrome.alarms.get('bc-session-limit').then((a) => a ? a.scheduledTime : null)");
    assert.ok(Math.abs(scheduled - (startedAt + 30000)) < 1000, `alarm at ${scheduled}, started ${startedAt}`);
    await b.evalSW("BC.audioControl.onAlarm({ name: 'bc-session-limit' })");
    await waitFor(async () => (await session()).state === 'off', 5000, 'session off');
    assert.equal((await session()).stopReason, 'time_limit');
    await waitFor(async () => !(await hiddenPageOpen()), 5000, 'hidden page closed');
    await b.evalSW("chrome.storage.local.remove('testSessionLimitMs')");
  });

  test('the engine refuses the key: the call stops with error, the status says bad_key', async () => {
    srv.errorNext({ code: 1008, text: 'Unauthorized Connection: Invalid API key' });
    await turnOnCall();
    await waitFor(async () => (await session()).state === 'off', 10000, 'session off');
    assert.equal((await session()).stopReason, 'error');
    assert.equal((await transcriber()).error, 'bad_key');
    await waitFor(async () => !(await hiddenPageOpen()), 5000, 'hidden page closed');
  });

  test('the token request is refused: the call stops with error, bad_key', async () => {
    srv.tokenErrorNext(404);
    await turnOnCall();
    await waitFor(async () => (await session()).state === 'off', 10000, 'session off');
    assert.equal((await session()).stopReason, 'error');
    assert.equal((await transcriber()).error, 'bad_key');
  });

  test('no funds at the engine: the call stops with error, the status says no_funds', async () => {
    srv.errorNext({ code: 1008, text: 'Unauthorized Connection: Insufficient funds' });
    await turnOnCall();
    await waitFor(async () => (await session()).state === 'off', 10000, 'session off');
    assert.equal((await session()).stopReason, 'error');
    assert.equal((await transcriber()).error, 'no_funds');
  });

  test('nothing secret in the log: no key, no token; no plugin errors', async () => {
    await b.evalSW('BC.diagLog.flush()');
    const log = JSON.stringify(await b.diagLog());
    assert.ok(log.includes('audio/start') || log.includes('session/on'), 'the log has the call');
    assert.ok(!log.includes(KEY), 'the key is in the log');
    for (const token of srv.tokens) assert.ok(!log.includes(token), 'a token is in the log');
    assert.deepEqual(b.problems, []);
  });
});
