// Session rules: "Сеанс" in docs/design/01-hint-display.md.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServiceWorker, meetSender, settle } from '../helpers/fake-chrome.mjs';

const lastIcon = (fake) => fake.callsTo('action.setIcon').at(-1)[0].path;
const lastTitle = (fake) => fake.callsTo('action.setTitle').at(-1)[0].title;
const sessionMessages = (fake) =>
  fake.callsTo('tabs.sendMessage').filter(([, m]) => m.type === 'SessionState');

test('on start: grey icon and title "off", state off', async () => {
  const { BC, fake } = startServiceWorker();
  await BC.session.init();
  assert.deepEqual((await BC.session.get()).state, 'off');
  assert.deepEqual(BC.session.publicState(), { state: 'off' });
  assert.equal(lastIcon(fake)[16], '/icons/bc-off-16.png');
  assert.deepEqual(Object.keys(lastIcon(fake)), ['16', '32', '48', '128']);
  assert.equal(lastTitle(fake), 'BC assistant: off');
});

test('turn on: callId and startedAt, icon on, SessionState goes to the tab', async () => {
  const { BC, fake } = startServiceWorker();
  const before = Date.now();
  const s = await BC.session.start({ tabId: 7, pageId: 'p1' });
  assert.equal(s.state, 'on');
  assert.match(s.callId, /^[0-9a-f-]{36}$/);
  assert.ok(s.startedAt >= before && s.startedAt <= Date.now());
  assert.equal(s.stopReason, undefined);
  assert.equal(lastIcon(fake)[48], '/icons/bc-on-48.png');
  assert.equal(lastTitle(fake), 'BC assistant: on');
  assert.deepEqual(sessionMessages(fake), [[7, { to: 'page', type: 'SessionState', payload: s }, { frameId: 0 }]]);
  assert.deepEqual(fake.stores.session.get('session'), { ...s, tabId: 7, pageId: 'p1' });
});

test('every turn-on gets a new callId; turn-on again on the same page keeps it', async () => {
  const { BC } = startServiceWorker();
  const a = await BC.session.start({ tabId: 7, pageId: 'p1' });
  assert.deepEqual(await BC.session.start({ tabId: 7, pageId: 'p1' }), a);
  await BC.session.stop('user');
  const b = await BC.session.start({ tabId: 7, pageId: 'p1' });
  assert.notEqual(b.callId, a.callId);
});

for (const reason of ['user', 'call_ended', 'time_limit', 'error']) {
  test(`turn off with reason ${reason}`, async () => {
    const { BC, fake } = startServiceWorker();
    await BC.session.start({ tabId: 7, pageId: 'p1' });
    const s = await BC.session.stop(reason);
    assert.deepEqual(s, { state: 'off', stopReason: reason });
    assert.deepEqual(BC.session.publicState(), s);
    assert.equal(lastIcon(fake)[16], '/icons/bc-off-16.png');
    assert.equal(lastTitle(fake), 'BC assistant: off');
    assert.deepEqual(sessionMessages(fake).at(-1), [7, { to: 'page', type: 'SessionState', payload: s }, { frameId: 0 }]);
  });
}

test('stop with an unknown reason throws; stop when off changes nothing', async () => {
  const { BC, fake } = startServiceWorker();
  await assert.rejects(() => BC.session.stop('bored'), /unknown stop reason/);
  await assert.rejects(() => BC.session.stop(), /unknown stop reason/);
  assert.deepEqual(await BC.session.stop('user'), { state: 'off' });
  assert.deepEqual(sessionMessages(fake), []);
});

test('page/hello: a new page in the session tab ends the call, the same page does not', async () => {
  const { BC } = startServiceWorker();
  const on = await BC.session.start({ tabId: 7, pageId: 'p1' });
  assert.deepEqual(await BC.session.onPageHello({ tabId: 7, pageId: 'p1' }), on);
  assert.deepEqual(await BC.session.onPageHello({ tabId: 8, pageId: 'x' }), { state: 'off' });
  assert.equal(BC.session.publicState().state, 'on');
  assert.deepEqual(await BC.session.onPageHello({ tabId: 7, pageId: 'p2' }), { state: 'off' });
  assert.deepEqual(BC.session.publicState(), { state: 'off', stopReason: 'call_ended' });
});

test('closing the session tab turns off; closing another tab does not', async () => {
  const { BC, fake } = startServiceWorker();
  await BC.session.start({ tabId: 7, pageId: 'p1' });
  fake.chrome.tabs.onRemoved.fire(8, {});
  await settle();
  assert.equal((await BC.session.get()).state, 'on');
  fake.chrome.tabs.onRemoved.fire(7, {});
  await settle();
  assert.deepEqual(BC.session.publicState(), { state: 'off', stopReason: 'call_ended' });
  assert.equal(lastIcon(fake)[16], '/icons/bc-off-16.png');
});

test('turn-on in a second Meet tab turns off the first one', async () => {
  const { BC, fake } = startServiceWorker();
  const first = await BC.session.start({ tabId: 7, pageId: 'p1' });
  const second = await BC.session.start({ tabId: 9, pageId: 'q1' });
  assert.notEqual(second.callId, first.callId);
  const s = await BC.session.get();
  assert.equal(s.tabId, 9);
  const msgs = sessionMessages(fake).slice(1);
  assert.deepEqual(msgs[0], [7, { to: 'page', type: 'SessionState', payload: { state: 'off', stopReason: 'user' } }, { frameId: 0 }]);
  assert.deepEqual(msgs[1][0], 9);
  assert.equal(msgs[1][1].payload.state, 'on');
});

test('starts from two tabs at the same time end with one session', async () => {
  const { BC, fake } = startServiceWorker();
  const [a, b] = await Promise.all([
    fake.dispatch({ to: 'sw', type: 'session/start', payload: { pageId: 'p1' } }, meetSender(7)),
    fake.dispatch({ to: 'sw', type: 'session/start', payload: { pageId: 'q1' } }, meetSender(9)),
  ]);
  assert.equal(a.state, 'on');
  assert.equal(b.state, 'on');
  const s = await BC.session.get();
  assert.equal(s.tabId, 9);
  assert.equal(s.callId, b.callId);
});

test('after a service worker restart the session is still there', async () => {
  const first = startServiceWorker();
  const on = await first.BC.session.start({ tabId: 7, pageId: 'p1' });
  const { BC, fake } = startServiceWorker({ storage: first.fake.stores });
  await BC.session.init();
  assert.deepEqual(BC.session.publicState(), on);
  assert.deepEqual(await BC.session.get(), { ...on, tabId: 7, pageId: 'p1' });
  assert.equal(lastIcon(fake)[16], '/icons/bc-on-16.png');
  assert.equal(lastTitle(fake), 'BC assistant: on');
  // and keeps working: the session tab closes
  fake.chrome.tabs.onRemoved.fire(7, {});
  await settle();
  assert.deepEqual(BC.session.publicState(), { state: 'off', stopReason: 'call_ended' });
});

for (const [name, stored] of [
  ['unknown state', { state: 'maybe', tabId: 7 }],
  ['on without a tab', { state: 'on', callId: 'c1', startedAt: 1, pageId: 'p1' }],
  ['on without a page', { state: 'on', callId: 'c1', startedAt: 1, tabId: 7 }],
  ['on without a callId', { state: 'on', startedAt: 1, tabId: 7, pageId: 'p1' }],
]) {
  test(`a broken stored session counts as off: ${name}`, async () => {
    const first = startServiceWorker();
    first.fake.stores.session.set('session', stored);
    const { BC, fake } = startServiceWorker({ storage: first.fake.stores });
    await BC.session.init();
    assert.deepEqual(BC.session.publicState(), { state: 'off' });
    assert.equal(lastTitle(fake), 'BC assistant: off');
  });
}

test('stop for a tab is checked in the queue: a turn-on elsewhere queued before it survives', async () => {
  const { BC, fake } = startServiceWorker();
  await BC.session.start({ tabId: 7, pageId: 'p1' });
  // tab 9 turns on, and tab 7 leaves its call right after: the late stop of tab 7 must not end tab 9's session
  const [on9, stop7] = await Promise.all([
    BC.session.start({ tabId: 9, pageId: 'q1' }),
    BC.session.stop('call_ended', { tabId: 7 }),
  ]);
  assert.deepEqual(stop7, { state: 'off' });
  assert.deepEqual(BC.session.publicState(), on9);
  assert.equal((await BC.session.get()).tabId, 9);
  assert.equal(lastTitle(fake), 'BC assistant: on');
  // the owner tab can stop it
  assert.deepEqual(await BC.session.stop('call_ended', { tabId: 9 }), { state: 'off', stopReason: 'call_ended' });
});

test('publicState() has only SessionState fields, no tabId or pageId', async () => {
  const { BC } = startServiceWorker();
  await BC.session.start({ tabId: 7, pageId: 'p1' });
  const s = BC.session.publicState();
  assert.deepEqual(Object.keys(s).sort(), ['callId', 'startedAt', 'state']);
  assert.deepEqual(BC.contracts.check.SessionState(s), []);
});

test('onChange: turn on gives one call with the public state and the full state', async () => {
  const { BC } = startServiceWorker();
  const calls = [];
  BC.session.onChange((pub, full) => calls.push([pub, full]));
  const s = await BC.session.start({ tabId: 7, pageId: 'p1' });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0][0], s);
  assert.equal(calls[0][0].state, 'on');
  assert.deepEqual(calls[0][1], { ...s, tabId: 7, pageId: 'p1' });
});

test('onChange: turn off with time_limit gives a call with stopReason', async () => {
  const { BC } = startServiceWorker();
  await BC.session.start({ tabId: 7, pageId: 'p1' });
  const calls = [];
  BC.session.onChange((pub) => calls.push(pub));
  await BC.session.stop('time_limit');
  assert.deepEqual(calls, [{ state: 'off', stopReason: 'time_limit' }]);
});

test('onChange: no call when nothing changed', async () => {
  const { BC } = startServiceWorker();
  await BC.session.start({ tabId: 7, pageId: 'p1' });
  const calls = [];
  BC.session.onChange((pub) => calls.push(pub));
  await BC.session.start({ tabId: 7, pageId: 'p1' }); // same tab and page
  assert.equal(calls.length, 0);
  await BC.session.stop('user');
  assert.equal(calls.length, 1);
  await BC.session.stop('user'); // already off
  assert.equal(calls.length, 1);
});

test('onChange: a failing listener (throws or rejects) does not break the next turn-on', async () => {
  const { BC } = startServiceWorker();
  const errors = [];
  const origError = console.error;
  console.error = (...a) => errors.push(a);
  try {
    const calls = [];
    BC.session.onChange(() => {
      throw new Error('sync boom');
    });
    BC.session.onChange(() => Promise.reject(new Error('async boom')));
    BC.session.onChange((pub) => calls.push(pub.state));
    await BC.session.start({ tabId: 7, pageId: 'p1' });
    await BC.session.stop('user');
    const again = await BC.session.start({ tabId: 7, pageId: 'p1' });
    await settle();
    assert.equal(again.state, 'on');
    assert.deepEqual(calls, ['on', 'off', 'on']);
    assert.equal(errors.length, 6);
  } finally {
    console.error = origError;
  }
});

test('onChange: the session does not wait for a slow listener', async () => {
  const { BC } = startServiceWorker();
  BC.session.onChange(() => new Promise(() => {})); // never resolves
  const s = await BC.session.start({ tabId: 7, pageId: 'p1' });
  assert.equal(s.state, 'on');
});

test('onChange: turn off gives the ended tab and call in prev', async () => {
  const { BC } = startServiceWorker();
  const on = await BC.session.start({ tabId: 7, pageId: 'p1' });
  const calls = [];
  BC.session.onChange((pub, full, prev) => calls.push({ pub, full, prev }));
  await BC.session.stop('user');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].full, { state: 'off', stopReason: 'user' });
  assert.deepEqual(calls[0].prev, { ...on, tabId: 7, pageId: 'p1' });
});

test('onChange: turn on in another tab gives off for the old tab, then on for the new one', async () => {
  const { BC } = startServiceWorker();
  const first = await BC.session.start({ tabId: 7, pageId: 'p1' });
  const calls = [];
  BC.session.onChange((pub, full, prev) => calls.push([pub.state, full.tabId, prev.tabId, prev.callId]));
  const second = await BC.session.start({ tabId: 8, pageId: 'p2' });
  assert.notEqual(second.callId, first.callId);
  assert.deepEqual(calls, [
    ['off', undefined, 7, first.callId],
    ['on', 8, undefined, undefined],
  ]);
});

test('onChange: a listener that changes its arguments does not change what the next one sees', async () => {
  const { BC } = startServiceWorker();
  BC.session.onChange((pub, full, prev) => {
    pub.state = 'x';
    delete full.tabId;
    prev.state = 'x';
  });
  const seen = [];
  BC.session.onChange((pub, full, prev) => seen.push([pub.state, full.tabId, prev.state]));
  await BC.session.start({ tabId: 7, pageId: 'p1' });
  assert.deepEqual(seen, [['on', 7, 'off']]);
  assert.equal((await BC.session.get()).tabId, 7);
});

test('setPresentation: when session is off, nothing changes', async () => {
  const { BC } = startServiceWorker();
  const result = await BC.session.setPresentation({ on: true, callId: 'x' });
  assert.deepEqual(result, { state: 'off' });
  assert.deepEqual(await BC.session.get(), { state: 'off' });
});

test('setPresentation: when callId does not match, nothing changes', async () => {
  const { BC } = startServiceWorker();
  const on = await BC.session.start({ tabId: 7, pageId: 'p1' });
  const result = await BC.session.setPresentation({ on: true, callId: 'wrong' });
  assert.deepEqual(result, on);
  assert.deepEqual(await BC.session.get(), { ...on, tabId: 7, pageId: 'p1' });
});

test('setPresentation: on=true adds presentation to the session and publicState', async () => {
  const { BC, fake } = startServiceWorker();
  const on = await BC.session.start({ tabId: 7, pageId: 'p1' });
  const result = await BC.session.setPresentation({ on: true, callId: on.callId });
  assert.deepEqual(result, { ...on, presentation: true });
  assert.deepEqual(BC.session.publicState(), { ...on, presentation: true });
  assert.deepEqual(await BC.session.get(), { ...on, tabId: 7, pageId: 'p1', presentation: true });
  assert.deepEqual(sessionMessages(fake).at(-1)[1].payload, { ...on, presentation: true });
});

test('setPresentation: on=false removes presentation from the session', async () => {
  const { BC, fake } = startServiceWorker();
  const on = await BC.session.start({ tabId: 7, pageId: 'p1' });
  await BC.session.setPresentation({ on: true, callId: on.callId });
  const result = await BC.session.setPresentation({ on: false, callId: on.callId });
  assert.deepEqual(result, on);
  assert.deepEqual(BC.session.publicState(), on);
  assert.deepEqual((await BC.session.get()).presentation, undefined);
});

test('setPresentation: same value twice does nothing the second time', async () => {
  const { BC, fake } = startServiceWorker();
  const on = await BC.session.start({ tabId: 7, pageId: 'p1' });
  const msgs1 = sessionMessages(fake).length;
  await BC.session.setPresentation({ on: true, callId: on.callId });
  const msgs2 = sessionMessages(fake).length;
  const result = await BC.session.setPresentation({ on: true, callId: on.callId });
  const msgs3 = sessionMessages(fake).length;
  assert.deepEqual(result, { ...on, presentation: true });
  assert.ok(msgs2 > msgs1);
  assert.equal(msgs3, msgs2); // no new message
});

test('setPresentation: does not call onChange listeners', async () => {
  const { BC } = startServiceWorker();
  const on = await BC.session.start({ tabId: 7, pageId: 'p1' });
  const calls = [];
  BC.session.onChange(() => calls.push('change'));
  await BC.session.setPresentation({ on: true, callId: on.callId });
  assert.equal(calls.length, 0);
  await BC.session.setPresentation({ on: false, callId: on.callId });
  assert.equal(calls.length, 0);
});

test('setPresentation: logs the change', async () => {
  const { BC, fake } = startServiceWorker();
  const on = await BC.session.start({ tabId: 7, pageId: 'p1' });
  const logs = [];
  BC.diagLog = { append: (entries) => logs.push(entries) };
  await BC.session.setPresentation({ on: true, callId: on.callId });
  assert.ok(logs.length > 0);
  assert.deepEqual(logs[logs.length - 1][0], { t: logs[logs.length - 1][0].t, type: 'session/presentation', data: { callId: on.callId, on: true } });
});

test('setPresentation: mode survives session restart on same tab and page', async () => {
  const { BC } = startServiceWorker();
  const on = await BC.session.start({ tabId: 7, pageId: 'p1' });
  await BC.session.setPresentation({ on: true, callId: on.callId });
  const stored1 = await BC.session.get();
  assert.equal(stored1.presentation, true);
  const result = await BC.session.start({ tabId: 7, pageId: 'p1' });
  assert.equal(result.presentation, true);
  const stored2 = await BC.session.get();
  assert.equal(stored2.presentation, true);
});

test('setPresentation: mode is cleared on stop', async () => {
  const { BC } = startServiceWorker();
  const on = await BC.session.start({ tabId: 7, pageId: 'p1' });
  await BC.session.setPresentation({ on: true, callId: on.callId });
  assert.equal((await BC.session.get()).presentation, true);
  await BC.session.stop('user');
  assert.equal((await BC.session.get()).presentation, undefined);
});

test('setPresentation: new start does not have mode', async () => {
  const { BC } = startServiceWorker();
  const on1 = await BC.session.start({ tabId: 7, pageId: 'p1' });
  await BC.session.setPresentation({ on: true, callId: on1.callId });
  await BC.session.stop('user');
  const on2 = await BC.session.start({ tabId: 7, pageId: 'p1' });
  assert.notEqual(on2.callId, on1.callId);
  assert.equal((await BC.session.get()).presentation, undefined);
});

test('setPresentation: bad stored presentation:value counts as off', async () => {
  const first = startServiceWorker();
  const on = await first.BC.session.start({ tabId: 7, pageId: 'p1' });
  first.fake.stores.session.set('session', { ...on, tabId: 7, pageId: 'p1', presentation: 'yes' });
  const { BC } = startServiceWorker({ storage: first.fake.stores });
  await BC.session.init();
  assert.deepEqual(BC.session.publicState(), { state: 'off' });
});

// Every way the assistant turns off must take presentation mode with it.
const endings = {
  "stop('user')": (BC) => BC.session.stop('user'),
  "stop('call_ended')": (BC) => BC.session.stop('call_ended'),
  "stop('time_limit')": (BC) => BC.session.stop('time_limit'),
  'onPageHello with a new pageId': (BC) => BC.session.onPageHello({ tabId: 7, pageId: 'p2' }),
  onTabRemoved: (BC) => BC.session.onTabRemoved(7),
  onTabLeftMeet: (BC) => BC.session.onTabLeftMeet(7),
};
for (const [name, end] of Object.entries(endings)) {
  test(`setPresentation: mode is gone after ${name}, and a new start has no mode`, async () => {
    const { BC, fake } = startServiceWorker();
    const on = await BC.session.start({ tabId: 7, pageId: 'p1' });
    await BC.session.setPresentation({ on: true, callId: on.callId });
    await end(BC);
    const stored = await BC.session.get();
    assert.equal(stored.state, 'off');
    assert.equal(stored.presentation, undefined);
    assert.equal(fake.stores.session.get('session').presentation, undefined);
    assert.equal(BC.session.publicState().presentation, undefined);
    const again = await BC.session.start({ tabId: 7, pageId: 'p3' });
    assert.equal(again.presentation, undefined);
    assert.equal((await BC.session.get()).presentation, undefined);
  });
}

test('setPresentation: the icon and its title do not change', async () => {
  const { BC, fake } = startServiceWorker();
  const on = await BC.session.start({ tabId: 7, pageId: 'p1' });
  const icons = fake.callsTo('action.setIcon').length;
  const titles = fake.callsTo('action.setTitle').length;
  await BC.session.setPresentation({ on: true, callId: on.callId });
  await BC.session.setPresentation({ on: false, callId: on.callId });
  assert.equal(fake.callsTo('action.setIcon').length, icons);
  assert.equal(fake.callsTo('action.setTitle').length, titles);
});

test('setPresentation: on must be a boolean', async () => {
  const { BC } = startServiceWorker();
  const on = await BC.session.start({ tabId: 7, pageId: 'p1' });
  for (const bad of ['false', 1, 0, undefined]) {
    await assert.rejects(BC.session.setPresentation({ on: bad, callId: on.callId }), /must be a boolean/);
  }
  assert.equal((await BC.session.get()).presentation, undefined);
});

test('a stored off record with presentation counts as broken: off without the mode', async () => {
  const first = startServiceWorker();
  first.fake.stores.session.set('session', { state: 'off', presentation: true });
  const { BC } = startServiceWorker({ storage: first.fake.stores });
  await BC.session.init();
  assert.deepEqual(BC.session.publicState(), { state: 'off' });
  assert.deepEqual(await BC.session.get(), { state: 'off' });
});
