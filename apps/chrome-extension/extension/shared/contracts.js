// Shared agreements between plugin parts: envelope, message names, data checks, constants.
// Formats: docs/design/00-architecture.md. Message catalog: docs/design/01-hint-display.md.
(() => {
  'use strict';
  const BC = (globalThis.BC = globalThis.BC || {});

  // Who handles a message: the service worker or the content script of the Meet tab.
  BC.TO = { SW: 'sw', PAGE: 'page' };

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
    CARDSET_GET: 'cardset/get',
    CARD_USER_EVENT: 'CardUserEvent',
    TEST_SHOW_CARDS: 'test/show-cards',
    LOG_APPEND: 'log/append',
    LOG_CLEAR: 'log/clear',
    TRANSCRIBER_STATUS: 'TranscriberStatus',
  };

  BC.msg = (to, type, payload = {}) => ({ to, type, payload });

  const TOPICS = ['summary', 'price', 'integrations', 'feature'];
  const TOPIC_LABELS = { price: 'Price', integrations: 'Integrations', feature: 'Feature', summary: 'Summary' };
  const SHARE_STATES = ['none', 'choosing', 'tab', 'window', 'screen', 'unknown'];
  const SHOW_SOURCES = ['trigger', 'test'];
  const CARD_ACTIONS = ['collapsed', 'expanded'];
  const SESSION_STATES = ['off', 'on'];
  const STOP_REASONS = ['user', 'call_ended', 'time_limit', 'error'];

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
      return errors;
    },
  };

  BC.contracts = {
    TOPICS,
    TOPIC_LABELS,
    SHARE_STATES,
    // Hints are visible only when nothing is shared or a browser tab is shared.
    hintsVisible: (state) => state === 'none' || state === 'tab',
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
  };
})();
