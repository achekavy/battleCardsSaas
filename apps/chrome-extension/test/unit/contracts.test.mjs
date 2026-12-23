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
  assert.deepEqual(check.SessionState({ state: 'on', callId: 'c1', startedAt: 1, presentation: true }), []);
});

const SEGMENT = { track: 'lead', text: 'Optimove is cheaper', isFinal: false, startMs: 0, endMs: 900, receivedAt: 1, engine: 'assemblyai' };
const STATUS = { state: 'live', engine: 'assemblyai', since: 1 };
const USAGE = { callId: 'c1', engine: 'assemblyai', track: 'rep', audioSeconds: 12.5 };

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

test('PRD 2 message names match the design', () => {
  assert.equal(BC.TO.OFFSCREEN, 'offscreen');
  assert.deepEqual(
    [BC.MSG.AUDIO_STREAM_ID, BC.MSG.MIC_STATE, BC.MSG.MIC_PERMISSION, BC.MSG.AUDIO_START, BC.MSG.AUDIO_MIC, BC.MSG.AUDIO_STOP, BC.MSG.AUDIO_ENDED],
    ['audio/stream-id', 'mic/state', 'mic/permission', 'audio/start', 'audio/mic', 'audio/stop', 'audio/ended'],
  );
  assert.deepEqual(
    [BC.MSG.TRANSCRIPT_SEGMENT, BC.MSG.UTTERANCE_END, BC.MSG.USAGE_RECORD],
    ['TranscriptSegment', 'UtteranceEnd', 'UsageRecord'],
  );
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
  assert.notDeepEqual(check.SessionState({ state: 'on', callId: 'c1', startedAt: 1, presentation: false }), []);
  assert.notDeepEqual(check.SessionState({ state: 'on', callId: 'c1', startedAt: 1, presentation: 'yes' }), []);
  assert.notDeepEqual(check.SessionState({ state: 'on', callId: 'c1', startedAt: 1, presentation: 1 }), []);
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

// The whole BC.config: a missing, extra or misspelled key fails here. PRD 1 values must not change.
test('config constants', () => {
  assert.deepEqual(BC.config, {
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
    // PRD 2, docs/design/02-transcription.md, "Константы"
    SESSION_LIMIT_MS: 7200000,
    TEST_SESSION_LIMIT_MS: 120000,
    STATUS_GRACE_MS: 5000,
    STREAM_ID_WAIT_MS: 5000,
    STOP_WAIT_MS: 1500,
    ASR_SAMPLE_RATE: 16000,
    AUDIO_CHUNK_MS: 50,
    RECONNECT_MIN_MS: 500,
    RECONNECT_MAX_MS: 5000,
    USAGE_EVERY_MS: 10000,
    ASSEMBLYAI_URL: 'wss://streaming.assemblyai.com/v3/ws',
    ASSEMBLYAI_TOKEN_URL: 'https://token.assemblyai.com/v1/token',
    ASSEMBLYAI_MODEL: 'assemblyai-stt-3-7-realtime',
    ASSEMBLYAI_MODE: 'min_latency',
    ASSEMBLYAI_TOKEN_TTL_S: 60,
    ASSEMBLYAI_MAX_SESSION_S: 7500,
    CALLS_DB: 'bc-calls',
    CALLS_EMPTY_GRACE_MS: 60000,
    TOKEN_TIMEOUT_MS: 10000,
    RATE_LIMIT_PAUSE_MS: 15000,
    // PRD 3, docs/design/03-trigger.md, "Константы"
    TRIGGER_CONTEXT_MS: 30000,
    TRIGGER_COLLAPSE_MS: 120000,
  });
  // a call page like /abc-defg-hij, not the Meet start page
  assert.equal(BC.config.MEETING_PATH.test('/abc-defg-hij'), true);
  assert.equal(BC.config.MEETING_PATH.test('/'), false);
  assert.equal(BC.config.MEETING_PATH.test('/landing'), false);
});

test('the call limit: the test limit only in test mode and only once set', () => {
  const { sessionLimitMs } = BC.contracts;
  assert.equal(sessionLimitMs({}), 7200000);
  assert.equal(sessionLimitMs({ testMode: false, testSessionLimitMs: 30000 }), 7200000);
  assert.equal(sessionLimitMs({ testMode: true }), 7200000, 'test mode without a set limit: the real one');
  assert.equal(sessionLimitMs({ testMode: true, testSessionLimitMs: 120000 }), 120000);
});

test('the limit phrase for the notices', () => {
  const { limitPassed } = BC.contracts;
  assert.equal(limitPassed(7200000), '2 hours have passed');
  assert.equal(limitPassed(3600000), '1 hour has passed');
  assert.equal(limitPassed(120000), '2 minutes have passed');
  assert.equal(limitPassed(60000), '1 minute has passed');
  assert.equal(limitPassed(90000), '90 seconds have passed');
});

test('saved call contracts enforce state and phrase formats', () => {
  const call = { callId: 'c1', meetCode: null, startedAt: 1, status: 'open', endedAt: null, stopReason: null, phraseCount: 0, lastPhraseAt: null, bytes: 0 };
  assert.deepEqual(check.SavedCall(call), []);
  assert.deepEqual(check.SavedCall({ ...call, status: 'closed', endedAt: 2, stopReason: 'interrupted' }), []);
  assert.notDeepEqual(check.SavedCall({ ...call, status: 'open', endedAt: 2 }), []);
  assert.notDeepEqual(check.SavedCall({ ...call, status: 'closed', endedAt: null }), []);
  const phrase = { callId: 'c1', seq: 1, track: 'lead', at: 2, text: 'Hello' };
  assert.deepEqual(check.SavedPhrase(phrase), []);
  assert.notDeepEqual(check.SavedPhrase({ ...phrase, seq: 0 }), []);
  assert.notDeepEqual(check.SavedPhrase({ ...phrase, text: ' Hello ' }), []);
});

test('saved call messages match the design', () => {
  assert.deepEqual([BC.MSG.CALLS_LIST, BC.MSG.CALLS_GET, BC.MSG.CALLS_DELETE, BC.MSG.CALLS_DELETE_ALL], ['calls/list', 'calls/get', 'calls/delete', 'calls/delete-all']);
});

test('saved call contracts: a wrong stop reason or track is an error', () => {
  const closed = { callId: 'c1', meetCode: 'abc-defg-hij', startedAt: 1, status: 'closed', endedAt: 2, stopReason: 'user', phraseCount: 1, lastPhraseAt: 2, bytes: 5 };
  assert.deepEqual(check.SavedCall(closed), []);
  assert.notDeepEqual(check.SavedCall({ ...closed, stopReason: 'whatever' }), []);
  assert.notDeepEqual(check.SavedCall({ ...closed, status: 'open' }), []); // open with an end and a reason
  assert.notDeepEqual(check.SavedCall({ ...closed, meetCode: '' }), []);
  assert.notDeepEqual(check.SavedPhrase({ callId: 'c1', seq: 1, track: 'other', at: 2, text: 'Hi' }), []);
});
