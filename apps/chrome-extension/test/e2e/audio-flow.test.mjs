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
  const transcript = (tab = meet) => tab.evalIso('BC.controller.transcript()');
  const firstPhrase = 'First synthetic utterance';
  const nextPhrase = 'Second synthetic utterance';
  const deliverToPage = (tabId, route) => b.evalSW(`chrome.tabs.sendMessage(${tabId}, {
    to: 'page', type: 'transcript/segment', payload: ${JSON.stringify({
      ...route,
      segment: {
        track: 'rep', text: 'Unrelated synthetic utterance', isFinal: true,
        startMs: 0, endMs: 100, receivedAt: 120, engine: 'assemblyai',
      },
    })},
  }, { frameId: 0 }).then(() => true)`);

  const session = () => b.evalSW('BC.session.get()');
  const transcriber = () => b.evalSW("chrome.storage.session.get('transcriber').then((r) => r.transcriber ?? null)");
  const hiddenPageOpen = () =>
    b.evalSW("chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] }).then((c) => c.length > 0)");
  const testMode = () => b.evalSW("chrome.storage.local.get('testMode').then((r) => r.testMode)");
  const configureEngine = () => b.evalSW(`(() => {
    BC.config.ASSEMBLYAI_URL = ${JSON.stringify(srv.url)};
    BC.config.ASSEMBLYAI_TOKEN_URL = ${JSON.stringify(srv.tokenUrl)};
    return chrome.storage.local.set({ assemblyaiKey: '${KEY}' });
  })()`);

  // The menu's part of Turn on: the test microphone as the tab's sound, sent before the session starts.
  async function turnOnCall({ normalMode = false } = {}) {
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
    // The synthetic source must be registered in test mode. The session itself starts in ordinary mode.
    if (normalMode) await b.setTestMode(false);
    return b.turnOn(meet);
  }

  before(async () => {
    srv = await startFakeAssemblyAI();
    b = await launch({ audio: true });
    await b.setTestMode(true);
    // The engine's addresses point at the fake (tests replace them through evalSW), the key is a test key.
    await configureEngine();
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

  test('ordinary turn on: two audio tracks go live and the first utterance reaches only its Meet tab', async () => {
    const other = await b.openMeet();
    await turnOnCall({ normalMode: true });
    assert.equal(await testMode(), false);
    await waitFor(() => srv.connections[0]?.audioBytes > 0, 10000, 'lead audio');
    srv.say(0, firstPhrase);
    const [first] = await waitFor(async () => {
      const history = await transcript();
      return history.some((r) => r.text === firstPhrase) && history;
    }, 10000, 'first utterance in the Meet content script');
    assert.deepEqual(await transcript(), [{ id: 1, track: 'lead', at: first.at, text: firstPhrase }]);
    assert.deepEqual(await transcript(other), []);
    assert.ok(!(await meet.pip()).text.includes(firstPhrase), 'the PiP does not render transcription yet');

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
    assert.equal(Object.hasOwn(seg, 'callId'), false);
    await waitFor(async () => (await transcript()).some((r) => r.text === seg.text), 5000, 'second utterance');
  });

  test('the same call keeps history after presentation changes, PiP closes and the worker stops', async () => {
    const { callId } = await session();
    const original = await transcript();
    const setMode = (on) => b.evalSW(`BC.session.setPresentation(${JSON.stringify({ on, callId })})`);
    assert.equal((await setMode(true)).presentation, true);
    await waitFor(async () => (await meet.pip()).text?.includes('Presentation mode'), 5000, 'presentation enabled in PiP');
    assert.deepEqual(await transcript(), original);
    await setMode(false);
    await waitFor(async () => !(await meet.pip()).text?.includes('Presentation mode'), 5000, 'presentation disabled in PiP');

    await meet.evalMain('documentPictureInPicture.window.close()');
    await waitFor(async () => !(await meet.pip()).open, 5000, 'PiP closed');
    await b.stopWorker();
    // Nothing queries the worker before the next offscreen event wakes it.
    srv.say(0, nextPhrase);
    const history = await waitFor(async () => {
      const current = await transcript();
      return current.some((r) => r.text === nextPhrase) && current;
    }, 10000, 'utterance after worker wakeup');
    assert.deepEqual(history.slice(0, -1), original);
    assert.equal(history.at(-1).id, original.at(-1).id + 1);
    assert.equal((await session()).callId, callId);
    assert.equal((await meet.pip()).open, false);
    const storage = await b.evalSW('Promise.all([chrome.storage.local.get(), chrome.storage.session.get()])');
    for (const text of [firstPhrase, nextPhrase]) assert.ok(!JSON.stringify(storage).includes(text));
    await configureEngine();
  });

  test('the receiver ignores a different page and a past call', async () => {
    const { callId, pageId, tabId } = await session();
    const original = await transcript();
    await deliverToPage(tabId, { callId, pageId: 'another-page' });
    await deliverToPage(tabId, { callId: 'old-call', pageId });
    assert.deepEqual(await transcript(), original);
  });

  test('the Meet page reloads: sessions close within 3 s, the hidden page is gone, the call ends with call_ended', async () => {
    await meet.reload();
    await waitFor(() => srv.connections.every((c) => c.closed), 3000, 'sessions closed');
    await waitFor(async () => !(await hiddenPageOpen()), 3000, 'hidden page closed');
    const s = await session();
    assert.equal(s.state, 'off');
    assert.equal(s.stopReason, 'call_ended');
    assert.deepEqual(await transcript(), []);
  });

  test('the time limit: the test limit from the settings; the alarm stops the call with time_limit', async () => {
    await b.setTestMode(true);
    await b.evalSW('chrome.storage.local.set({ testSessionLimitMs: 30000 })');
    await turnOnCall();
    await waitFor(async () => (await transcriber())?.state === 'live', 10000, 'status live');
    const { startedAt, tabId, callId, pageId } = await session();
    srv.say(srv.connections.length - 2, 'Utterance before the limit');
    await waitFor(async () => (await transcript()).some((r) => r.text === 'Utterance before the limit'), 5000, 'utterance before the limit');
    // The alarm's own time is not waited for: the test fires it (as the design allows).
    const scheduled = await b.evalSW("chrome.alarms.get('bc-session-limit').then((a) => a ? a.scheduledTime : null)");
    assert.ok(Math.abs(scheduled - (startedAt + 30000)) < 1000, `alarm at ${scheduled}, started ${startedAt}`);

    // A repeated Turn on has a successful reply in flight when the limit stops this call.
    await meet.evalIso(`(() => {
      const originalSend = chrome.runtime.sendMessage;
      const received = Promise.withResolvers();
      const release = Promise.withResolvers();
      globalThis.__startReply = { received: received.promise, release: release.resolve };
      chrome.runtime.sendMessage = function (message) {
        const response = originalSend.call(this, message);
        if (message.type !== 'session/start') return response;
        chrome.runtime.sendMessage = originalSend;
        return response.then(async (state) => {
          received.resolve(state);
          await release.promise;
          return state;
        }, received.reject);
      };
    })()`);
    const delayed = b.evalSW(`chrome.tabs.sendMessage(${tabId}, {
      to: 'page', type: 'session/turn-on', payload: {},
    }, { frameId: 0 })`);
    try {
      assert.equal((await meet.evalIso('__startReply.received')).callId, callId);
      await b.evalSW("BC.audioControl.onAlarm({ name: 'bc-session-limit' })");
      await waitFor(async () => (await session()).state === 'off', 5000, 'session off');
      assert.equal((await session()).stopReason, 'time_limit');
      await waitFor(async () => !(await hiddenPageOpen()), 5000, 'hidden page closed');
      await waitFor(async () => (await transcript()).length === 0, 5000, 'history cleared');
    } finally {
      await meet.evalIso('__startReply.release()');
    }
    assert.equal((await delayed).ok, false);
    await deliverToPage(tabId, { callId, pageId });
    assert.deepEqual(await transcript(), []);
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
