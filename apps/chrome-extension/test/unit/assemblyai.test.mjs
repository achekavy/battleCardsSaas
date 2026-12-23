import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadScripts } from '../helpers/load-scripts.mjs';
import { createFakeWebSocket } from '../helpers/fake-websocket.mjs';

const BC = loadScripts(['extension/shared/contracts.js', 'extension/offscreen/assemblyai.js']);
const { assemblyai } = BC;
const { check } = BC.contracts;
const { RATE_LIMIT_PAUSE_MS } = BC.config;

const KEY = 'test-key';
const TOKEN = 'temp-token-xyz';
const CREDENTIALS = {
  url: 'wss://aai.test/v3/ws',
  tokenUrl: 'https://aai.test/token',
  model: 'assemblyai-stt-3-7-realtime',
  mode: 'min_latency',
  maxSessionSeconds: 7500,
  apiKey: KEY,
  terms: ['Mindbox', 'Smartico', 'Optimove'],
};

// A fetch that records its calls and answers with `answer`.
function fakeFetch(answer) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push([url, init]);
    return typeof answer === 'function' ? answer(url, init) : answer;
  };
  fn.calls = calls;
  return fn;
}
const ok200 = () => ({ ok: true, status: 200, json: async () => ({ token: TOKEN, expires_in_seconds: 60 }) });
const httpError = (status) => ({ ok: false, status, json: async () => ({ detail: 'x' }) });

// What connect() rejects with, as a plain value.
async function rejection(promise) {
  try {
    await promise;
  } catch (e) {
    return e;
  }
  assert.fail('connect() should have rejected');
}

// --- connect ---

test('connect: token request, then the session address', async () => {
  const WS = createFakeWebSocket();
  const fetch = fakeFetch(ok200);
  const ws = await assemblyai.connect(CREDENTIALS, WS, fetch);

  assert.equal(fetch.calls.length, 1);
  const [url, init] = fetch.calls[0];
  assert.equal(url, 'https://aai.test/token');
  assert.equal(init.method, 'POST');
  assert.equal(init.headers.Authorization, KEY, 'the key without "Bearer"');
  assert.equal(init.headers['Content-Type'], 'application/json');
  assert.deepEqual(JSON.parse(init.body), {
    product: 'streaming',
    expires_in_seconds: 60,
    max_session_duration_seconds: 7500,
  });

  assert.equal(WS.instances.length, 1);
  assert.equal(ws, WS.instances[0]);
  const session = new URL(ws.url);
  assert.equal(`${session.origin}${session.pathname}`, 'https://aai.test/v3/ws'.replace('https', 'wss'));
  const p = session.searchParams;
  assert.equal(p.get('token'), TOKEN);
  assert.equal(p.get('speech_model'), 'assemblyai-stt-3-7-realtime');
  assert.equal(p.get('sample_rate'), '16000');
  assert.equal(p.get('encoding'), 'pcm_s16le');
  assert.equal(p.get('mode'), 'min_latency');
  assert.deepEqual(JSON.parse(p.get('keyterms_prompt')), ['Mindbox', 'Smartico', 'Optimove']);
  assert.ok(!ws.url.includes(KEY), 'the permanent key is never in the address');
});

test('connect: no terms → no keyterms_prompt', async () => {
  for (const terms of [[], undefined]) {
    const WS = createFakeWebSocket();
    const ws = await assemblyai.connect({ ...CREDENTIALS, terms }, WS, fakeFetch(ok200));
    assert.equal(new URL(ws.url).searchParams.has('keyterms_prompt'), false);
  }
});

test('connect: a key with a space or Cyrillic is bad_key without any request', async () => {
  for (const apiKey of ['key with space', 'ключ', '', 'tab\tkey', undefined]) {
    const fetch = fakeFetch(ok200);
    const err = await rejection(assemblyai.connect({ ...CREDENTIALS, apiKey }, createFakeWebSocket(), fetch));
    assert.deepEqual(err, { kind: 'bad_key' });
    assert.equal(fetch.calls.length, 0);
  }
});

test('connect: HTTP 404 → {kind: "http", status: 404}; other statuses likewise', async () => {
  for (const status of [401, 404, 429, 503]) {
    const err = await rejection(assemblyai.connect(CREDENTIALS, createFakeWebSocket(), fakeFetch(httpError(status))));
    assert.deepEqual(err, { kind: 'http', status });
  }
});

test('connect: fetch rejected → network', async () => {
  const fetch = fakeFetch(() => {
    throw new TypeError('Failed to fetch');
  });
  const err = await rejection(assemblyai.connect(CREDENTIALS, createFakeWebSocket(), fetch));
  assert.deepEqual(err, { kind: 'network' });
});

test('connect: an answer 200 without a token → http', async () => {
  for (const body of [{}, { token: '' }, { token: 5 }, null]) {
    const fetch = fakeFetch({ ok: true, status: 200, json: async () => body });
    const err = await rejection(assemblyai.connect(CREDENTIALS, createFakeWebSocket(), fetch));
    assert.deepEqual(err, { kind: 'http', status: 200 });
  }
  const broken = fakeFetch({
    ok: true,
    status: 200,
    json: async () => {
      throw new SyntaxError('Unexpected token');
    },
  });
  assert.deepEqual(await rejection(assemblyai.connect(CREDENTIALS, createFakeWebSocket(), broken)), {
    kind: 'http',
    status: 200,
  });
});

test('connect: no answer within TOKEN_TIMEOUT_MS → network, and the request is aborted', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let signal;
  const fetch = (url, init) => {
    signal = init.signal;
    return new Promise(() => {}); // never answers
  };
  const pending = rejection(assemblyai.connect(CREDENTIALS, createFakeWebSocket(), fetch));
  await new Promise((r) => setImmediate(r));
  t.mock.timers.tick(BC.config.TOKEN_TIMEOUT_MS - 1);
  assert.equal(signal.aborted, false);
  t.mock.timers.tick(1);
  assert.deepEqual(await pending, { kind: 'network' });
  assert.equal(signal.aborted, true);
});

test('connect: failures carry no text that could hold the key or the token', async () => {
  const WS = createFakeWebSocket();
  const errors = [
    await rejection(assemblyai.connect(CREDENTIALS, WS, fakeFetch(httpError(404)))),
    await rejection(
      assemblyai.connect(CREDENTIALS, WS, fakeFetch(() => {
        throw new TypeError(`Failed to fetch with ${KEY}`);
      })),
    ),
    await rejection(
      // A WebSocket constructor that quotes the address (with the token) in its error.
      assemblyai.connect(
        CREDENTIALS,
        function Throwing(url) {
          throw new SyntaxError(`The URL '${url}' is invalid.`);
        },
        fakeFetch(ok200),
      ),
    ),
  ];
  for (const e of errors) {
    const s = JSON.stringify(e);
    assert.ok(!s.includes(KEY) && !s.includes(TOKEN), s);
    assert.ok(!(e instanceof Error), 'a plain {kind}, not an Error with a message');
  }
  assert.deepEqual(errors[2], { kind: 'network' });
});

// --- classification ---

test('classifyError: every row of the design table', () => {
  const c = (code, text) => assemblyai.classifyError({ code, text });
  for (const text of ['Unauthorized Connection: Invalid API key', 'API key is disabled', 'Missing Authorization header']) {
    assert.deepEqual(c(1008, text), { retry: false, error: 'bad_key' }, text);
  }
  assert.deepEqual(c(1008, 'Unauthorized Connection: Insufficient funds'), { retry: false, error: 'no_funds' });
  assert.deepEqual(c(1008, 'Too many concurrent sessions'), {
    retry: true,
    error: 'other',
    minDelayMs: RATE_LIMIT_PAUSE_MS,
  });
  assert.deepEqual(c(1008, 'Signature has expired'), { retry: true, error: 'other' });
  assert.deepEqual(c(1008, 'something else'), { retry: false, error: 'other' });
  assert.deepEqual(c(1008, undefined), { retry: false, error: 'other' });
  assert.deepEqual(c(1011, 'Internal error'), { retry: true, error: 'other' });
  assert.deepEqual(c(3005, 'Unknown server error'), { retry: true, error: 'other' });
  for (const code of [3006, 3007, 3008]) assert.deepEqual(c(code, ''), { retry: false, error: 'other' }, String(code));
  assert.deepEqual(c(4999, ''), { retry: true, error: 'other' });
  assert.deepEqual(assemblyai.classifyError(null), { retry: true, error: 'network' });
});

test('classifyConnectError: every row of the design table', () => {
  const c = (err) => assemblyai.classifyConnectError(err);
  assert.deepEqual(c({ kind: 'bad_key' }), { retry: false, error: 'bad_key' });
  for (const status of [401, 403, 404]) assert.deepEqual(c({ kind: 'http', status }), { retry: false, error: 'bad_key' });
  assert.deepEqual(c({ kind: 'http', status: 402 }), { retry: false, error: 'no_funds' });
  assert.deepEqual(c({ kind: 'http', status: 429 }), { retry: true, error: 'other', minDelayMs: RATE_LIMIT_PAUSE_MS });
  for (const status of [500, 502, 503, 599]) assert.deepEqual(c({ kind: 'http', status }), { retry: true, error: 'other' });
  for (const status of [200, 400, 418]) assert.deepEqual(c({ kind: 'http', status }), { retry: false, error: 'other' });
  assert.deepEqual(c({ kind: 'network' }), { retry: true, error: 'network' });
  assert.deepEqual(c(new TypeError('unexpected')), { retry: true, error: 'network' });
  assert.deepEqual(c(undefined), { retry: true, error: 'network' });
});

test('startMessage is null; endMessage is Terminate', () => {
  assert.equal(assemblyai.startMessage({}), null);
  assert.equal(assemblyai.endMessage(), '{"type":"Terminate"}');
});

// --- parser ---

// Messages are written by hand in the format of https://www.assemblyai.com/docs/streaming/message-sequence.md
const w = (text, start, end, word_is_final = false) => ({ text, start, end, confidence: 0.9, word_is_final });
const turn = (turn_order, transcript, words, end_of_turn = false) =>
  JSON.stringify({ type: 'Turn', turn_order, transcript, words, end_of_turn, turn_is_formatted: end_of_turn });

const WALL0 = 10_000;

function makeParser(track = 'lead') {
  const clock = { t: WALL0 };
  const parser = assemblyai.createParser({ track, wall0: WALL0, now: () => clock.t });
  return { parser, clock };
}

function assertValid(out) {
  for (const s of out.segments) assert.deepEqual(check.TranscriptSegment(s), [], JSON.stringify(s));
  for (const u of out.utteranceEnds) assert.deepEqual(check.UtteranceEnd(u), [], JSON.stringify(u));
}

test('parser: a growing turn gives growing drafts; the same message again gives nothing', () => {
  const { parser, clock } = makeParser();
  const messages = [
    turn(0, 'Optimove', [w('Optimove', 100, 600)]),
    turn(0, 'Optimove is', [w('Optimove', 100, 600, true), w('is', 700, 900)]),
    turn(0, 'Optimove is cheaper', [w('Optimove', 100, 600, true), w('is', 700, 900, true), w('cheaper', 1000, 1400)]),
  ];
  const texts = [];
  for (const m of messages) {
    clock.t += 300;
    const out = parser.feed(m);
    assertValid(out);
    assert.equal(out.segments.length, 1);
    assert.equal(out.segments[0].isFinal, false);
    assert.equal(out.utteranceEnds.length, 0);
    assert.equal(out.finals.length, 0);
    texts.push(out.segments[0].text);
  }
  // The words come again with every message: replaced, never appended, joined with a space.
  assert.deepEqual(texts, ['Optimove', 'Optimove is', 'Optimove is cheaper']);

  const again = parser.feed(messages[2]);
  assert.deepEqual(again.segments, []);
  assert.deepEqual(again.utteranceEnds, []);
});

test('parser: end_of_turn gives one final with the whole turn and an UtteranceEnd; the closed turn_order is ignored', () => {
  const { parser, clock } = makeParser('rep');
  clock.t = 11_000;
  parser.feed(turn(0, 'we use Mindbox', [w('we', 100, 300), w('use', 300, 600), w('Mindbox', 700, 1200)]));
  clock.t = 11_500;
  const out = parser.feed(
    turn(0, 'We use Mindbox.', [w('We', 100, 300, true), w('use', 300, 600, true), w('Mindbox.', 700, 1200, true)], true),
  );
  assertValid(out);
  assert.equal(out.segments.length, 1);
  assert.deepEqual(out.segments[0], {
    track: 'rep',
    text: 'We use Mindbox.',
    isFinal: true,
    startMs: WALL0 + 100,
    endMs: WALL0 + 1200,
    receivedAt: 11_500,
    engine: 'assemblyai',
  });
  assert.deepEqual(out.utteranceEnds, [{ track: 'rep', at: 11_500 }]);
  assert.equal(out.finals.length, 1);

  // A repeat of the closed turn (formatted copy, or the same one again) changes nothing.
  clock.t = 11_600;
  const late = parser.feed(turn(0, 'We use Mindbox.', [w('We', 100, 300, true)], true));
  assert.deepEqual(late, { segments: [], utteranceEnds: [], finals: [] });
  assert.deepEqual(parser.feed(turn(0, 'We use', [w('We', 100, 300)])).segments, []);
  assert.deepEqual(parser.flush().segments, [], 'nothing left to flush');

  // The next turn is a new phrase.
  const next = parser.feed(turn(1, 'cheaper', [w('cheaper', 1500, 1900)]));
  assert.deepEqual(next.segments.map((s) => [s.text, s.isFinal]), [['cheaper', false]]);
});

test('parser: an empty final gives neither a segment nor an UtteranceEnd', () => {
  const { parser } = makeParser();
  const out = parser.feed(turn(0, '', [], true));
  assert.deepEqual(out, { segments: [], utteranceEnds: [], finals: [], speaking: false });
  assert.deepEqual(parser.feed(turn(1, '   ', [], true)).segments, []);
});

test('parser: a draft whose text disappears is sent with empty text so the receiver erases the old one', () => {
  const { parser } = makeParser();
  parser.feed(turn(0, 'hello', [w('hello', 0, 300)]));
  const out = parser.feed(turn(0, '', []));
  assert.deepEqual(out.segments.map((s) => [s.text, s.isFinal]), [['', false]]);
  assertValid(out);
  // Nothing before the first words.
  assert.deepEqual(makeParser().parser.feed(turn(0, '', [])).segments, []);
});

test('parser: a new turn_order while the previous turn is open closes it first', () => {
  const { parser, clock } = makeParser();
  clock.t = 11_000;
  parser.feed(turn(0, 'we use Optimove', [w('we', 100, 300), w('use', 300, 600), w('Optimove', 700, 1200)]));
  clock.t = 12_000;
  const out = parser.feed(turn(1, 'and', [w('and', 2000, 2200)]));
  assertValid(out);
  assert.deepEqual(out.segments.map((s) => [s.text, s.isFinal]), [
    ['we use Optimove', true],
    ['and', false],
  ]);
  assert.deepEqual(out.utteranceEnds, [{ track: 'lead', at: 12_000 }]);
  assert.equal(out.finals.length, 1);
  assert.equal(out.finals[0].text, 'we use Optimove');
});

test('parser: Begin gives began, Termination gives terminated and leaves the draft for flush()', () => {
  const { parser, clock } = makeParser();
  assert.deepEqual(parser.feed(JSON.stringify({ type: 'Begin', id: 's1', expires_at: 1 })), {
    segments: [],
    utteranceEnds: [],
    finals: [],
    began: true,
  });
  clock.t = 11_000;
  parser.feed(turn(0, 'Optimove', [w('Optimove', 100, 600)]));
  clock.t = 11_200;
  const term = parser.feed(JSON.stringify({ type: 'Termination', audio_duration_seconds: 3 }));
  assert.equal(term.terminated, true);
  assert.deepEqual(term.segments, [], 'Termination does not touch the draft');

  clock.t = 11_300;
  const out = parser.flush();
  assertValid(out);
  assert.deepEqual(out.segments.map((s) => [s.text, s.isFinal]), [['Optimove', true]]);
  assert.deepEqual(out.utteranceEnds, [{ track: 'lead', at: 11_300 }]);
});

test('parser: flush() closes the open turn; with no text nothing is sent', () => {
  const { parser } = makeParser();
  assert.deepEqual(parser.flush(), { segments: [], utteranceEnds: [], finals: [] });
  parser.feed(turn(0, 'x', [w('x', 0, 10)]));
  assert.equal(parser.flush().segments.length, 1);
  assert.equal(parser.flush().segments.length, 0, 'once');
});

test('parser: Error gives {code, text} and no segments; Heartbeat and unknown types are ignored', () => {
  const { parser } = makeParser();
  const out = parser.feed(JSON.stringify({ type: 'Error', error_code: 1008, error: 'Unauthorized Connection: Invalid API key' }));
  assert.deepEqual(out.error, { code: 1008, text: 'Unauthorized Connection: Invalid API key' });
  assert.deepEqual(out.segments, []);
  for (const type of ['Heartbeat', 'Whatever']) {
    assert.deepEqual(parser.feed(JSON.stringify({ type })), { segments: [], utteranceEnds: [], finals: [] }, type);
  }
});

test('parser: speech can start before text and end with an empty final', () => {
  const { parser } = makeParser();
  const started = parser.feed(JSON.stringify({ type: 'SpeechStarted' }));
  assert.equal(started.speaking, true);
  assert.deepEqual(started.segments, []);
  assert.equal(parser.feed(turn(0, '', [], true)).speaking, false);
  assert.equal(parser.feed(turn(1, 'synthetic', [w('synthetic', 100, 200)])).speaking, true);
  assert.equal(parser.feed(turn(1, 'synthetic', [], true)).speaking, false);
});

test('parser: startMs and endMs come from the words; with no words both are now()', () => {
  const { parser, clock } = makeParser();
  clock.t = 12_000;
  const out = parser.feed(turn(0, 'a b', [w('a', 250, 400), w('b', 450, 900)], true));
  assert.equal(out.segments[0].startMs, WALL0 + 250);
  assert.equal(out.segments[0].endMs, WALL0 + 900);

  clock.t = 13_000;
  const bare = parser.feed(turn(1, 'no timing', [], true));
  assert.equal(bare.segments[0].startMs, 13_000);
  assert.equal(bare.segments[0].endMs, 13_000);
});

test('parser: lagMs is the median over the turn\'s messages of (arrival − (wall0 + end of the last word)), by hand', () => {
  // Words A 0–300, B 300–600, C 600–900; wall0 = 10 000.
  //   draft 1 at 10 800, last end 600: lag 200.
  //   draft 2 at 11 000, last end 900: lag 100.
  //   final at 11 200,   last end 900: lag 300.
  // Median of {200, 100, 300} = 200.
  const { parser, clock } = makeParser();
  clock.t = 10_800;
  parser.feed(turn(0, 'A B', [w('A', 0, 300), w('B', 300, 600)]));
  clock.t = 11_000;
  parser.feed(turn(0, 'A B C', [w('A', 0, 300), w('B', 300, 600), w('C', 600, 900)]));
  clock.t = 11_200;
  const out = parser.feed(turn(0, 'A B C.', [w('A', 0, 300, true), w('B', 300, 600, true), w('C.', 600, 900, true)], true));
  assert.equal(out.finals[0].lagMs, 200);

  // Two messages: the median is the mean of {200, 400} = 300.
  const two = makeParser();
  two.clock.t = 10_800;
  two.parser.feed(turn(0, 'A B', [w('A', 0, 300), w('B', 300, 600)]));
  two.clock.t = 11_000;
  assert.equal(two.parser.feed(turn(0, 'A B', [w('A', 0, 300, true), w('B', 300, 600, true)], true)).finals[0].lagMs, 300);

  // A final without timed words has no lag: null, not NaN.
  const bare = makeParser();
  assert.equal(bare.parser.feed(turn(0, 'D', [], true)).finals[0].lagMs, null);

  // A new turn starts its own list: only its own message counts.
  clock.t = 20_000;
  const next = parser.feed(turn(1, 'D', [w('D', 0, 300)], true));
  assert.equal(next.finals[0].lagMs, 20_000 - (WALL0 + 300));
});

test('parser: finals, utteranceEnds and finals log records match by index', () => {
  const { parser, clock } = makeParser();
  clock.t = 11_000;
  parser.feed(turn(0, 'first', [w('first', 0, 300)]));
  clock.t = 12_000;
  // Turn 1 arrives already closed: turn 0 is closed first, then turn 1.
  const out = parser.feed(turn(1, 'second', [w('second', 1000, 1300)], true));
  assertValid(out);
  assert.deepEqual(out.segments.map((s) => [s.text, s.isFinal]), [
    ['first', true],
    ['second', true],
  ]);
  assert.equal(out.utteranceEnds.length, 2);
  assert.deepEqual(out.finals.map((f) => f.text), ['first', 'second']);
  assert.deepEqual(out.finals.map((f) => [f.startMs, f.endMs]), [
    [WALL0, WALL0 + 300],
    [WALL0 + 1000, WALL0 + 1300],
  ]);
});

test('parser: without a transcript field the words are joined with a space', () => {
  const { parser } = makeParser();
  const out = parser.feed(JSON.stringify({ type: 'Turn', turn_order: 0, words: [w('we', 0, 1), w('use', 1, 2)], end_of_turn: false }));
  assert.equal(out.segments[0].text, 'we use');
});
