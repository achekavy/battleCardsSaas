// Task 8: call-detector.js — entering and leaving a call, on a manual clock.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { loadScripts } from '../helpers/load-scripts.mjs';

const BC = loadScripts(['extension/shared/contracts.js', 'extension/content/call-detector.js']);

// Detector on a manual clock; the leave button is a variable; every event is recorded.
function mk(options = {}) {
  const s = { t: 10000, button: false, events: [] };
  const d = BC.callDetector.create({
    queryLeaveButton: () => s.button,
    now: () => s.t,
    confirmLeftMs: 2500,
    ...options,
  });
  d.subscribe({ onJoined: () => s.events.push('joined'), onLeft: () => s.events.push('left') });
  return { d, s };
}
const pc = (connected, total = connected) => ({ connected, total });

describe('callDetector', () => {
  test('nothing at the start: not in a call, no events', () => {
    const { d, s } = mk();
    d.tick();
    d.onPc(pc(0));
    assert.equal(d.inCall(), false);
    assert.deepEqual(s.events, []);
  });

  test('join by a connected peer connection, once', () => {
    const { d, s } = mk();
    d.onPc(pc(1, 2));
    assert.equal(d.inCall(), true);
    d.onPc(pc(2, 2));
    d.tick();
    assert.deepEqual(s.events, ['joined']);
  });

  test('connections that exist but are not connected are not a call', () => {
    const { d, s } = mk();
    d.onPc(pc(0, 3));
    d.tick();
    assert.equal(d.inCall(), false);
    assert.deepEqual(s.events, []);
  });

  test('join by the leave button, on the next tick', () => {
    const { d, s } = mk();
    s.button = true;
    assert.equal(d.inCall(), false); // nobody looked yet
    d.tick();
    assert.equal(d.inCall(), true);
    assert.deepEqual(s.events, ['joined']);
  });

  test('left after 2.5 s without both signs, not a moment earlier', () => {
    const { d, s } = mk();
    d.onPc(pc(1));
    s.t += 5000;
    d.onPc(pc(0)); // the connection is gone, the button never was
    d.tick(); // the missing time starts here
    s.t += 2499;
    d.tick();
    assert.equal(d.inCall(), true);
    assert.deepEqual(s.events, ['joined']);
    s.t += 1;
    d.tick();
    assert.equal(d.inCall(), false);
    assert.deepEqual(s.events, ['joined', 'left']);
    s.t += 10000;
    d.tick();
    assert.deepEqual(s.events, ['joined', 'left']); // left once
  });

  test('a short connection drop is not leaving, and the next drop counts from its own start', () => {
    const { d, s } = mk();
    d.onPc(pc(1));
    d.onPc(pc(0));
    d.tick();
    s.t += 1500;
    d.tick();
    d.onPc(pc(1)); // back before 2.5 s
    s.t += 5000;
    d.tick();
    assert.equal(d.inCall(), true);
    d.onPc(pc(0)); // a second drop: 2.5 s are counted from here, not from the first one
    d.tick();
    s.t += 2499;
    d.tick();
    assert.equal(d.inCall(), true);
    s.t += 1;
    d.tick();
    assert.equal(d.inCall(), false);
    assert.deepEqual(s.events, ['joined', 'left']);
  });

  test('the leave button holds the call while the connection is down; left 2.5 s after both are gone', () => {
    const { d, s } = mk();
    d.onPc(pc(1));
    s.button = true;
    d.tick();
    d.onPc(pc(0));
    s.t += 20000;
    d.tick();
    assert.equal(d.inCall(), true);
    s.button = false;
    d.tick(); // both signs are gone from now on
    s.t += 2499;
    d.tick();
    assert.equal(d.inCall(), true);
    s.t += 1;
    d.tick();
    assert.deepEqual(s.events, ['joined', 'left']);
  });

  test('rejoin after leaving gives onJoined again', () => {
    const { d, s } = mk();
    d.onPc(pc(1));
    d.onPc(pc(0));
    d.tick();
    s.t += 2500;
    d.tick();
    assert.deepEqual(s.events, ['joined', 'left']);
    d.onPc(pc(1));
    assert.equal(d.inCall(), true);
    assert.deepEqual(s.events, ['joined', 'left', 'joined']);
  });

  test('a throwing leave-button query counts as no button', () => {
    const { d, s } = mk({
      queryLeaveButton: () => {
        throw new Error('selector broke');
      },
    });
    d.onPc(pc(1));
    d.tick();
    assert.equal(d.inCall(), true);
    d.onPc(pc(0));
    d.tick();
    s.t += 2500;
    d.tick();
    assert.deepEqual(s.events, ['joined', 'left']);
  });

  test('garbage in onPc counts as no connections', () => {
    const { d } = mk();
    d.onPc(pc(1));
    d.onPc(undefined);
    d.onPc({ connected: 'x' });
    d.tick();
    assert.equal(d.inCall(), true); // still in the call: the missing time just started
  });

  test('subscribe returns an unsubscribe; a throwing subscriber does not stop the others', () => {
    const { d, s } = mk();
    const seen = [];
    d.subscribe({
      onJoined: () => {
        throw new Error('boom');
      },
    });
    const off = d.subscribe({ onJoined: () => seen.push('a'), onLeft: () => seen.push('left-a') });
    d.subscribe({ onJoined: () => seen.push('b') });
    d.onPc(pc(1));
    assert.deepEqual(seen, ['a', 'b']);
    assert.deepEqual(s.events, ['joined']); // the first subscriber of mk() still got it
    off();
    d.onPc(pc(0));
    d.tick();
    s.t += 2500;
    d.tick();
    assert.deepEqual(seen, ['a', 'b']); // 'left-a' never came
  });

  test('without confirmLeftMs the wait is BC.config.LEFT_CONFIRM_MS', () => {
    const { d, s } = mk({ confirmLeftMs: undefined });
    d.onPc(pc(1));
    d.onPc(pc(0));
    d.tick();
    s.t += BC.config.LEFT_CONFIRM_MS - 1;
    d.tick();
    assert.equal(d.inCall(), true);
    s.t += 1;
    d.tick();
    assert.equal(d.inCall(), false);
  });

  test('a clock that starts at 0: the missing time counts from 0', () => {
    const { d, s } = mk();
    s.t = 0;
    d.onPc(pc(1));
    d.onPc(pc(0)); // missing since t = 0
    s.t = 2500;
    d.tick();
    assert.deepEqual(s.events, ['joined', 'left']);
  });

  test('without now the clock is monotonic performance.now(), not Date.now()', () => {
    const realDateNow = Date.now;
    const realPerfNow = performance.now;
    let perf = 1000;
    try {
      Date.now = () => 1e15; // a wall clock that jumped must not matter
      performance.now = () => perf;
      const d = BC.callDetector.create({ queryLeaveButton: () => false, confirmLeftMs: 2500 });
      d.onPc(pc(1));
      d.onPc(pc(0));
      Date.now = () => 2e15;
      perf += 2499;
      d.tick();
      assert.equal(d.inCall(), true);
      perf += 1;
      d.tick();
      assert.equal(d.inCall(), false);
    } finally {
      Date.now = realDateNow;
      performance.now = realPerfNow;
    }
  });

  test('the default leave-button selector matches Meet\'s button in English and Russian', () => {
    const sel = BC.callDetector.LEAVE_SELECTOR;
    for (const needle of ['Leave call', 'Покинуть', 'Выйти из звонка']) assert.ok(sel.includes(needle), needle);
  });
});
