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
  });
  // a call page like /abc-defg-hij, not the Meet start page
  assert.equal(BC.config.MEETING_PATH.test('/abc-defg-hij'), true);
  assert.equal(BC.config.MEETING_PATH.test('/'), false);
  assert.equal(BC.config.MEETING_PATH.test('/landing'), false);
});
