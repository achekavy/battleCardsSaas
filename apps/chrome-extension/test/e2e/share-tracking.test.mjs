// Task 6: bridge.js + share-tracker.js in the plugin's world of the Meet tab, against the real interception.
// The test wires them itself (the controller does it from task 9 on). It answers gate/request with
// closedWindow: false: there is no hint window here. If the controller answers too, the first answer wins.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { launch } from './harness.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, timeoutMs, what) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > timeoutMs) throw new Error(`timeout: ${what}`);
    await sleep(50);
  }
}

// Created after the page has loaded: the interception's first main/ready is missed, so readiness
// must come from the answer to start()'s main/ping.
const WIRE = `(() => {
  const tr = BC.shareTracker.create();
  const t = (window.__bcTest = { tr, states: [] });
  tr.subscribe((s) => t.states.push(s.state));
  BC.bridge.create({
    onReady: tr.onReady,
    onSnapshot: tr.onSnapshot,
    onHookLost: tr.onHookLost,
    onGateRequest: (frameKey, req, reply) => reply({ closedWindow: false }),
  }).start();
  setInterval(() => tr.tick(), 1000);
})()`;

const states = (meet) => meet.evalIso(`window.__bcTest.states`);
const status = (meet) => meet.evalIso(`window.__bcTest.tr.trackingStatus()`);
const waitState = (meet, state, timeoutMs = 5000) =>
  waitFor(async () => (await states(meet)).at(-1) === state, timeoutMs, `ShareState ${state}`);

async function openWired(b) {
  const meet = await b.openMeet();
  await meet.evalIso(WIRE);
  await waitState(meet, 'none', 2000);
  assert.equal(await status(meet), 'ok');
  return meet;
}

describe('entire screen', () => {
  let b;
  before(async () => {
    b = await launch({ picker: 'screen' });
  });
  after(async () => {
    if (b) await b.close();
  });

  test('none -> choosing -> screen -> none after stopPresent()', async () => {
    const meet = await openWired(b);
    await meet.clickSelector('#presentScreen');
    await waitState(meet, 'screen');
    await waitFor(() => meet.evalMain(`window.__presentedAt`), 5000, 'Meet got the picture');
    await meet.evalMain(`stopPresent()`);
    await waitState(meet, 'none', 2000);
    assert.deepEqual(await states(meet), ['none', 'choosing', 'screen', 'none']);
    assert.equal(await status(meet), 'ok');
  });

  test('breakHook() -> unknown, tracking broken', async () => {
    const meet = await openWired(b);
    await meet.evalMain(`breakHook()`);
    await waitState(meet, 'unknown', 5000);
    assert.equal(await status(meet), 'broken');
    assert.equal(await meet.evalIso(`window.__bcTest.tr.isReliable()`), false);
    assert.deepEqual(await states(meet), ['none', 'unknown']);
  });

  test('no errors in plugin contexts', () => {
    assert.deepEqual(b.problems, []);
  });
});

describe('tab', () => {
  let b;
  before(async () => {
    b = await launch({ picker: 'tab' });
  });
  after(async () => {
    if (b) await b.close();
  });

  test('none -> choosing -> tab -> none after stopPresent()', async () => {
    await b.openDemo(); // the tab the picker selects
    const meet = await openWired(b);
    // #presentScreen: with preferCurrentTab (#present) Chrome does not pick the tab by title (README).
    await meet.clickSelector('#presentScreen');
    await waitState(meet, 'tab');
    await meet.evalMain(`stopPresent()`);
    await waitState(meet, 'none', 2000);
    assert.deepEqual(await states(meet), ['none', 'choosing', 'tab', 'none']);
  });

  test('no errors in plugin contexts', () => {
    assert.deepEqual(b.problems, []);
  });
});
