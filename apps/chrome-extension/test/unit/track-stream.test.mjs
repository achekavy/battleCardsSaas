import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadScripts, ROOT } from '../helpers/load-scripts.mjs';
import { createFakeWebSocket } from '../helpers/fake-websocket.mjs';

const BC = loadScripts([
  'extension/shared/contracts.js',
  'extension/offscreen/assemblyai.js',
  'extension/offscreen/track-stream.js',
]);
const { check } = BC.contracts;

const KEY = 'test-key';
const TOKEN = 'temp-token-xyz';
const T0 = 1_000_000;

// AssemblyAI messages, written by hand: https://www.assemblyai.com/docs/streaming/message-sequence.md
const begin = { type: 'Begin', id: 's1', expires_at: 1 };
const termination = { type: 'Termination', audio_duration_seconds: 1 };
const w = (text, start, end, word_is_final = false) => ({ text, start, end, confidence: 0.9, word_is_final });
const turn = (turn_order, transcript, words, end_of_turn = false) => ({
  type: 'Turn',
  turn_order,
  transcript,
  words,
  end_of_turn,
  turn_is_formatted: end_of_turn,
  end_of_turn_confidence: 0.9,
});
const errorFrame = (error_code, error) => ({ type: 'Error', error_code, error });

const chunk = () => new Int16Array(800); // 50 ms at 16 kHz

const okToken = () => ({ ok: true, status: 200, json: async () => ({ token: TOKEN, expires_in_seconds: 60 }) });

// One track with the real AssemblyAI engine, a fake WebSocket, a fake fetch and mocked timers.
// Opening a connection takes microtasks (the token request): use `settle()` / `go()` before `ws()`.
function setup(t, track = 'lead', overrides = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: T0 });
  const WS = createFakeWebSocket();
  const events = []; // [kind, payload] in call order
  const logs = [];
  const fetches = []; // [url, init]
  const net = { fetch: async () => okToken() }; // a test replaces `net.fetch` to change the token answer
  const engine = {
    ...BC.assemblyai,
    connect: (credentials, WebSocketImpl) =>
      BC.assemblyai.connect(
        credentials,
        WebSocketImpl,
        (url, init) => {
          fetches.push([url, init]);
          return net.fetch(url, init);
        },
      ),
  };
  const stream = BC.trackStream.create({
    track,
    engine,
    credentials: {
      url: 'wss://aai.test/v3/ws',
      tokenUrl: 'https://aai.test/token',
      model: BC.config.ASSEMBLYAI_MODEL,
      mode: BC.config.ASSEMBLYAI_MODE,
      maxSessionSeconds: BC.config.ASSEMBLYAI_MAX_SESSION_S,
      apiKey: KEY,
      terms: ['Optimove'],
    },
    cfg: {},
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
  // Moves mocked time, then lets the token request and fake close events finish.
  const go = async (ms) => {
    t.mock.timers.tick(ms);
    await settle();
  };
  return { stream, WS, ws, events, logs, fetches, net, of, go, tick: (ms) => t.mock.timers.tick(ms) };
}

// Lets queued microtasks (token request, fake close events, stop() promise) run; mocked timers do not affect them.
const settle = () => new Promise((r) => setImmediate(r));

// start() and a session that has begun.
async function startLive(ctx) {
  ctx.stream.start();
  await settle();
  ctx.ws().open();
  ctx.ws().message(begin);
}

// Pause before the next attempt: ticks until a new socket appears.
async function nextPause(WS, go) {
  const n = WS.instances.length;
  let ms = 0;
  while (WS.instances.length === n && ms < 60_000) {
    await go(100);
    ms += 100;
  }
  return ms;
}

const noSecrets = (logs) => {
  for (const [type, data] of logs) {
    const s = JSON.stringify([type, data]);
    assert.ok(!s.includes(KEY), `${type} leaks the key`);
    assert.ok(!s.includes(TOKEN), `${type} leaks the token`);
  }
};

test('start() takes a token, opens the session; Begin (not open) makes the track live', async (t) => {
  const ctx = setup(t);
  const { stream, WS, ws, of, fetches, go } = ctx;
  stream.start();
  assert.equal(stream.status().state, 'connecting');
  assert.deepEqual(of('status'), [{ state: 'connecting', since: T0 }]);
  await settle();
  assert.equal(fetches.length, 1);
  assert.equal(WS.instances.length, 1);
  assert.match(ws().url, /^wss:\/\/aai\.test\/v3\/ws\?/);
  assert.equal(new URL(ws().url).searchParams.get('token'), TOKEN);

  await go(200);
  ws().open();
  assert.deepEqual(ws().sent, [], 'AssemblyAI gets its settings in the address: nothing is sent on open');
  assert.equal(stream.status().state, 'connecting', 'open alone proves nothing');

  await go(50);
  ws().message(begin);
  assert.deepEqual(stream.status(), { state: 'live', since: T0 + 250 });
  for (const s of of('status')) assert.deepEqual(check.TranscriberStatus({ ...s, engine: 'assemblyai' }), []);
});

test('audio goes out only while live; audioSeconds counts only what was sent', async (t) => {
  const ctx = setup(t);
  const { stream, ws, go } = ctx;
  stream.start();
  await settle();
  stream.pushAudio(chunk()); // connecting
  ws().open();
  stream.pushAudio(chunk()); // open, but no Begin yet
  assert.equal(stream.audioSeconds(), 0);
  assert.deepEqual(ws().audioFrames, []);

  ws().message(begin);
  stream.pushAudio(chunk());
  stream.pushAudio(chunk());
  assert.equal(ws().audioFrames.length, 2);
  assert.equal(ws().audioFrames[0].length, 800);
  assert.equal(stream.audioSeconds(), 0.1);

  ws().fail();
  assert.equal(stream.status().state, 'reconnecting');
  stream.pushAudio(chunk()); // reconnecting: dropped, not buffered
  await go(500);
  stream.pushAudio(chunk()); // retry attempt, no Begin yet: dropped
  ws().open();
  assert.deepEqual(ws().audioFrames, []);
  ws().message(begin);
  stream.pushAudio(chunk());
  assert.equal(ws().audioFrames.length, 1);
  assert.equal(stream.audioSeconds(), 0.15);
});

test('a drop without an error frame retries after 500, 1000, 2000, 4000, 5000, 5000 ms and stays reconnecting', async (t) => {
  const ctx = setup(t);
  const { stream, WS, ws, go, of } = ctx;
  await startLive(ctx);
  await go(1000);
  ws().fail();
  const downSince = T0 + 1000;
  assert.deepEqual(stream.status(), { state: 'reconnecting', error: 'network', since: downSince });

  for (const delay of [500, 1000, 2000, 4000, 5000, 5000]) {
    const n = WS.instances.length;
    await go(delay - 1);
    assert.equal(WS.instances.length, n, `no attempt before ${delay} ms`);
    await go(1);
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

test('open alone does not reset the pauses; Begin does', async (t) => {
  const ctx = setup(t);
  const { stream, WS, ws, go } = ctx;
  stream.start();
  await settle();
  ws().fail();
  assert.equal(await nextPause(WS, go), 500);
  ws().fail();
  assert.equal(await nextPause(WS, go), 1000);
  ws().open(); // the engine accepts the socket, then refuses
  assert.equal(stream.status().state, 'reconnecting');
  ws().message(errorFrame(1011, 'Internal error'));
  assert.equal(await nextPause(WS, go), 2000, 'still backing off');
  ws().open();
  ws().message(begin); // a real session
  ws().serverClose(1001);
  assert.equal(await nextPause(WS, go), 500, 'pauses start again');
});

test('an engine that accepts and refuses in a loop: `since` keeps the start of the outage', async (t) => {
  const ctx = setup(t);
  const { stream, WS, ws, go, of } = ctx;
  stream.start();
  await settle();
  const pauses = [];
  for (let i = 0; i < 4; i++) {
    await go(300);
    ws().open();
    ws().message(errorFrame(1011, 'Internal error'));
    pauses.push(await nextPause(WS, go));
  }
  assert.deepEqual(pauses, [500, 1000, 2000, 4000]);
  // Down since start(): the Meet tab can say "not hearing" after STATUS_GRACE_MS.
  // The status does not flap: no `live` without Begin, so one `reconnecting` for the whole loop.
  assert.deepEqual(
    of('status').map((s) => [s.state, s.error, s.since]),
    [
      ['connecting', undefined, T0],
      ['reconnecting', 'other', T0],
    ],
  );
});

test('connecting → reconnecting keeps `since` of the start', async (t) => {
  const { stream, ws, go } = setup(t);
  stream.start();
  await settle();
  await go(4000);
  ws().fail();
  assert.deepEqual(stream.status(), { state: 'reconnecting', error: 'network', since: T0 });
});

test('token refused with 404 → error/bad_key, no WebSocket, no retries, usage timer stopped', async (t) => {
  const { stream, WS, net, go, of, logs } = setup(t);
  net.fetch = async () => ({ ok: false, status: 404, json: async () => ({ detail: 'Invalid API key' }) });
  stream.start();
  await settle();
  assert.deepEqual(stream.status(), { state: 'error', error: 'bad_key', since: T0 });
  await go(60_000);
  assert.equal(WS.instances.length, 0);
  assert.deepEqual(of('usage'), []);
  assert.deepEqual(
    logs.filter((l) => l[0] === 'track/connect-failed').map((l) => l[1]),
    [{ track: 'lead', kind: 'http', status: 404 }],
  );
  noSecrets(logs);
});

test('a key Chrome would reject in a header → error/bad_key without a request', async (t) => {
  const { stream, fetches } = setup(t, 'lead', {
    credentials: { url: 'wss://aai.test/v3/ws', tokenUrl: 'https://aai.test/token', apiKey: 'ключ с пробелом' },
  });
  stream.start();
  await settle();
  assert.equal(stream.status().error, 'bad_key');
  assert.equal(fetches.length, 0);
});

test('token request: network error → reconnecting/network, pauses 500, 1000, 2000 ms, every attempt asks for a new token', async (t) => {
  const { stream, fetches, net, go } = setup(t);
  net.fetch = async () => {
    throw new TypeError('Failed to fetch');
  };
  stream.start();
  await settle();
  assert.deepEqual(stream.status(), { state: 'reconnecting', error: 'network', since: T0 });
  for (const [i, delay] of [500, 1000, 2000].entries()) {
    assert.equal(fetches.length, i + 1);
    await go(delay - 1);
    assert.equal(fetches.length, i + 1, `no attempt before ${delay} ms`);
    await go(1);
    assert.equal(fetches.length, i + 2, `attempt after ${delay} ms`);
  }
  assert.equal(stream.status().state, 'reconnecting');
});

test('token request: HTTP 503 → reconnecting/other; 429 → the first pause is at least RATE_LIMIT_PAUSE_MS', async (t) => {
  const a = setup(t);
  a.net.fetch = async () => ({ ok: false, status: 503, json: async () => ({}) });
  a.stream.start();
  await settle();
  assert.deepEqual(a.stream.status(), { state: 'reconnecting', error: 'other', since: T0 });
  await a.go(500);
  assert.equal(a.fetches.length, 2);
});

test('token request: HTTP 429 → the first pause is at least RATE_LIMIT_PAUSE_MS', async (t) => {
  const { stream, fetches, net, go } = setup(t);
  net.fetch = async () => ({ ok: false, status: 429, json: async () => ({}) });
  stream.start();
  await settle();
  await go(BC.config.RATE_LIMIT_PAUSE_MS - 1);
  assert.equal(fetches.length, 1);
  await go(1);
  assert.equal(fetches.length, 2);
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
  await settle();
  ctx.ws().fail();
  await stream.stop();
  await ctx.go(60_000);
  assert.equal(ctx.WS.instances.length, 1);
  assert.equal(stream.status().state, 'stopped');
});

test('stop() during the token request: no connection is left, even when the token arrives later', async (t) => {
  const { stream, WS, ws, net, go, of } = setup(t);
  let release;
  net.fetch = () => new Promise((resolve) => (release = () => resolve(okToken())));
  stream.start();
  await settle();
  await stream.stop();
  assert.equal(stream.status().state, 'stopped');

  release();
  await settle();
  assert.equal(WS.instances.length, 1, 'the engine opened a socket for the late token');
  assert.ok(ws().closedByClient, 'and track-stream closed it');
  ws().open(); // a late open changes nothing
  ws().message(begin);
  assert.equal(stream.status().state, 'stopped');
  await go(60_000);
  assert.equal(WS.instances.length, 1);
  assert.deepEqual(
    of('status').map((s) => s.state),
    ['connecting', 'stopped'],
  );
});

test('stop() whose end message fails: audio pushed right after is dropped without a throw', async (t) => {
  const ctx = setup(t);
  await startLive(ctx);
  ctx.ws().send = () => {
    throw new Error('send failed');
  };
  const done = ctx.stream.stop();
  assert.doesNotThrow(() => ctx.stream.pushAudio(chunk()));
  await done;
  assert.equal(ctx.stream.status().state, 'stopped');
});

test('a throwing onUsage still ends stop() in "stopped"', async (t) => {
  const { stream } = setup(t, 'lead', {
    onUsage: () => {
      throw new Error('usage failed');
    },
  });
  stream.start();
  await settle();
  await assert.rejects(stream.stop(), /usage failed/);
  assert.equal(stream.status().state, 'stopped');
});

test('1008 Invalid API key right after open → error/bad_key, no retries, socket closed', async (t) => {
  const { stream, WS, ws, go, of } = setup(t);
  stream.start();
  await settle();
  ws().open();
  await go(50);
  ws().message(errorFrame(1008, 'Unauthorized Connection: Invalid API key'));
  assert.deepEqual(stream.status(), { state: 'error', error: 'bad_key', since: T0 + 50 });
  assert.ok(ws().closedByClient, 'we close the socket ourselves');
  await go(60_000);
  assert.equal(WS.instances.length, 1);
  assert.deepEqual(of('segment'), []);
});

test('1008 Insufficient funds → error/no_funds without retries', async (t) => {
  const { stream, WS, ws, go } = setup(t);
  stream.start();
  await settle();
  ws().open();
  ws().message(errorFrame(1008, 'Unauthorized Connection: Insufficient funds'));
  ws().serverClose(1008);
  assert.deepEqual(stream.status().error, 'no_funds');
  assert.equal(stream.status().state, 'error');
  await go(60_000);
  assert.equal(WS.instances.length, 1);
});

// AssemblyAI puts the error text into the close reason only when it could not send the Error frame
// ("Ошибки AssemblyAI"): the close code and reason are read like a frame.
test('a close 1008 "Insufficient funds" without an error frame → error/no_funds without retries', async (t) => {
  const ctx = setup(t);
  await startLive(ctx);
  ctx.ws().serverClose(1008, 'Unauthorized Connection: Insufficient funds');
  assert.equal(ctx.stream.status().state, 'error');
  assert.equal(ctx.stream.status().error, 'no_funds');
  await ctx.go(60_000);
  assert.equal(ctx.WS.instances.length, 1);
});

test('a close 3008 without an error frame → error/other without retries', async (t) => {
  const ctx = setup(t);
  await startLive(ctx);
  ctx.ws().serverClose(3008, 'Session Expired: Maximum session duration exceeded');
  assert.deepEqual([ctx.stream.status().state, ctx.stream.status().error], ['error', 'other']);
  await ctx.go(60_000);
  assert.equal(ctx.WS.instances.length, 1);
});

test('a close 1000 from the server without Terminate is a drop: reconnecting/network', async (t) => {
  const ctx = setup(t);
  await startLive(ctx);
  ctx.ws().serverClose(1000);
  assert.deepEqual([ctx.stream.status().state, ctx.stream.status().error], ['reconnecting', 'network']);
});

test('1011 → reconnecting/other and a retry after 500 ms', async (t) => {
  const { stream, WS, ws, go } = setup(t);
  stream.start();
  await settle();
  ws().open();
  ws().message(errorFrame(1011, 'Internal server error'));
  assert.equal(stream.status().state, 'reconnecting');
  assert.equal(stream.status().error, 'other');
  await go(500);
  assert.equal(WS.instances.length, 2);
});

test('1008 Too many concurrent sessions → the first pause is at least RATE_LIMIT_PAUSE_MS', async (t) => {
  const { stream, WS, ws, go } = setup(t);
  stream.start();
  await settle();
  ws().open();
  ws().message(errorFrame(1008, 'Too many concurrent sessions'));
  assert.equal(stream.status().state, 'reconnecting');
  await go(BC.config.RATE_LIMIT_PAUSE_MS - 1);
  assert.equal(WS.instances.length, 1);
  await go(1);
  assert.equal(WS.instances.length, 2);
});

test('an error that needs no retry from us (3006) → error/other', async (t) => {
  const { stream, WS, ws, go } = setup(t);
  stream.start();
  await settle();
  ws().open();
  ws().message(errorFrame(3006, 'Invalid message'));
  assert.deepEqual(stream.status(), { state: 'error', error: 'other', since: T0 });
  await go(60_000);
  assert.equal(WS.instances.length, 1);
});

test('error changes during an outage are reported, `since` stays', async (t) => {
  const { stream, ws, go, of } = setup(t);
  stream.start();
  await settle();
  ws().fail();
  await go(500);
  ws().open();
  ws().message(errorFrame(1011, 'Internal server error'));
  // The session never began: the outage goes on from start(), and the track was never live.
  const st = of('status').map((s) => [s.state, s.error, s.since]);
  assert.deepEqual(st, [
    ['connecting', undefined, T0],
    ['reconnecting', 'network', T0],
    ['reconnecting', 'other', T0],
  ]);
  await go(1000);
  ws().fail(); // same state, different error
  assert.deepEqual(stream.status(), { state: 'reconnecting', error: 'network', since: T0 });
});

test('stop() when live: Terminate, Termination closes, the draft becomes final, onUsage, stopped', async (t) => {
  const ctx = setup(t);
  const { stream, ws, of, events } = ctx;
  await startLive(ctx);
  stream.pushAudio(chunk());
  stream.pushAudio(chunk());
  ws().message(turn(0, 'Optimove', [w('Optimove', 0, 150)]));
  const socket = ws();

  const done = stream.stop();
  assert.equal(socket.sent.at(-1), JSON.stringify({ type: 'Terminate' }));
  stream.pushAudio(chunk()); // after stop: not sent
  assert.equal(socket.audioFrames.length, 2);
  assert.equal(stream.status().state, 'live', 'still waiting for the last words');

  socket.message(termination);
  await done;
  assert.ok(socket.closedByClient);
  assert.equal(stream.status().state, 'stopped');

  assert.deepEqual(
    of('segment').map((s) => [s.text, s.isFinal]),
    [
      ['Optimove', false],
      ['Optimove', true],
    ],
  );
  assert.equal(of('end').length, 1);
  assert.deepEqual(of('usage'), [0.1]);
  // Usage comes before the final "stopped".
  assert.deepEqual(events.at(-1), ['status', { state: 'stopped', since: T0 }]);
  assert.equal(stream.stop(), done, 'second stop() returns the same promise');
});

test('stop() when live without an answer closes after STOP_WAIT_MS', async (t) => {
  const ctx = setup(t);
  const { stream, WS, ws, go, of } = ctx;
  await startLive(ctx);
  const socket = ws();
  let resolved = false;
  stream.stop().then(() => (resolved = true));
  await go(BC.config.STOP_WAIT_MS - 1);
  assert.equal(resolved, false);
  assert.equal(socket.closedByClient, null);
  await go(1);
  assert.equal(resolved, true);
  assert.ok(socket.closedByClient);
  assert.equal(stream.status().state, 'stopped');
  assert.deepEqual(of('usage'), [0]);
  await go(60_000);
  assert.equal(WS.instances.length, 1, 'no reconnect after stop()');
});

test('stop() when live: the server closing first also ends the stop, without a reconnect', async (t) => {
  const ctx = setup(t);
  await startLive(ctx);
  const done = ctx.stream.stop();
  ctx.ws().serverClose(1000);
  await done;
  assert.equal(ctx.stream.status().state, 'stopped');
  await ctx.go(60_000);
  assert.equal(ctx.WS.instances.length, 1);
});

test('stop() when reconnecting: the timer is cleared, no new connections', async (t) => {
  const ctx = setup(t);
  await startLive(ctx);
  ctx.ws().fail();
  assert.equal(ctx.stream.status().state, 'reconnecting');
  await ctx.stream.stop();
  assert.equal(ctx.stream.status().state, 'stopped');
  await ctx.go(60_000);
  assert.equal(ctx.WS.instances.length, 1);
  assert.deepEqual(ctx.of('usage'), [0]);
});

test('stop() when connecting: the socket is closed, no reconnect', async (t) => {
  const { stream, WS, ws, go } = setup(t);
  stream.start();
  await settle();
  const socket = ws();
  await stream.stop();
  assert.ok(socket.closedByClient);
  assert.equal(stream.status().state, 'stopped');
  socket.open(); // a late open after stop changes nothing
  assert.equal(socket.sent.length, 0);
  await go(60_000);
  assert.equal(WS.instances.length, 1);
});

test('a turn closes: final, UtteranceEnd, then the next turn is a new draft', async (t) => {
  const ctx = setup(t, 'rep');
  const { ws, events, logs } = ctx;
  await startLive(ctx);
  ctx.stream.pushAudio(chunk());
  ws().message(turn(0, 'Optimove is', [w('Optimove', 0, 300), w('is', 300, 450)]));
  ws().message(turn(0, 'Optimove is.', [w('Optimove', 0, 300, true), w('is.', 300, 450, true)], true));
  ws().message(turn(1, 'cheaper', [w('cheaper', 600, 900)]));
  const kinds = events.filter((e) => e[0] !== 'status').map((e) => [e[0], e[1].text ?? null, e[1].isFinal ?? null]);
  assert.deepEqual(kinds, [
    ['segment', 'Optimove is', false],
    ['segment', 'Optimove is.', true],
    ['end', null, null],
    ['segment', 'cheaper', false],
  ]);
  const finals = logs.filter((l) => l[0] === 'transcript/final').map((l) => l[1]);
  assert.equal(finals.length, 1);
  assert.equal(finals[0].text, 'Optimove is.');
  assert.equal(finals[0].track, 'rep');
  for (const [kind, payload] of events) {
    if (kind === 'segment') assert.deepEqual(check.TranscriptSegment(payload), []);
    if (kind === 'end') assert.deepEqual(check.UtteranceEnd(payload), []);
  }
});

test('time: wall0 is the first sent chunk minus one chunk; each session starts its own count', async (t) => {
  const ctx = setup(t);
  const { stream, ws, go, of } = ctx;
  await startLive(ctx);
  await go(1000);
  stream.pushAudio(chunk()); // wall0 = T0 + 1000 - 50
  ws().message(turn(0, 'Hi', [w('Hi', 100, 300)]));
  assert.equal(of('segment')[0].startMs, T0 + 950 + 100);
  assert.equal(of('segment')[0].endMs, T0 + 950 + 300);

  ws().fail();
  await go(500);
  ws().open();
  ws().message(begin);
  await go(4500);
  stream.pushAudio(chunk()); // new wall0 = T0 + 6000 - 50
  ws().message(turn(0, 'Again', [w('Again', 100, 200)]));
  assert.equal(of('segment').at(-1).startMs, T0 + 5950 + 100);
});

test('an error frame before any audio is still read; a Turn before any audio is not delivered', async (t) => {
  const ctx = setup(t);
  const { stream, ws, of } = ctx;
  await startLive(ctx);
  ws().message(turn(0, 'ghost', [w('ghost', 0, 100)])); // no audio sent yet: ignored
  ws().message(errorFrame(1008, 'Unauthorized Connection: Invalid API key'));
  assert.equal(stream.status().error, 'bad_key');
  assert.deepEqual(of('segment'), []);
});

test('a drop closes the phrase: the draft becomes final with its UtteranceEnd', async (t) => {
  const ctx = setup(t);
  await startLive(ctx);
  ctx.stream.pushAudio(chunk());
  ctx.ws().message(turn(0, 'we use Mindbox', [w('we', 0, 100), w('use', 100, 400), w('Mindbox', 400, 900)]));
  ctx.ws().fail();
  assert.deepEqual(
    ctx.of('segment').map((s) => [s.text, s.isFinal]),
    [
      ['we use Mindbox', false],
      ['we use Mindbox', true],
    ],
  );
  assert.equal(ctx.of('end').length, 1);
});

test('onUsage every USAGE_EVERY_MS with the running total, and none after stop()', async (t) => {
  const ctx = setup(t);
  const { stream, ws, go, of } = ctx;
  await startLive(ctx);
  for (let i = 0; i < 4; i++) stream.pushAudio(chunk());
  await go(BC.config.USAGE_EVERY_MS);
  stream.pushAudio(chunk());
  await go(BC.config.USAGE_EVERY_MS);
  assert.deepEqual(of('usage'), [0.2, 0.25]);
  ws().serverClose(1000);
  await stream.stop(); // reconnecting
  await go(BC.config.USAGE_EVERY_MS * 3);
  assert.deepEqual(of('usage'), [0.2, 0.25, 0.25]);
});

test('neither the key nor the token reaches the log', async (t) => {
  const ctx = setup(t);
  const { stream, ws, go, logs, net } = ctx;
  stream.start();
  await settle();
  ws().fail();
  await go(500);
  ws().open();
  ws().message(begin);
  stream.pushAudio(chunk());
  ws().message(turn(0, 'Optimove', [w('Optimove', 0, 300, true)], true));
  ws().message(errorFrame(1011, 'Internal server error'));
  await go(1000);
  net.fetch = async () => ({ ok: false, status: 404, json: async () => ({}) });
  await go(60_000);
  await stream.stop();
  assert.ok(logs.length > 5, 'something was logged');
  noSecrets(logs);
});

test('track-stream.js knows nothing about a specific engine', () => {
  const src = readFileSync(resolve(ROOT, 'extension/offscreen/track-stream.js'), 'utf8');
  assert.doesNotMatch(src, /soniox|assemblyai/i);
});
