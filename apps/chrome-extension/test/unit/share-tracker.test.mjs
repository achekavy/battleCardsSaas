// Task 6: ShareState from snapshots (share-tracker.js) and the trust rules of bridge.js.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { loadScripts } from '../helpers/load-scripts.mjs';

// bridge.js uses the global window: a fake one records listeners and posted messages.
function fakeWindow() {
  const listeners = [];
  return {
    posted: [],
    addEventListener(type, fn) {
      if (type === 'message') listeners.push(fn);
    },
    postMessage(msg, origin) {
      this.posted.push({ msg, origin });
    },
    deliver(event) {
      for (const fn of listeners) fn(event);
    },
  };
}
globalThis.window = fakeWindow();

const BC = loadScripts(['extension/shared/contracts.js', 'extension/content/bridge.js', 'extension/content/share-tracker.js']);

const MEET = 'https://meet.google.com';

// Tracker on a manual clock, with every notification recorded.
function mk({ ready = true } = {}) {
  const clock = { t: 1000 };
  const tr = BC.shareTracker.create({ now: () => clock.t, readyTimeoutMs: 3000 });
  const seen = [];
  tr.subscribe((s) => seen.push(s.state));
  if (ready) tr.onReady('top1', { frame: 'top', hooks: { gdm: true, pc: true } });
  return { tr, clock, seen };
}

const snap = (pending, ...tracks) => ({ pending, tracks: tracks.map((surface, i) => ({ key: i + 1, surface, live: true })) });

describe('shareTracker', () => {
  test('unknown before main/ready, none after; trackingStatus starting -> ok', () => {
    const { tr, seen } = mk({ ready: false });
    assert.equal(tr.current().state, 'unknown');
    assert.equal(tr.trackingStatus(), 'starting');
    assert.equal(tr.isReliable(), false);
    tr.onReady('top1', { frame: 'top', hooks: { gdm: true, pc: true } });
    assert.equal(tr.current().state, 'none');
    assert.equal(tr.trackingStatus(), 'ok');
    assert.equal(tr.isReliable(), true);
    assert.deepEqual(seen, ['none']);
  });

  test('request -> choosing -> tab -> end -> none', () => {
    const { tr, seen } = mk();
    tr.onSnapshot('top1', snap(1));
    assert.equal(tr.current().state, 'choosing');
    tr.onSnapshot('top1', snap(0, 'browser'));
    assert.equal(tr.current().state, 'tab');
    tr.onSnapshot('top1', snap(0));
    assert.equal(tr.current().state, 'none');
    assert.deepEqual(seen, ['none', 'choosing', 'tab', 'none']);
  });

  for (const [surface, state] of [
    ['window', 'window'],
    ['monitor', 'screen'],
  ]) {
    test(`request -> ${surface} -> ${state}`, () => {
      const { tr, seen } = mk();
      tr.onSnapshot('top1', snap(1));
      tr.onSnapshot('top1', snap(0, surface));
      assert.equal(tr.current().state, state);
      assert.deepEqual(seen, ['none', 'choosing', state]);
    });
  }

  test('cancelled choice -> none', () => {
    const { tr, seen } = mk();
    tr.onSnapshot('top1', snap(1));
    tr.onSnapshot('top1', snap(0));
    assert.deepEqual(seen, ['none', 'choosing', 'none']);
  });

  test('tab and a new request -> choosing', () => {
    const { tr } = mk();
    tr.onSnapshot('top1', snap(0, 'browser'));
    assert.equal(tr.current().state, 'tab');
    tr.onSnapshot('top1', snap(1, 'browser'));
    assert.equal(tr.current().state, 'choosing');
  });

  test('source switched from browser to monitor -> screen', () => {
    const { tr } = mk();
    tr.onSnapshot('top1', snap(0, 'browser'));
    tr.onSnapshot('top1', snap(0, 'monitor'));
    assert.equal(tr.current().state, 'screen');
  });

  test('pictures in top and sub frames: monitor in sub -> screen; sub ends -> tab', () => {
    const { tr } = mk();
    tr.onSnapshot('top1', snap(0, 'browser'));
    tr.onSnapshot('sub1', snap(0, 'monitor'));
    assert.equal(tr.current().state, 'screen');
    tr.onSnapshot('sub1', snap(0));
    assert.equal(tr.current().state, 'tab');
  });

  test('a request waiting in a sub frame counts: choosing', () => {
    const { tr } = mk();
    tr.onSnapshot('top1', snap(0));
    tr.onSnapshot('sub1', snap(1));
    assert.equal(tr.current().state, 'choosing');
  });

  test('screen and window win over a waiting request; window loses to screen', () => {
    const { tr } = mk();
    tr.onSnapshot('top1', snap(1, 'window'));
    assert.equal(tr.current().state, 'window');
    tr.onSnapshot('sub1', snap(0, 'monitor'));
    assert.equal(tr.current().state, 'screen');
  });

  test('unknown surface -> unknown, even next to a tab and a waiting request', () => {
    const { tr } = mk();
    tr.onSnapshot('top1', snap(1, 'browser', 'unknown'));
    assert.equal(tr.current().state, 'unknown');
    tr.onSnapshot('top1', snap(0, 'something-new'));
    assert.equal(tr.current().state, 'unknown');
    assert.equal(tr.isReliable(), true, 'an unknown picture is not a broken tracking');
  });

  test('ended pictures (live: false) do not count', () => {
    const { tr } = mk();
    tr.onSnapshot('top1', { pending: 0, tracks: [{ key: 1, surface: 'monitor', live: false }] });
    assert.equal(tr.current().state, 'none');
  });

  for (const [what, data] of [
    ['no data', undefined],
    ['tracks missing', { pending: 0 }],
    ['pending not a number', { pending: '0', tracks: [] }],
    ['negative pending', { pending: -1, tracks: [] }],
    ['a track not an object', { pending: 0, tracks: [null] }],
  ]) {
    test(`unreadable snapshot (${what}) -> unknown until a readable one`, () => {
      const { tr } = mk();
      tr.onSnapshot('top1', snap(0, 'browser'));
      tr.onSnapshot('sub1', data);
      assert.equal(tr.current().state, 'unknown');
      tr.onSnapshot('sub1', snap(0));
      assert.equal(tr.current().state, 'tab');
    });
  }

  test('a track without surface or live counts as an unknown live picture', () => {
    const { tr } = mk();
    tr.onSnapshot('top1', { pending: 0, tracks: [{ key: 1 }] });
    assert.equal(tr.current().state, 'unknown');
  });

  test('hook/lost -> unknown forever, from any frame', () => {
    const { tr, seen } = mk();
    tr.onSnapshot('top1', snap(0, 'browser'));
    tr.onHookLost('sub1');
    assert.equal(tr.current().state, 'unknown');
    assert.equal(tr.trackingStatus(), 'broken');
    tr.onReady('top1', { frame: 'top', hooks: { gdm: true, pc: true } });
    tr.onSnapshot('top1', snap(0));
    tr.tick();
    assert.equal(tr.current().state, 'unknown');
    assert.equal(tr.isReliable(), false);
    assert.deepEqual(seen, ['none', 'tab', 'unknown']);
  });

  test('no main/ready for 3 s -> broken; a late main/ready does not count', () => {
    const { tr, clock, seen } = mk({ ready: false });
    clock.t += 2999;
    tr.tick();
    assert.equal(tr.trackingStatus(), 'starting');
    clock.t += 1;
    tr.tick();
    assert.equal(tr.trackingStatus(), 'broken');
    tr.onReady('top1', { frame: 'top', hooks: { gdm: true, pc: true } });
    assert.equal(tr.trackingStatus(), 'broken');
    assert.equal(tr.current().state, 'unknown');
    assert.deepEqual(seen, []);
  });

  test('default wait for main/ready is 3 s (BC.config.READY_TIMEOUT_MS)', () => {
    const clock = { t: 0 };
    const tr = BC.shareTracker.create({ now: () => clock.t });
    clock.t = 2999;
    tr.tick();
    assert.equal(tr.trackingStatus(), 'starting');
    clock.t = 3000;
    tr.tick();
    assert.equal(tr.trackingStatus(), 'broken');
  });

  test('a late main/ready does not count even without tick() in between', () => {
    const { tr, clock } = mk({ ready: false });
    clock.t += 3500;
    tr.onReady('top1', { frame: 'top', hooks: { gdm: true, pc: true } });
    assert.equal(tr.trackingStatus(), 'broken');
    assert.equal(tr.current().state, 'unknown');
  });

  test('readiness counts only from the top frame', () => {
    const { tr, clock } = mk({ ready: false });
    tr.onReady('sub1', { frame: 'sub', hooks: { gdm: true, pc: false } });
    tr.onSnapshot('sub1', snap(0));
    assert.equal(tr.trackingStatus(), 'starting');
    assert.equal(tr.current().state, 'unknown');
    clock.t += 3000;
    tr.tick();
    assert.equal(tr.trackingStatus(), 'broken');
  });

  test('top main/ready with gdm: false -> broken; after ok as well', () => {
    const a = mk({ ready: false });
    a.tr.onReady('top1', { frame: 'top', hooks: { gdm: false, pc: true } });
    assert.equal(a.tr.trackingStatus(), 'broken');
    a.tr.onReady('top1', { frame: 'top', hooks: { gdm: true, pc: true } });
    assert.equal(a.tr.trackingStatus(), 'broken');

    const b = mk();
    b.tr.onReady('top1', { frame: 'top', hooks: { gdm: false, pc: true } });
    assert.equal(b.tr.current().state, 'unknown');
    assert.deepEqual(b.seen, ['none', 'unknown']);
  });

  test('subscribers hear only changes; at is the time of the change; unsubscribe works', () => {
    const { tr, clock } = mk({ ready: false });
    const heard = [];
    const off = tr.subscribe((s) => heard.push(s));
    clock.t = 1500;
    tr.onReady('top1', { frame: 'top', hooks: { gdm: true, pc: true } });
    clock.t = 1600;
    tr.onSnapshot('top1', snap(0));
    tr.onSnapshot('sub1', snap(0));
    tr.tick();
    assert.deepEqual(heard, [{ state: 'none', at: 1500 }]);
    assert.deepEqual(tr.current(), { state: 'none', at: 1500 });
    off();
    tr.onSnapshot('top1', snap(1));
    assert.equal(heard.length, 1);
  });

  test("a subscriber's error does not stop the others", () => {
    const { tr, seen } = mk();
    tr.subscribe(() => {
      throw new Error('boom');
    });
    const after = [];
    tr.subscribe((s) => after.push(s.state));
    tr.onSnapshot('top1', snap(1));
    assert.deepEqual(after, ['choosing']);
    assert.deepEqual(seen, ['none', 'choosing']);
  });

  test('current() returns a copy', () => {
    const { tr } = mk();
    tr.current().state = 'tab';
    assert.equal(tr.current().state, 'none');
  });
});

describe('bridge', () => {
  // A fresh fake window per test; bridge.js reads the global window at call time.
  function setup() {
    globalThis.window = fakeWindow();
    const got = [];
    const handlers = {
      onReady: (k, d) => got.push(['ready', k, d]),
      onSnapshot: (k, d) => got.push(['snapshot', k, d]),
      onGateRequest: (k, d, reply) => got.push(['gate', k, d, reply]),
      onHookLost: (k) => got.push(['lost', k]),
      onCallPc: (d) => got.push(['pc', d]),
    };
    const br = BC.bridge.create(handlers);
    br.start();
    const sub = { posted: [], postMessage(msg, origin) { this.posted.push({ msg, origin }); } };
    const send = (type, data, { source = window, origin = MEET, frame = 'top', frameKey = 'k1', ...extra } = {}) =>
      window.deliver({ data: { __bcHints: 1, from: 'main', frameKey, frame, type, data, ...extra }, source, origin });
    return { br, got, sub, send };
  }

  test('start() listens and pings the top frame; start() twice is one listener', () => {
    const { br, got, send } = setup();
    br.start();
    assert.deepEqual(window.posted, [{ msg: { __bcHints: 1, from: 'page', type: 'main/ping', data: {} }, origin: MEET }]);
    send('hook/lost', {});
    assert.equal(got.length, 1);
    br.ping();
    assert.equal(window.posted.length, 2);
  });

  test('frame is decided by event.source: a nested frame saying "top" is "sub"', () => {
    const { got, sub, send } = setup();
    send('main/ready', { hooks: { gdm: true, pc: true } });
    send('main/ready', { hooks: { gdm: true, pc: false } }, { source: sub, frame: 'top', frameKey: 'k2' });
    send('main/ready', { hooks: { gdm: true, pc: false } }, { source: sub, frame: 'sub', frameKey: 'k3' });
    assert.deepEqual(
      got.map(([, k, d]) => [k, d.frame]),
      [
        ['k1', 'top'],
        ['k2', 'sub'],
        ['k3', 'sub'],
      ]
    );
  });

  test('a nested frame posing as top does not make the tracker reliable', () => {
    globalThis.window = fakeWindow();
    const clock = { t: 0 };
    const tr = BC.shareTracker.create({ now: () => clock.t, readyTimeoutMs: 3000 });
    BC.bridge.create({ onReady: tr.onReady }).start();
    const sub = { postMessage() {} };
    window.deliver({ data: { __bcHints: 1, from: 'main', frameKey: 'k', frame: 'top', type: 'main/ready', data: { hooks: { gdm: true } } }, source: sub, origin: MEET });
    assert.equal(tr.trackingStatus(), 'starting');
  });

  test('ignores other origins, other senders, no tag, no source, no frameKey', () => {
    const { got, send } = setup();
    send('hook/lost', {}, { origin: 'https://evil.example' });
    send('hook/lost', {}, { origin: 'http://meet.google.com' });
    send('hook/lost', {}, { from: 'page' });
    send('hook/lost', {}, { __bcHints: 2 });
    send('hook/lost', {}, { __bcHints: '1' });
    send('hook/lost', {}, { source: null });
    send('hook/lost', {}, { frameKey: '' });
    send('hook/lost', {}, { frameKey: 7 });
    window.deliver({ data: null, source: window, origin: MEET });
    window.deliver({ data: 'text', source: window, origin: MEET });
    assert.deepEqual(got, []);
  });

  test('passes snapshots and hook/lost with the frameKey', () => {
    const { got, sub, send } = setup();
    const data = { pending: 1, tracks: [] };
    send('share/snapshot', data, { source: sub, frame: 'sub', frameKey: 's1' });
    send('hook/lost', {}, { frameKey: 'k9' });
    assert.deepEqual(got, [
      ['snapshot', 's1', data],
      ['lost', 'k9'],
    ]);
  });

  test('call/pc only from the top frame', () => {
    const { got, sub, send } = setup();
    send('call/pc', { connected: 1, total: 1 }, { source: sub, frame: 'top' });
    send('call/pc', { connected: 1, total: 2 });
    assert.deepEqual(got, [['pc', { connected: 1, total: 2 }]]);
  });

  test('gate/ack goes to the frame that asked, once; only an explicit false skips the pause', () => {
    const { got, sub, send } = setup();
    send('gate/request', { id: 's1-1', surface: 'monitor' }, { source: sub, frame: 'sub', frameKey: 's1' });
    send('gate/request', { id: 't-1', surface: 'window' });
    send('gate/request', { id: 't-2', surface: 'monitor' });
    const [[, k1, d1, reply1], [, , d2, reply2], [, , , reply3]] = got;
    assert.equal(k1, 's1');
    assert.deepEqual(d1, { id: 's1-1', surface: 'monitor' });
    assert.deepEqual(d2, { id: 't-1', surface: 'window' });

    reply1({ closedWindow: false });
    reply1({ closedWindow: true });
    assert.deepEqual(sub.posted, [{ msg: { __bcHints: 1, from: 'page', type: 'gate/ack', data: { id: 's1-1', closedWindow: false } }, origin: MEET }]);

    window.posted.length = 0;
    reply2({ closedWindow: true });
    reply3({});
    assert.deepEqual(
      window.posted.map((p) => p.msg.data),
      [
        { id: 't-1', closedWindow: true },
        { id: 't-2', closedWindow: true },
      ]
    );
  });

  test('gate/request without an id is ignored; a missing surface is unknown', () => {
    const { got, send } = setup();
    send('gate/request', { surface: 'monitor' });
    send('gate/request', { id: 'x' });
    assert.equal(got.length, 1);
    assert.deepEqual(got[0][2], { id: 'x', surface: 'unknown' });
  });

  test("a handler's error does not stop the bridge", () => {
    globalThis.window = fakeWindow();
    const got = [];
    BC.bridge.create({
      onHookLost: () => {
        throw new Error('boom');
      },
      onSnapshot: (k) => got.push(k),
    }).start();
    const msg = (type) => ({ data: { __bcHints: 1, from: 'main', frameKey: 'k', frame: 'top', type, data: {} }, source: window, origin: MEET });
    window.deliver(msg('hook/lost'));
    window.deliver(msg('share/snapshot'));
    assert.deepEqual(got, ['k']);
  });
});
