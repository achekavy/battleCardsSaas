import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadScripts } from '../helpers/load-scripts.mjs';

const BC = loadScripts(['extension/shared/contracts.js', 'extension/offscreen/soniox.js']);
const { soniox } = BC;
const { check } = BC.contracts;

// Responses are written by hand in the format of https://docs.soniox.com/api-reference/stt/websocket-api
const tok = (text, start_ms, end_ms, is_final = false) => ({ text, start_ms, end_ms, confidence: 0.95, is_final });
const fin = (text, start_ms, end_ms) => tok(text, start_ms, end_ms, true);
const END = { text: '<end>', is_final: true };
const FIN = { text: '<fin>', is_final: true };
const res = (tokens, extra = {}) => JSON.stringify({ tokens, final_audio_proc_ms: 0, total_audio_proc_ms: 0, ...extra });

const WALL0 = 10_000;

function makeParser(track = 'lead') {
  const clock = { t: WALL0 };
  const parser = soniox.createParser({ track, wall0: WALL0, now: () => clock.t });
  return { parser, clock };
}

function assertValid(out) {
  for (const s of out.segments) assert.deepEqual(check.TranscriptSegment(s), [], JSON.stringify(s));
  for (const u of out.utteranceEnds) assert.deepEqual(check.UtteranceEnd(u), [], JSON.stringify(u));
}

test('growing draft responses give growing drafts; the same response again gives nothing', () => {
  const { parser, clock } = makeParser();
  const responses = [
    res([tok('Opti', 100, 300)]),
    res([tok('Opti', 100, 300), tok('move', 300, 600)]),
    res([tok('Opti', 100, 300), tok('move', 300, 600), tok(' is', 700, 900)]),
  ];
  const texts = [];
  for (const r of responses) {
    clock.t += 300;
    const out = parser.feed(r);
    assertValid(out);
    assert.equal(out.segments.length, 1);
    assert.equal(out.segments[0].isFinal, false);
    assert.equal(out.utteranceEnds.length, 0);
    assert.equal(out.finals.length, 0);
    texts.push(out.segments[0].text);
  }
  assert.deepEqual(texts, ['Opti', 'Optimove', 'Optimove is']);

  const again = parser.feed(responses[2]);
  assert.deepEqual(again.segments, []);
  assert.deepEqual(again.utteranceEnds, []);
});

test('final tokens and <end> give one final with the whole phrase and an UtteranceEnd', () => {
  const { parser, clock } = makeParser('rep');
  clock.t = 11_000;
  parser.feed(res([tok('Opti', 100, 300), tok('move', 300, 600)]));
  clock.t = 11_500;
  // Finals come once; the phrase text must include the earlier finals too.
  parser.feed(res([fin('Opti', 100, 300), fin('move', 300, 600)], { final_audio_proc_ms: 600 }));
  clock.t = 12_000;
  const out = parser.feed(res([fin(' is', 700, 900), fin(' cheaper', 1000, 1500), END]));
  assertValid(out);
  assert.equal(out.segments.length, 1);
  const seg = out.segments[0];
  assert.equal(seg.isFinal, true);
  assert.equal(seg.text, 'Optimove is cheaper');
  assert.equal(seg.track, 'rep');
  assert.equal(seg.engine, 'soniox');
  assert.equal(seg.receivedAt, 12_000);
  assert.deepEqual(out.utteranceEnds, [{ track: 'rep', at: 12_000 }]);
  assert.equal(out.finals.length, 1);
  assert.equal(out.finals[0].text, 'Optimove is cheaper');
});

test('<end> and <fin> never get into the text', () => {
  const { parser } = makeParser();
  const draft = parser.feed(res([fin('Hello', 0, 200), FIN, tok(' there', 200, 400)]));
  assert.equal(draft.segments[0].text, 'Hello there');
  const out = parser.feed(res([fin(' there', 200, 400), FIN, END]));
  assert.equal(out.segments.length, 1);
  assert.equal(out.segments[0].text, 'Hello there');
  for (const s of [...draft.segments, ...out.segments]) assert.doesNotMatch(s.text, /<end>|<fin>/);
});

test('the response after <end> starts a new phrase without the old text', () => {
  const { parser } = makeParser();
  parser.feed(res([fin('We', 0, 200), fin(' use', 200, 400), fin(' Mindbox', 400, 900), END]));
  const out = parser.feed(res([tok('It', 2000, 2200), tok(' works', 2200, 2600)]));
  assertValid(out);
  assert.equal(out.segments.length, 1);
  assert.equal(out.segments[0].text, 'It works');
  assert.equal(out.segments[0].isFinal, false);
  assert.equal(out.segments[0].startMs, WALL0 + 2000);
});

test('one response can close a phrase and start the next one', () => {
  const { parser } = makeParser();
  const out = parser.feed(res([fin('Yes', 0, 300), END, tok('So', 1500, 1700)]));
  assertValid(out);
  assert.deepEqual(
    out.segments.map((s) => [s.text, s.isFinal]),
    [
      ['Yes', true],
      ['So', false],
    ],
  );
  assert.equal(out.utteranceEnds.length, 1);
});

test('the i-th final segment, utteranceEnds[i] and finals[i] belong to the same phrase', () => {
  // track-stream sends each UtteranceEnd right after its final, before the next draft: the order comes from the index.
  const { parser, clock } = makeParser();
  clock.t = 12_000;
  const out = parser.feed(res([fin('Yes', 0, 300), END, fin(' No', 1000, 1300), END, tok('So', 2000, 2200)]));
  assertValid(out);
  const finalSegs = out.segments.filter((s) => s.isFinal);
  assert.deepEqual(
    finalSegs.map((s) => s.text),
    ['Yes', 'No'],
  );
  assert.equal(out.utteranceEnds.length, finalSegs.length);
  assert.deepEqual(
    out.finals.map((f) => [f.text, f.startMs, f.endMs]),
    finalSegs.map((s) => [s.text, s.startMs, s.endMs]),
  );
  assert.deepEqual(out.finals.map((f) => f.endMs), [WALL0 + 300, WALL0 + 1300]);
});

test('drafts that disappear give a draft with empty text', () => {
  // Soniox: non-final tokens "may change, disappear, or be replaced"; each response carries the current drafts.
  const { parser } = makeParser();
  assert.equal(parser.feed(res([tok('Um', 0, 200)])).segments[0].text, 'Um');
  const out = parser.feed(res([]));
  assertValid(out);
  assert.deepEqual(
    out.segments.map((s) => [s.text, s.isFinal]),
    [['', false]],
  );
  assert.deepEqual(parser.feed(res([])).segments, []);
  assert.deepEqual(parser.flush(), { segments: [], utteranceEnds: [], finals: [] });
});

test('startMs and endMs are wall0 + token times; lagMs is the median by the injected clock', () => {
  const { parser, clock } = makeParser();
  clock.t = 10_900; // Opti: 10900 − 10300 = 600, move: 10900 − 10600 = 300
  const d = parser.feed(res([tok('Opti', 100, 300), tok('move', 300, 600)]));
  assert.equal(d.segments[0].startMs, WALL0 + 100);
  assert.equal(d.segments[0].endMs, WALL0 + 600);
  assert.equal(d.segments[0].receivedAt, 10_900);
  clock.t = 11_400; // ' is': 11400 − 10900 = 500
  parser.feed(res([tok('Opti', 100, 300), tok('move', 300, 600), tok(' is', 700, 900)]));
  clock.t = 12_100; // ' cheaper': 12100 − 11500 = 600
  const out = parser.feed(
    res([fin('Opti', 100, 300), fin('move', 300, 600), fin(' is', 700, 900), fin(' cheaper', 1000, 1500), END]),
  );
  const seg = out.segments[0];
  assert.equal(seg.startMs, WALL0 + 100);
  assert.equal(seg.endMs, WALL0 + 1500);
  // lags 600, 300, 500, 600 → median (500 + 600) / 2
  assert.deepEqual(out.finals[0], {
    track: 'lead',
    text: 'Optimove is cheaper',
    startMs: WALL0 + 100,
    endMs: WALL0 + 1500,
    lagMs: 550,
  });
});

test('flush() turns the draft into a final; an empty phrase gives nothing', () => {
  const { parser, clock } = makeParser();
  parser.feed(res([fin('Smartico', 0, 600), tok(' is', 600, 800), tok(' fine', 800, 1100)]));
  clock.t = 13_000;
  const out = parser.flush();
  assertValid(out);
  assert.equal(out.segments.length, 1);
  assert.equal(out.segments[0].isFinal, true);
  assert.equal(out.segments[0].text, 'Smartico is fine');
  assert.equal(out.segments[0].endMs, WALL0 + 1100);
  assert.deepEqual(out.utteranceEnds, [{ track: 'lead', at: 13_000 }]);
  assert.equal(out.finals.length, 1);

  // After flush the phrase is empty.
  assert.deepEqual(parser.flush(), { segments: [], utteranceEnds: [], finals: [] });
  assert.deepEqual(makeParser().parser.flush(), { segments: [], utteranceEnds: [], finals: [] });
});

test('<end> with no words gives nothing', () => {
  const { parser } = makeParser();
  const out = parser.feed(res([END]));
  assert.deepEqual(out.segments, []);
  assert.deepEqual(out.utteranceEnds, []);
});

test('error response → error, no segments; finished response → finished', () => {
  const { parser } = makeParser();
  parser.feed(res([tok('Hi', 0, 200)]));
  const err = parser.feed(
    JSON.stringify({
      tokens: [],
      error_code: 401,
      error_type: 'unauthenticated',
      error_message: 'Incorrect API key provided.',
    }),
  );
  assert.deepEqual(err.error, { code: 401, type: 'unauthenticated' });
  assert.deepEqual(err.segments, []);
  assert.deepEqual(err.utteranceEnds, []);

  // The finished response has no tokens; finals that came without <end> are given by flush().
  assert.equal(parser.feed(res([fin('Hi', 0, 200)])).finished, undefined);
  const done = parser.feed(res([], { finished: true }));
  assert.equal(done.finished, true);
  assert.deepEqual(done.segments, []);
  assert.equal(parser.flush().segments[0].text, 'Hi');
});

test('an empty finished response keeps the draft, so flush() turns it into a final', () => {
  const { parser } = makeParser();
  parser.feed(res([fin('we use', 0, 400), tok(' Mindbox', 400, 900)]));
  const done = parser.feed(res([], { finished: true }));
  assert.equal(done.finished, true);
  assert.deepEqual(done.segments, [], 'no empty draft');
  const out = parser.flush();
  assert.deepEqual(
    out.segments.map((s) => [s.text, s.isFinal]),
    [['we use Mindbox', true]],
  );
  assert.equal(out.utteranceEnds.length, 1);
});

test('classifyError follows the "Ошибки Soniox" table', () => {
  const c = soniox.classifyError;
  assert.deepEqual(c({ code: 401, type: 'unauthenticated' }), { retry: false, error: 'bad_key' });
  assert.deepEqual(c({ code: 402, type: 'organization_balance_exhausted' }), { retry: false, error: 'no_funds' });
  assert.deepEqual(c({ code: 402, type: 'project_monthly_budget_exhausted' }), { retry: false, error: 'no_funds' });
  assert.deepEqual(c({ code: 403, type: 'permission_denied' }), { retry: false, error: 'bad_key' });
  assert.deepEqual(c({ code: 403, type: 'temp_api_key_session_expired' }), { retry: true, error: 'other' });
  assert.deepEqual(c({ code: 400, type: 'invalid_request' }), { retry: false, error: 'other' });
  for (const code of [408, 413, 500, 503]) assert.deepEqual(c({ code, type: 'x' }), { retry: true, error: 'other' });
  assert.deepEqual(c({ code: 429, type: 'limit_exceeded' }), { retry: true, error: 'other', minDelayMs: 5000 });
  assert.deepEqual(c(null), { retry: true, error: 'network' });
});

test('startMessage: fields from the design, context only with terms, no key', () => {
  const cfg = { model: 'stt-rt-v6', terms: ['Mindbox', 'Smartico', 'Optimove'], endpointDelayMs: 1000 };
  assert.deepEqual(JSON.parse(soniox.startMessage(cfg)), {
    model: 'stt-rt-v6',
    audio_format: 'pcm_s16le',
    sample_rate: 16000,
    num_channels: 1,
    language_hints: ['en'],
    context: { terms: ['Mindbox', 'Smartico', 'Optimove'] },
    enable_endpoint_detection: true,
    max_endpoint_delay_ms: 1000,
  });
  for (const terms of [[], undefined]) {
    const msg = JSON.parse(soniox.startMessage({ ...cfg, terms }));
    assert.equal('context' in msg, false);
  }
  const text = soniox.startMessage({ ...cfg, apiKey: 'test-key' });
  assert.doesNotMatch(text, /test-key|api_key/);
});

test('connect passes the key in protocols and asks for ArrayBuffer; endMessage is an empty text frame', () => {
  class FakeWS {
    constructor(url, protocols) {
      this.url = url;
      this.protocols = protocols;
    }
  }
  const ws = soniox.connect({ url: 'wss://example.test/ws', apiKey: 'test-key' }, FakeWS);
  assert.ok(ws instanceof FakeWS);
  assert.equal(ws.url, 'wss://example.test/ws');
  assert.deepEqual(ws.protocols, ['soniox-api-key', 'test-key']);
  assert.equal(ws.binaryType, 'arraybuffer');
  assert.equal(soniox.endMessage(), '');
});
