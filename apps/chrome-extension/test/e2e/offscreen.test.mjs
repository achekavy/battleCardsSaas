// Task 5: the hidden page (offscreen document): sound, two tracks, status, usage (PRD 2, "Скрытая страница").
// Runs against the fake AssemblyAI (test/helpers/fake-assemblyai.mjs). Steps run in order on one browser:
// each starts from the state the previous one left, and each call ends with audio/stop.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { launch, sleep } from './harness.mjs';
import { startFakeAssemblyAI } from '../helpers/fake-assemblyai.mjs';

const MIC_LABEL = 'Fake Audio Input 1';
const TERMS = ['Mindbox', 'Smartico', 'Optimove'];

async function waitFor(fn, timeoutMs, what) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(100);
  }
}

describe('hidden page: audio, tracks, status, usage', () => {
  let b;
  let srv;
  let engine;

  // Calls a message handler in the hidden page, from the service worker as the real caller does.
  const toOffscreen = (type, payload) =>
    b.evalSW(`chrome.runtime.sendMessage(${JSON.stringify({ to: 'offscreen', type, payload })})`);
  // Everything the hidden page sent to the service worker so far (TranscriptSegment, TranscriberStatus, ...).
  const sent = (type) => b.evalSW(`globalThis.__sent.filter((m) => m.type === ${JSON.stringify(type)}).map((m) => m.payload)`);
  const lastStatus = async () => (await sent('TranscriberStatus')).at(-1) ?? null;
  const startCall = (callId, { lead = { kind: 'device' }, mic = { sending: false, label: '' } } = {}) =>
    toOffscreen('audio/start', { callId, lead, mic, engine });
  const waitStatus = (pred, what, timeoutMs = 8000) =>
    waitFor(async () => {
      const st = await lastStatus();
      return st && pred(st) ? st : null;
    }, timeoutMs, what);

  before(async () => {
    srv = await startFakeAssemblyAI();
    engine = {
      name: 'assemblyai',
      url: srv.url,
      tokenUrl: srv.tokenUrl,
      model: 'assemblyai-stt-3-7-realtime',
      mode: 'min_latency',
      maxSessionSeconds: 7500,
      apiKey: 'test-key',
      terms: TERMS,
    };
    b = await launch({ fakeMediaUi: true });
    await b.setTestMode(true); // the diagnostic log keeps entries only in test mode: the checks below read it
    await b.evalSW(`(() => {
      globalThis.__sent = [];
      chrome.runtime.onMessage.addListener((m) => {
        if (m && m.to === 'sw') globalThis.__sent.push({ type: m.type, payload: m.payload });
      });
      return chrome.offscreen.createDocument({
        url: 'offscreen/offscreen.html',
        reasons: ['USER_MEDIA', 'AUDIO_PLAYBACK'],
        justification: 'BC assistant: call audio',
      });
    })()`);
  });

  after(async () => {
    if (b) await b.close();
    if (srv) await srv.stop();
  });

  test('a call starts: two sessions with their own tokens, the key is not in the address', async () => {
    const r = await startCall('call-1', { mic: { sending: true, label: MIC_LABEL } });
    assert.equal(r.ok, true, JSON.stringify(r));

    await waitFor(() => srv.connections.length === 2 && srv.connections.every((c) => c.audioBytes > 0), 8000, 'two live sessions');
    await waitStatus((st) => st.state === 'live', 'status live');

    const [lead, rep] = srv.connections;
    assert.notEqual(lead.query.token, rep.query.token, 'each session has its own token');
    assert.ok(srv.tokens.includes(lead.query.token) && srv.tokens.includes(rep.query.token));
    assert.equal(lead.query.speech_model, 'assemblyai-stt-3-7-realtime');
    assert.equal(lead.query.sample_rate, '16000');
    assert.equal(lead.query.encoding, 'pcm_s16le');
    assert.equal(lead.query.mode, 'min_latency');
    assert.deepEqual(JSON.parse(lead.query.keyterms_prompt), TERMS);
    assert.ok(!JSON.stringify(srv.connections).includes('test-key'), 'the key reached the session');
  });

  test('sound flows: 1600-byte frames, about 32 000 bytes a second per track', async () => {
    const before = srv.connections.map((c) => c.audioBytes);
    const t0 = Date.now();
    await sleep(2000);
    const seconds = (Date.now() - t0) / 1000;
    srv.connections.forEach((c, i) => {
      const rate = (c.audioBytes - before[i]) / seconds;
      assert.ok(rate > 32000 * 0.85 && rate < 32000 * 1.15, `track ${i}: ${Math.round(rate)} bytes/s`);
    });
    for (const c of srv.connections) assert.ok(c.chunks.every((n) => n === 1600), `frame sizes: ${[...new Set(c.chunks)]}`);
  });

  test('text: drafts and the final phrase reach the service worker, each with its track', async () => {
    srv.say(0, 'Optimove is cheaper');
    srv.say(1, 'Smartico is here');
    await waitFor(async () => (await sent('TranscriptSegment')).filter((s) => s.isFinal).length >= 2, 5000, 'two final segments');

    const segments = await sent('TranscriptSegment');
    const leadFinal = segments.find((s) => s.track === 'lead' && s.isFinal);
    const repFinal = segments.find((s) => s.track === 'rep' && s.isFinal);
    assert.equal(leadFinal.text, 'Optimove is cheaper');
    assert.equal(repFinal.text, 'Smartico is here');
    assert.equal(leadFinal.engine, 'assemblyai');
    assert.ok(segments.some((s) => s.track === 'lead' && !s.isFinal), 'no draft for the lead');

    const ends = await sent('UtteranceEnd');
    assert.ok(ends.some((e) => e.track === 'lead') && ends.some((e) => e.track === 'rep'), 'an UtteranceEnd per phrase');
  });

  test('the manager stops speaking: his session closes; he speaks again: a new session with a new token', async () => {
    const r1 = await toOffscreen('audio/mic', { sending: false, label: '' });
    assert.equal(r1.ok, true);
    await waitFor(() => srv.connections[1].closed, 5000, 'the manager session closed');
    assert.equal(srv.connections[1].terminated, true, 'the manager session got Terminate');
    await waitStatus((st) => st.state === 'live', 'status live with the microphone off');
    assert.equal(srv.connections.length, 2);

    const r2 = await toOffscreen('audio/mic', { sending: true, label: MIC_LABEL });
    assert.equal(r2.ok, true);
    await waitFor(() => srv.connections.length === 3 && srv.connections[2].audioBytes > 0, 8000, 'a new manager session');
    assert.equal(srv.tokens.length, 3, 'the new session got a new token');
    await waitStatus((st) => st.state === 'live', 'status live with the microphone back');
  });

  test('connection drops: reconnecting while the engine refuses, live again after it recovers', async () => {
    srv.refuse(true);
    srv.dropAll();
    await waitStatus((st) => st.state === 'reconnecting', 'status reconnecting', 6000);

    srv.refuse(false);
    await waitStatus((st) => st.state === 'live', 'status live after the reconnect', 12000);
  });

  test('the call ends: both sessions get Terminate, the answer has a usage record per track', async () => {
    const open = srv.connections.filter((c) => !c.closed);
    assert.equal(open.length, 2, 'the lead and the manager sessions are open before the stop');
    const count = srv.connections.length;
    const r = await toOffscreen('audio/stop', {});
    assert.equal(r.ok, true);
    assert.equal(r.usage.length, 2, JSON.stringify(r.usage));
    assert.deepEqual(r.usage.map((u) => u.track).sort(), ['lead', 'rep']);
    for (const u of r.usage) {
      assert.equal(u.engine, 'assemblyai');
      assert.equal(u.callId, 'call-1');
      assert.ok(u.audioSeconds > 0, `${u.track}: ${u.audioSeconds}`);
    }
    await waitFor(() => open.every((c) => c.terminated && c.closed), 5000, 'both sessions terminated');
    assert.equal(srv.connections.length, count, 'a session opened while the call ended');
    const usage = await sent('UsageRecord');
    assert.ok(usage.length >= 2, 'UsageRecord went to the service worker');
  });

  test('no funds: the session gets the error, nothing reconnects', async () => {
    srv.errorNext({ code: 1008, text: 'Unauthorized Connection: Insufficient funds' });
    const r = await startCall('call-2');
    assert.equal(r.ok, true);
    await waitStatus((st) => st.state === 'error' && st.error === 'no_funds', 'status error no_funds');
    const count = srv.connections.length;
    await sleep(1500);
    assert.equal(srv.connections.length, count, 'a new session after no_funds');
    assert.equal((await toOffscreen('audio/stop', {})).ok, true);
  });

  test('bad key: the token request is refused, the status says bad_key and no session opens', async () => {
    srv.tokenErrorNext(404);
    const count = srv.connections.length;
    const r = await startCall('call-3');
    assert.equal(r.ok, true);
    await waitStatus((st) => st.state === 'error' && st.error === 'bad_key', 'status error bad_key');
    await sleep(1500);
    assert.equal(srv.connections.length, count, 'a session opened after bad_key');
    assert.equal((await toOffscreen('audio/stop', {})).ok, true);
  });

  test('nothing secret reaches the log, the console or the errors', async () => {
    await b.evalSW('BC.diagLog.flush()');
    const log = JSON.stringify(await b.diagLog());
    assert.ok(log.includes('track/state'), 'the log has no track records');
    assert.ok(!log.includes('test-key'), 'the key is in the log');
    for (const token of srv.tokens) assert.ok(!log.includes(token), `token ${token} is in the log`);
    assert.ok(!JSON.stringify(b.problems).includes('test-key'));
    assert.deepEqual(b.problems, []);
  });
});
