// Shared agreements between plugin parts: envelope, message names, data checks, constants.
// Formats: docs/design/00-architecture.md. Message catalog: docs/design/01-hint-display.md.
(() => {
  'use strict';
  const BC = (globalThis.BC = globalThis.BC || {});

  // Who handles a message: the service worker, the content script of the Meet tab or the offscreen document.
  BC.TO = { SW: 'sw', PAGE: 'page', OFFSCREEN: 'offscreen' };

  // Message `type` values. Data agreements are named like the agreement itself.
  BC.MSG = {
    SESSION_TURN_ON: 'session/turn-on',
    WINDOW_OPEN: 'window/open',
    PAGE_STATUS: 'page/status',
    SHOW_CARD: 'ShowCard',
    SESSION_STATE: 'SessionState',
    PAGE_HELLO: 'page/hello',
    SESSION_START: 'session/start',
    SESSION_STOP: 'session/stop',
    SESSION_GET: 'session/get',
    SESSION_PRESENTATION: 'session/presentation',
    CARDSET_GET: 'cardset/get',
    CARD_USER_EVENT: 'CardUserEvent',
    TEST_SHOW_CARDS: 'test/show-cards',
    LOG_APPEND: 'log/append',
    LOG_CLEAR: 'log/clear',
    TRANSCRIBER_STATUS: 'TranscriberStatus',
    // PRD 2: audio and transcription
    AUDIO_STREAM_ID: 'audio/stream-id',
    MIC_STATE: 'mic/state',
    MIC_PERMISSION: 'mic/permission',
    AUDIO_START: 'audio/start',
    AUDIO_MIC: 'audio/mic',
    AUDIO_STOP: 'audio/stop',
    TRANSCRIPT_SEGMENT: 'TranscriptSegment',
    LIVE_TRANSCRIPT_SEGMENT: 'transcript/segment',
    TRANSCRIPT_SPEECH: 'transcript/speech',
    UTTERANCE_END: 'UtteranceEnd',
    USAGE_RECORD: 'UsageRecord',
    AUDIO_ENDED: 'audio/ended',
  };

  BC.msg = (to, type, payload = {}) => ({ to, type, payload });

  const TOPICS = ['summary', 'price', 'integrations', 'feature'];
  const TOPIC_LABELS = { price: 'Price', integrations: 'Integrations', feature: 'Feature', summary: 'Summary' };
  const SHARE_STATES = ['none', 'choosing', 'tab', 'window', 'screen', 'unknown'];
  const SHOW_SOURCES = ['trigger', 'test'];
  const CARD_ACTIONS = ['collapsed', 'expanded'];
  const SESSION_STATES = ['off', 'on'];
  const STOP_REASONS = ['user', 'call_ended', 'time_limit', 'error'];
  const TRACKS = ['lead', 'rep'];
  const ENGINES = ['soniox', 'deepgram', 'assemblyai', 'meet-captions'];
  const TRANSCRIBER_STATES = ['connecting', 'live', 'reconnecting', 'error', 'stopped'];
  const TRANSCRIBER_ERRORS = ['bad_key', 'no_funds', 'network', 'other'];

  const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  const isStr = (v) => typeof v === 'string' && v.length > 0;
  const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

  function checkOneOf(errors, obj, field, allowed, optional = false) {
    const v = obj[field];
    if (v === undefined && optional) return;
    if (!allowed.includes(v)) errors.push(`${field} must be one of ${allowed.join(' | ')}, got ${JSON.stringify(v)}`);
  }

  function checkString(errors, obj, field, optional = false) {
    const v = obj[field];
    if (v === undefined && optional) return;
    if (!isStr(v)) errors.push(`${field} must be a non-empty string`);
  }

  function checkNumber(errors, obj, field, optional = false) {
    const v = obj[field];
    if (v === undefined && optional) return;
    if (!isNum(v)) errors.push(`${field} must be a number`);
  }

  function checkBoolean(errors, obj, field) {
    if (typeof obj[field] !== 'boolean') errors.push(`${field} must be a boolean`);
  }

  function checkBooleanTrue(errors, obj, field, optional = false) {
    const v = obj[field];
    if (v === undefined && optional) return;
    if (v !== true) errors.push(`${field} must be true`);
  }

  // Finite number >= 0.
  function checkNonNegative(errors, obj, field) {
    if (!isNum(obj[field]) || obj[field] < 0) errors.push(`${field} must be a number >= 0`);
  }

  const check = {
    ShowCard(o) {
      if (!isObj(o)) return ['ShowCard must be an object'];
      const errors = [];
      checkString(errors, o, 'cardId');
      checkOneOf(errors, o, 'source', SHOW_SOURCES);
      if (o.reason !== undefined) {
        if (!isObj(o.reason)) errors.push('reason must be an object');
        else {
          checkString(errors, o.reason, 'phrase');
          checkString(errors, o.reason, 'competitorId');
          checkOneOf(errors, o.reason, 'topic', TOPICS);
        }
      }
      checkNumber(errors, o, 'at');
      return errors;
    },
    CardUserEvent(o) {
      if (!isObj(o)) return ['CardUserEvent must be an object'];
      const errors = [];
      checkString(errors, o, 'cardId');
      checkOneOf(errors, o, 'action', CARD_ACTIONS);
      checkNumber(errors, o, 'at');
      return errors;
    },
    ShareState(o) {
      if (!isObj(o)) return ['ShareState must be an object'];
      const errors = [];
      checkOneOf(errors, o, 'state', SHARE_STATES);
      checkNumber(errors, o, 'at');
      return errors;
    },
    SessionState(o) {
      if (!isObj(o)) return ['SessionState must be an object'];
      const errors = [];
      checkOneOf(errors, o, 'state', SESSION_STATES);
      checkString(errors, o, 'callId', true);
      checkNumber(errors, o, 'startedAt', true);
      checkOneOf(errors, o, 'stopReason', STOP_REASONS, true);
      checkBooleanTrue(errors, o, 'presentation', true);
      return errors;
    },
    TranscriptSegment(o) {
      if (!isObj(o)) return ['TranscriptSegment must be an object'];
      const errors = [];
      checkOneOf(errors, o, 'track', TRACKS);
      // text may be empty: an engine can close a phrase without words
      if (typeof o.text !== 'string') errors.push('text must be a string');
      checkBoolean(errors, o, 'isFinal');
      checkNumber(errors, o, 'startMs');
      checkNumber(errors, o, 'endMs');
      checkNumber(errors, o, 'receivedAt');
      checkOneOf(errors, o, 'engine', ENGINES);
      return errors;
    },
    LiveTranscriptSegment(o) {
      if (!isObj(o)) return ['live transcript message must be an object'];
      const errors = [];
      checkString(errors, o, 'callId');
      checkString(errors, o, 'pageId');
      // The PiP formats startMs as a wall-clock time. An invalid row would reject the whole snapshot.
      const startMs = o.segment?.startMs;
      if (isNum(startMs) && Math.abs(startMs) > 8.64e15) errors.push('startMs must be within the Date range');
      return errors.concat(check.TranscriptSegment(o.segment));
    },
    UtteranceEnd(o) {
      if (!isObj(o)) return ['UtteranceEnd must be an object'];
      const errors = [];
      checkOneOf(errors, o, 'track', TRACKS);
      checkNumber(errors, o, 'at');
      return errors;
    },
    TranscriberStatus(o) {
      if (!isObj(o)) return ['TranscriberStatus must be an object'];
      const errors = [];
      checkOneOf(errors, o, 'state', TRANSCRIBER_STATES);
      checkOneOf(errors, o, 'error', TRANSCRIBER_ERRORS, true);
      checkString(errors, o, 'engine');
      checkNumber(errors, o, 'since');
      return errors;
    },
    UsageRecord(o) {
      if (!isObj(o)) return ['UsageRecord must be an object'];
      const errors = [];
      checkString(errors, o, 'callId');
      checkString(errors, o, 'engine');
      checkOneOf(errors, o, 'track', TRACKS);
      checkNonNegative(errors, o, 'audioSeconds');
      return errors;
    },
  };

  BC.contracts = {
    TOPICS,
    TOPIC_LABELS,
    SHARE_STATES,
    // Hints are visible only when nothing is shared or a browser tab is shared.
    hintsVisible: (state) => state === 'none' || state === 'tab',
    // The call limit in force: the test limit from the settings only in test mode, and only once it is set.
    sessionLimitMs: ({ testMode, testSessionLimitMs } = {}) =>
      testMode === true && Number.isFinite(testSessionLimitMs) ? testSessionLimitMs : BC.config.SESSION_LIMIT_MS,
    // The limit as the notices say it: "2 hours have passed", "2 minutes have passed", "1 minute has passed".
    limitPassed(ms) {
      const [n, unit] =
        ms % 3600000 === 0 ? [ms / 3600000, 'hour'] : ms % 60000 === 0 ? [ms / 60000, 'minute'] : [Math.round(ms / 1000), 'second'];
      return `${n} ${unit}${n === 1 ? ' has' : 's have'} passed`;
    },
    makeShowCard({ cardId, source, reason }) {
      const showCard = { cardId, source, at: Date.now() };
      if (reason !== undefined) showCard.reason = reason;
      return showCard;
    },
    check,
  };

  BC.config = {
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
    // A Meet call page, as in the 0001 experiment: /abc-defg-hij. Used by the Meet tab and the menu.
    MEETING_PATH: /^\/[a-z]{3,4}-[a-z]{3,4}-[a-z]{3,4}/,
    // PRD 2: audio and transcription. Design: docs/design/02-transcription.md, "Константы".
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
    TOKEN_TIMEOUT_MS: 10000,
    RATE_LIMIT_PAUSE_MS: 15000,
    // PRD 3: trigger. Design: docs/design/03-trigger.md, "Константы".
    TRIGGER_CONTEXT_MS: 30000,
    TRIGGER_COLLAPSE_MS: 120000,
  };
})();
