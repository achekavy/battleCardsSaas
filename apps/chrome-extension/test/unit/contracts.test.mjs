import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadScripts } from '../helpers/load-scripts.mjs';

const BC = loadScripts(['extension/shared/contracts.js']);
const { check } = BC.contracts;

test('architecture examples pass the checks', () => {
  assert.deepEqual(
    check.ShowCard({
      cardId: 'optimove.price',
      source: 'trigger',
      reason: { phrase: 'Optimove is cheaper', competitorId: 'optimove', topic: 'price' },
      at: 1,
    }),
    [],
  );
  assert.deepEqual(check.ShowCard({ cardId: 'optimove.price', source: 'test', at: 1 }), []);
  assert.deepEqual(check.CardUserEvent({ cardId: 'optimove.price', action: 'collapsed', at: 1 }), []);
  assert.deepEqual(check.CardUserEvent({ cardId: 'optimove.price', action: 'expanded', at: 1 }), []);
  for (const state of BC.contracts.SHARE_STATES) assert.deepEqual(check.ShareState({ state, at: 1 }), []);
  assert.deepEqual(check.SessionState({ state: 'off' }), []);
  assert.deepEqual(check.SessionState({ state: 'on', callId: 'c1', startedAt: 1 }), []);
  assert.deepEqual(check.SessionState({ state: 'off', stopReason: 'time_limit' }), []);
});

const SEGMENT = { track: 'lead', text: 'Optimove is cheaper', isFinal: false, startMs: 0, endMs: 900, receivedAt: 1, engine: 'soniox' };
const STATUS = { state: 'live', engine: 'soniox', since: 1 };
const USAGE = { callId: 'c1', engine: 'soniox', track: 'rep', audioSeconds: 12.5 };

test('PRD 2 architecture examples pass the checks', () => {
  assert.deepEqual(check.TranscriptSegment(SEGMENT), []);
  assert.deepEqual(check.TranscriptSegment({ ...SEGMENT, track: 'rep', isFinal: true, engine: 'meet-captions' }), []);
  assert.deepEqual(check.UtteranceEnd({ track: 'rep', at: 5 }), []);
  assert.deepEqual(check.TranscriberStatus(STATUS), []);
  for (const state of ['connecting', 'live', 'reconnecting', 'error', 'stopped']) {
    assert.deepEqual(check.TranscriberStatus({ ...STATUS, state }), []);
  }
  for (const error of ['bad_key', 'no_funds', 'network', 'other']) {
    assert.deepEqual(check.TranscriberStatus({ ...STATUS, state: 'error', error }), []);
  }
  assert.deepEqual(check.UsageRecord(USAGE), []);
  assert.deepEqual(check.UsageRecord({ ...USAGE, audioSeconds: 0 }), []);
});

test('PRD 2 broken objects give errors', () => {
  assert.notDeepEqual(check.TranscriptSegment({ ...SEGMENT, track: 'both' }), []);
  assert.notDeepEqual(check.TranscriptSegment({ ...SEGMENT, isFinal: 'yes' }), []);
  assert.notDeepEqual(check.TranscriptSegment({ ...SEGMENT, engine: 'whisper' }), []);
  assert.notDeepEqual(check.TranscriptSegment({ ...SEGMENT, text: undefined }), []);
  assert.notDeepEqual(check.TranscriptSegment({ ...SEGMENT, startMs: '0' }), []);
  assert.notDeepEqual(check.TranscriptSegment({ ...SEGMENT, receivedAt: undefined }), []);
  assert.notDeepEqual(check.UtteranceEnd({ track: 'both', at: 5 }), []);
  assert.notDeepEqual(check.UtteranceEnd({ track: 'lead' }), []);
  assert.notDeepEqual(check.TranscriberStatus({ ...STATUS, state: 'dead' }), []);
  assert.notDeepEqual(check.TranscriberStatus({ ...STATUS, error: 'oops' }), []);
  assert.notDeepEqual(check.TranscriberStatus({ ...STATUS, since: undefined }), []);
  assert.notDeepEqual(check.TranscriberStatus({ ...STATUS, engine: '' }), []);
  assert.notDeepEqual(check.UsageRecord({ ...USAGE, audioSeconds: -1 }), []);
  assert.notDeepEqual(check.UsageRecord({ ...USAGE, audioSeconds: NaN }), []);
  assert.notDeepEqual(check.UsageRecord({ ...USAGE, audioSeconds: '3' }), []);
  assert.notDeepEqual(check.UsageRecord({ ...USAGE, track: 'both' }), []);
  assert.notDeepEqual(check.UsageRecord({ ...USAGE, callId: undefined }), []);
});

test('PRD 2 message names and constants match the design', () => {
  assert.equal(BC.TO.OFFSCREEN, 'offscreen');
  assert.deepEqual(
    [BC.MSG.AUDIO_STREAM_ID, BC.MSG.MIC_STATE, BC.MSG.MIC_PERMISSION, BC.MSG.AUDIO_START, BC.MSG.AUDIO_MIC, BC.MSG.AUDIO_STOP, BC.MSG.AUDIO_ENDED],
    ['audio/stream-id', 'mic/state', 'mic/permission', 'audio/start', 'audio/mic', 'audio/stop', 'audio/ended'],
  );
  assert.deepEqual(
    [BC.MSG.TRANSCRIPT_SEGMENT, BC.MSG.UTTERANCE_END, BC.MSG.USAGE_RECORD],
    ['TranscriptSegment', 'UtteranceEnd', 'UsageRecord'],
  );
  const c = BC.config;
  assert.deepEqual(
    [c.SESSION_LIMIT_MS, c.TEST_SESSION_LIMIT_MS, c.STATUS_GRACE_MS, c.STREAM_ID_WAIT_MS, c.STOP_WAIT_MS, c.ASR_SAMPLE_RATE, c.AUDIO_CHUNK_MS],
    [7200000, 120000, 5000, 5000, 1500, 16000, 100],
  );
  assert.deepEqual([c.RECONNECT_MIN_MS, c.RECONNECT_MAX_MS, c.USAGE_EVERY_MS, c.ENDPOINT_DELAY_MS], [500, 5000, 10000, 1000]);
  assert.equal(c.SONIOX_URL, 'wss://stt-rt.soniox.com/transcribe-websocket');
  assert.equal(c.SONIOX_MODEL, 'stt-rt-v6');
});

test('broken objects give errors', () => {
  assert.notDeepEqual(check.ShowCard({ cardId: 'a.price', source: 'x', at: 1 }), []);
  assert.notDeepEqual(check.ShowCard({ source: 'test', at: 1 }), []); // cardId missing
  assert.notDeepEqual(check.ShowCard({ cardId: 'a.price', source: 'test' }), []); // at missing
  assert.notDeepEqual(
    check.ShowCard({ cardId: 'a.price', source: 'trigger', reason: { phrase: 'p', competitorId: 'a', topic: 'pricing' }, at: 1 }),
    [],
  );
  assert.notDeepEqual(check.ShareState({ state: 'maybe', at: 1 }), []);
  assert.notDeepEqual(check.ShareState({ state: 'tab' }), []);
  assert.notDeepEqual(check.CardUserEvent({ cardId: 'a.price', action: 'closed', at: 1 }), []);
  assert.notDeepEqual(check.SessionState({ state: 'paused' }), []);
  assert.notDeepEqual(check.SessionState({ state: 'off', stopReason: 'bored' }), []);
  for (const fn of Object.values(check)) {
    assert.notDeepEqual(fn(null), []);
    assert.notDeepEqual(fn('x'), []);
  }
});

test('msg builds the envelope', () => {
  assert.deepEqual(BC.msg(BC.TO.SW, BC.MSG.SESSION_GET), { to: 'sw', type: 'session/get', payload: {} });
  assert.deepEqual(BC.msg('page', 'ShowCard', { a: 1 }), { to: 'page', type: 'ShowCard', payload: { a: 1 } });
});

test('message names match the catalog', () => {
  assert.equal(BC.MSG.SHOW_CARD, 'ShowCard');
  assert.equal(BC.MSG.SESSION_STATE, 'SessionState');
  assert.equal(BC.MSG.CARD_USER_EVENT, 'CardUserEvent');
  assert.equal(BC.MSG.TRANSCRIBER_STATUS, 'TranscriberStatus');
  assert.equal(new Set(Object.values(BC.MSG)).size, Object.keys(BC.MSG).length);
});

test('makeShowCard sets at and passes the check', () => {
  const before = Date.now();
  const sc = BC.contracts.makeShowCard({ cardId: 'mindbox.price', source: 'test' });
  assert.ok(sc.at >= before && sc.at <= Date.now());
  assert.equal('reason' in sc, false);
  assert.deepEqual(check.ShowCard(sc), []);
  const reason = { phrase: 'p', competitorId: 'mindbox', topic: 'price' };
  assert.deepEqual(BC.contracts.makeShowCard({ cardId: 'mindbox.price', source: 'trigger', reason }).reason, reason);
});

test('hintsVisible is true only for none and tab', () => {
  for (const s of BC.contracts.SHARE_STATES) {
    assert.equal(BC.contracts.hintsVisible(s), s === 'none' || s === 'tab', s);
  }
});

test('topics and labels', () => {
  assert.deepEqual([...BC.contracts.TOPICS].sort(), ['feature', 'integrations', 'price', 'summary']);
  assert.deepEqual(BC.contracts.TOPIC_LABELS, { price: 'Price', integrations: 'Integrations', feature: 'Feature', summary: 'Summary' });
});

test('config constants of PRD 1 are unchanged (PRD 2 constants: see the test below)', () => {
  const prd1 = {
    WINDOW_WIDTH: 400,
    WINDOW_HEIGHT: 460,
    MAX_EXPANDED: 2,
    MAX_ROWS: 5,
    REMINDER_MS: 15000,
    LEFT_CONFIRM_MS: 2500,
    READY_TIMEOUT_MS: 3000,
    WAIT_CLOSED_MS: 450,
    ALIVE_CHECK_MS: 2000,
    LOG_LIMIT: 3000,
    CARD_TITLE_MAX: 120,
    CARD_BODY_MAX: 400,
    CARD_BODY_MAX_LINES: 5,
    MEETING_PATH: /^\/[a-z]{3,4}-[a-z]{3,4}-[a-z]{3,4}/,
  };
  assert.deepEqual(Object.fromEntries(Object.keys(prd1).map((k) => [k, BC.config[k]])), prd1);
  // a call page like /abc-defg-hij, not the Meet start page
  assert.equal(BC.config.MEETING_PATH.test('/abc-defg-hij'), true);
  assert.equal(BC.config.MEETING_PATH.test('/'), false);
  assert.equal(BC.config.MEETING_PATH.test('/landing'), false);
});
