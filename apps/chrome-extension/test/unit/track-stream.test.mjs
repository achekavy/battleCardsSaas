import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadScripts, ROOT } from '../helpers/load-scripts.mjs';
import { createFakeWebSocket } from '../helpers/fake-websocket.mjs';

const BC = loadScripts([
  'extension/shared/contracts.js',
  'extension/offscreen/soniox.js',
  'extension/offscreen/track-stream.js',
]);
const { check } = BC.contracts;

const KEY = 'test-key';
const URL = 'wss://soniox.test/transcribe';
const T0 = 1_000_000;

// Soniox responses, written by hand: https://docs.soniox.com/api-reference/stt/websocket-api
const tok = (text, start_ms, end_ms, is_final = false) => ({ text, start_ms, end_ms, confidence: 0.9, is_final });
const fin = (text, start_ms, end_ms) => tok(text, start_ms, end_ms, true);
const END = { text: '<end>', is_final: true };
const res = (tokens, extra = {}) => ({ tokens, final_audio_proc_ms: 0, total_audio_proc_ms: 0, ...extra });
const errorFrame = (code, type) => ({ tokens: [], error_code: code, error_type: type, error_message: 'x' });

const chunk = () => new Int16Array(1600); // 100 ms at 16 kHz

// One track with the real Soniox engine, a fake WebSocket and mocked timers; every callback is recorded.
function setup(t, track = 'lead', overrides = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: T0 });
  const WS = createFakeWebSocket();
  const events = []; // [kind, payload] in call order
  const logs = [];
  const stream = BC.trackStream.create({
    track,
    engine: BC.soniox,
    credentials: { url: URL, apiKey: KEY },
    cfg: { model: BC.config.SONIOX_MODEL, terms: ['Optimove'], endpointDelayMs: BC.config.ENDPOINT_DELAY_MS },
    WebSocketImpl: WS,
    onSegment: (s) => events.push(['segment', s]),
    onUtteranceEnd: (u) => events.push(['end', u]),
    onStatus: (s) => events.push(['status', s]),
    onUsage: (sec) => events.push(['usage', sec]),
    log: (type, data) => logs.push([type, data]),
    ...overrides,
  });
  const ws = () => WS.instances.at(-1);
  const of = (kind) => events.filter((e) => e[0] === kind).map((e) => e[1]);
  return { stream, WS, ws, events, logs, of, tick: (ms) => t.mock.timers.tick(ms) };
}

// Lets queued microtasks (fake close events, stop() promise) run; mocked timers do not affect them.
const settle = () => new Promise((r) => setImmediate(r));

test('start() connects with the key in protocols; open sends the start message first and goes live', (t) => {
  const { stream, WS, ws, of } = setup(t);
  stream.start();
  assert.equal(WS.instances.length, 1);
  assert.equal(ws().url, URL);
  assert.deepEqual(ws().protocols, ['soniox-api-key', KEY]);
  assert.equal(stream.status().state, 'connecting');
  assert.deepEqual(of('status'), [{ state: 'connecting', since: T0 }]);

  t.mock.timers.tick(200);
  ws().open();
  assert.equal(ws().sent.length, 1);
  const start = JSON.parse(ws().sent[0]);
  assert.equal(start.model, BC.config.SONIOX_MODEL);
  assert.deepEqual(start.context, { terms: ['Optimove'] });
  assert.equal(start.max_endpoint_delay_ms, BC.config.ENDPOINT_DELAY_MS);
  assert.deepEqual(stream.status(), { state: 'live', since: T0 + 200 });
  for (const s of of('status')) assert.deepEqual(check.TranscriberStatus({ ...s, engine: 'soniox' }), []);
});

test('audio goes out only while live; audioSeconds counts only what was sent', (t) => {
  const { stream, ws, tick } = setup(t);
  stream.start();
  stream.pushAudio(chunk()); // connecting
  assert.equal(stream.audioSeconds(), 0);
  ws().open();
  stream.pushAudio(chunk());
  stream.pushAudio(chunk());
  assert.equal(ws().audioFrames.length, 2);
  assert.equal(ws().audioFrames[0].length, 1600);
  assert.equal(stream.audioSeconds(), 0.2);

  ws().fail();
  assert.equal(stream.status().state, 'reconnecting');
  stream.pushAudio(chunk()); // reconnecting: dropped, not buffered
  tick(500);
  stream.pushAudio(chunk()); // retry attempt, not open yet: dropped
  ws().open();
  assert.deepEqual(ws().audioFrames, []);
  stream.pushAudio(chunk());
  assert.equal(ws().audioFrames.length, 1);
  assert.equal(stream.audioSeconds(), 0.3);
});

test('a drop without an error frame retries after 500, 1000, 2000, 4000, 5000, 5000 ms and stays reconnecting', (t) => {
  const { stream, WS, ws, tick, of } = setup(t);
  stream.start();
  ws().open();
  ws().message(res([])); // the engine answered: the connection works
  tick(1000);
  ws().fail();
  const downSince = T0 + 1000;
  assert.deepEqual(stream.status(), { state: 'reconnecting', error: 'network', since: downSince });

  for (const delay of [500, 1000, 2000, 4000, 5000, 5000]) {
    const n = WS.instances.length;
    tick(delay - 1);
    assert.equal(WS.instances.length, n, `no attempt before ${delay} ms`);
    tick(1);
    assert.equal(WS.instances.length, n + 1, `attempt after ${delay} ms`);
    // While the attempt is in flight the track is still down: `since` keeps the start of the outage.
    assert.deepEqual(stream.status(), { state: 'reconnecting', error: 'network', since: downSince });
    ws().fail();
  }
  // One status change for the whole outage.
  assert.deepEqual(
    of('status').map((s) => s.state),
    ['connecting', 'live', 'reconnecting'],
  );
});

// Pause before the next attempt: ticks until a new socket appears.
function nextPause(WS, tick) {
  const n = WS.instances.length;
  let ms = 0;
  while (WS.instances.length === n && ms < 60_000) {
    tick(100);
    ms += 100;
  }
  return ms;
}

test('open alone does not reset the pauses; the first answer without an error does', (t) => {
  const { stream, WS, ws, tick } = setup(t);
  stream.start();
  ws().fail();
  assert.equal(nextPause(WS, tick), 500);
  ws().fail();
  assert.equal(nextPause(WS, tick), 1000);
  ws().open(); // the engine accepts the socket, then refuses: 503
  assert.equal(stream.status().state, 'live');
  ws().message(errorFrame(503, 'service_unavailable'));
  assert.equal(nextPause(WS, tick), 2000, 'still backing off');
  ws().open();
  ws().message(res([])); // a real answer
  ws().serverClose(1001);
  assert.equal(nextPause(WS, tick), 500, 'pauses start again');
});

test('an engine that accepts and refuses in a loop: `since` keeps the start of the outage', (t) => {
  const { stream, WS, ws, tick, of } = setup(t);
  stream.start();
  const pauses = [];
  for (let i = 0; i < 4; i++) {
    tick(300);
    ws().open();
    ws().message(errorFrame(503, 'service_unavailable'));
    pauses.push(nextPause(WS, tick));
  }
  assert.deepEqual(pauses, [500, 1000, 2000, 4000]);
  // Down since start(): the Meet tab can say "not hearing" after STATUS_GRACE_MS.
  const reconnecting = of('status').filter((s) => s.state === 'reconnecting');
  assert.equal(reconnecting.length, 4);
  for (const s of reconnecting) assert.deepEqual(s, { state: 'reconnecting', error: 'other', since: T0 });
});

test('connecting → reconnecting keeps `since` of the start', (t) => {
  const { stream, ws, tick } = setup(t);
  stream.start();
  tick(4000);
  ws().fail();
  assert.deepEqual(stream.status(), { state: 'reconnecting', error: 'network', since: T0 });
});

test('the WebSocket constructor rejects the key: error/bad_key, no retries, the key is not logged', (t) => {
  let attempts = 0;
  // Chrome quotes the subprotocol in its message.
  function Throwing(url, protocols) {
    attempts += 1;
    const e = new Error(`Failed to construct 'WebSocket': The subprotocol '${protocols[1]}' is invalid.`);
    e.name = 'SyntaxError';
    throw e;
  }
  const { stream, tick, logs, of } = setup(t, 'lead', { WebSocketImpl: Throwing });
  stream.start();
  assert.deepEqual(stream.status(), { state: 'error', error: 'bad_key', since: T0 });
  tick(60_000);
  assert.equal(attempts, 1);
  assert.deepEqual(of('usage'), [], 'usage timer stopped');
  assert.ok(logs.some((l) => l[0] === 'track/connect-failed'));
  for (const [type, data] of logs) assert.ok(!JSON.stringify([type, data]).includes(KEY), `${type} leaks the key`);
});

test('stop() called from onStatus("reconnecting") leaves no retry behind', async (t) => {
  let stream;
  const ctx = setup(t, 'lead', {
    onStatus: (s) => {
      if (s.state === 'reconnecting') stream.stop();
    },
  });
  stream = ctx.stream;
  stream.start();
  ctx.ws().fail();
  await stream.stop();
  ctx.tick(60_000);
  assert.equal(ctx.WS.instances.length, 1);
  assert.equal(stream.status().state, 'stopped');
});

test('stop() whose end message fails: audio pushed right after is dropped without a throw', async (t) => {
  const { stream, ws } = setup(t);
  stream.start();
  ws().open();
  ws().send = () => {
    throw new Error('send failed');
  };
  const done = stream.stop();
  assert.doesNotThrow(() => stream.pushAudio(chunk()));
  await done;
  assert.equal(stream.status().state, 'stopped');
});

test('a throwing onUsage still ends stop() in "stopped"', async (t) => {
  const { stream } = setup(t, 'lead', {
    onUsage: () => {
      throw new Error('usage failed');
    },
  });
  stream.start();
  await assert.rejects(stream.stop(), /usage failed/);
  assert.equal(stream.status().state, 'stopped');
});

test('401 right after open → error/bad_key, no retries, socket closed', (t) => {
  const { stream, WS, ws, tick, of } = setup(t);
  stream.start();
  ws().open();
  tick(50);
  ws().message(errorFrame(401, 'unauthenticated'));
  assert.deepEqual(stream.status(), { state: 'error', error: 'bad_key', since: T0 + 50 });
  assert.ok(ws().closedByClient, 'we close the socket ourselves');
  tick(60_000);
  assert.equal(WS.instances.length, 1);
  assert.deepEqual(of('segment'), []);
});

test('402 → error/no_funds without retries', (t) => {
  const { stream, WS, ws, tick } = setup(t);
  stream.start();
  ws().open();
  ws().message(errorFrame(402, 'organization_balance_exhausted'));
  ws().serverClose(1000);
  assert.deepEqual(stream.status().error, 'no_funds');
  assert.equal(stream.status().state, 'error');
  tick(60_000);
  assert.equal(WS.instances.length, 1);
});

test('503 → reconnecting/other and a retry after 500 ms', (t) => {
  const { stream, WS, ws, tick } = setup(t);
  stream.start();
  ws().open();
  ws().message(errorFrame(503, 'service_unavailable'));
  assert.equal(stream.status().state, 'reconnecting');
  assert.equal(stream.status().error, 'other');
  tick(500);
  assert.equal(WS.instances.length, 2);
});

test('429 → the first pause is at least 5000 ms', (t) => {
  const { stream, WS, ws, tick } = setup(t);
  stream.start();
  ws().open();
  ws().message(errorFrame(429, 'too_many_requests'));
  assert.equal(stream.status().state, 'reconnecting');
  tick(4999);
  assert.equal(WS.instances.length, 1);
  tick(1);
  assert.equal(WS.instances.length, 2);
});

test('error changes during an outage are reported, `since` stays', (t) => {
  const { stream, ws, tick, of } = setup(t);
  stream.start();
  ws().fail();
  tick(500);
  ws().open();
  ws().message(errorFrame(503, 'service_unavailable'));
  // open makes it live for a moment, but the engine never answered: the outage goes on from start()
  const st = of('status').map((s) => [s.state, s.error, s.since]);
  assert.deepEqual(st, [
    ['connecting', undefined, T0],
    ['reconnecting', 'network', T0],
    ['live', undefined, T0 + 500],
    ['reconnecting', 'other', T0],
  ]);
  tick(1000);
  ws().fail(); // same state, different error
  assert.deepEqual(stream.status(), { state: 'reconnecting', error: 'network', since: T0 });
});

test('stop() when live: empty text frame, "finished" closes, draft becomes final, onUsage, stopped', async (t) => {
  const { stream, ws, of, events } = setup(t);
  stream.start();
  ws().open();
  stream.pushAudio(chunk());
  stream.pushAudio(chunk());
  ws().message(res([tok('Optimove', 0, 150)]));
  const socket = ws();

  const done = stream.stop();
  assert.equal(socket.sent.at(-1), '', 'end-of-stream frame');
  stream.pushAudio(chunk()); // after stop: not sent
  assert.equal(socket.audioFrames.length, 2);
  assert.equal(stream.status().state, 'live', 'still waiting for the last words');

  socket.message(res([], { finished: true }));
  await done;
  assert.ok(socket.closedByClient);
  assert.equal(stream.status().state, 'stopped');

  const segs = of('segment');
  assert.deepEqual(
    segs.map((s) => [s.text, s.isFinal]),
    [
      ['Optimove', false],
      ['Optimove', true],
    ],
  );
  assert.equal(of('end').length, 1);
  assert.deepEqual(of('usage'), [0.2]);
  // Usage comes before the final "stopped".
  assert.deepEqual(events.at(-1), ['status', { state: 'stopped', since: T0 }]);
  assert.equal(stream.stop(), done, 'second stop() returns the same promise');
});

test('stop() when live without an answer closes after STOP_WAIT_MS', async (t) => {
  const { stream, WS, ws, tick, of } = setup(t);
  stream.start();
  ws().open();
  const socket = ws();
  let resolved = false;
  stream.stop().then(() => (resolved = true));
  tick(BC.config.STOP_WAIT_MS - 1);
  await settle();
  assert.equal(resolved, false);
  assert.equal(socket.closedByClient, null);
  tick(1);
  await settle();
  assert.equal(resolved, true);
  assert.ok(socket.closedByClient);
  assert.equal(stream.status().state, 'stopped');
  assert.deepEqual(of('usage'), [0]);
  tick(60_000);
  assert.equal(WS.instances.length, 1, 'no reconnect after stop()');
});

test('stop() when live: the server closing first also ends the stop, without a reconnect', async (t) => {
  const { stream, WS, ws, tick } = setup(t);
  stream.start();
  ws().open();
  const done = stream.stop();
  ws().serverClose(1000);
  await done;
  assert.equal(stream.status().state, 'stopped');
  tick(60_000);
  assert.equal(WS.instances.length, 1);
});

test('stop() when reconnecting: the timer is cleared, no new connections', async (t) => {
  const { stream, WS, ws, tick, of } = setup(t);
  stream.start();
  ws().open();
  ws().fail();
  assert.equal(stream.status().state, 'reconnecting');
  await stream.stop();
  assert.equal(stream.status().state, 'stopped');
  tick(60_000);
  assert.equal(WS.instances.length, 1);
  assert.deepEqual(of('usage'), [0]);
});

test('stop() when connecting: the socket is closed, no reconnect', async (t) => {
  const { stream, WS, ws, tick } = setup(t);
  stream.start();
  const socket = ws();
  await stream.stop();
  assert.ok(socket.closedByClient);
  assert.equal(stream.status().state, 'stopped');
  socket.open(); // a late open after stop changes nothing
  assert.equal(socket.sent.length, 0);
  tick(60_000);
  assert.equal(WS.instances.length, 1);
});

test('"finals + <end> + draft" in one response: final, UtteranceEnd, then the new draft', (t) => {
  const { stream, ws, events, logs } = setup(t, 'rep');
  stream.start();
  ws().open();
  stream.pushAudio(chunk());
  ws().message(res([fin('Optimove', 0, 300), fin(' is', 300, 450), END, tok('cheaper', 600, 900)]));
  const kinds = events.filter((e) => e[0] !== 'status').map((e) => [e[0], e[1].text ?? null, e[1].isFinal ?? null]);
  assert.deepEqual(kinds, [
    ['segment', 'Optimove is', true],
    ['end', null, null],
    ['segment', 'cheaper', false],
  ]);
  const finals = logs.filter((l) => l[0] === 'transcript/final').map((l) => l[1]);
  assert.equal(finals.length, 1);
  assert.equal(finals[0].text, 'Optimove is');
  assert.equal(finals[0].track, 'rep');
  for (const [kind, payload] of events) {
    if (kind === 'segment') assert.deepEqual(check.TranscriptSegment(payload), []);
    if (kind === 'end') assert.deepEqual(check.UtteranceEnd(payload), []);
  }
});

test('time: wall0 is the first sent chunk minus one chunk; each connection starts its own count', (t) => {
  const { stream, ws, tick, of } = setup(t);
  stream.start();
  ws().open();
  tick(1000);
  stream.pushAudio(chunk()); // wall0 = T0 + 1000 - 100
  ws().message(res([tok('Hi', 100, 300)]));
  assert.equal(of('segment')[0].startMs, T0 + 1000);
  assert.equal(of('segment')[0].endMs, T0 + 1200);

  ws().fail();
  tick(500);
  ws().open();
  tick(4500);
  stream.pushAudio(chunk()); // new wall0 = T0 + 6000 - 100
  ws().message(res([tok('Again', 100, 200)]));
  assert.equal(of('segment').at(-1).startMs, T0 + 6000);
});

test('an error frame before any audio is still read; nothing else from it is delivered', (t) => {
  const { stream, ws, of } = setup(t);
  stream.start();
  ws().open();
  ws().message(res([tok('ghost', 0, 100)])); // no audio sent yet: ignored
  ws().message(errorFrame(401, 'unauthenticated'));
  assert.equal(stream.status().error, 'bad_key');
  assert.deepEqual(of('segment'), []);
});

test('a drop closes the phrase: the draft becomes final with its UtteranceEnd', (t) => {
  const { stream, ws, of } = setup(t);
  stream.start();
  ws().open();
  stream.pushAudio(chunk());
  ws().message(res([tok('we use Mindbox', 0, 900)]));
  ws().fail();
  assert.deepEqual(
    of('segment').map((s) => [s.text, s.isFinal]),
    [
      ['we use Mindbox', false],
      ['we use Mindbox', true],
    ],
  );
  assert.equal(of('end').length, 1);
});

test('onUsage every USAGE_EVERY_MS with the running total, and none after stop()', async (t) => {
  const { stream, ws, tick, of } = setup(t);
  stream.start();
  ws().open();
  for (let i = 0; i < 5; i++) stream.pushAudio(chunk());
  tick(BC.config.USAGE_EVERY_MS);
  stream.pushAudio(chunk());
  tick(BC.config.USAGE_EVERY_MS);
  assert.deepEqual(of('usage'), [0.5, 0.6]);
  ws().serverClose(1000);
  await stream.stop(); // reconnecting
  tick(BC.config.USAGE_EVERY_MS * 3);
  assert.deepEqual(of('usage'), [0.5, 0.6, 0.6]);
});

test('the key never reaches the log', async (t) => {
  const { stream, ws, tick, logs } = setup(t);
  stream.start();
  ws().fail();
  tick(500);
  ws().open();
  stream.pushAudio(chunk());
  ws().message(res([fin('Optimove', 0, 300), END]));
  ws().message(errorFrame(503, 'service_unavailable'));
  tick(1000);
  ws().open();
  ws().message(errorFrame(401, 'unauthenticated'));
  await stream.stop();
  assert.ok(logs.length > 5, 'something was logged');
  for (const [type, data] of logs) assert.ok(!JSON.stringify([type, data]).includes(KEY), `${type} leaks the key`);
});

test('track-stream.js knows nothing about Soniox', () => {
  const src = readFileSync(resolve(ROOT, 'extension/offscreen/track-stream.js'), 'utf8');
  assert.doesNotMatch(src, /soniox/i);
});
