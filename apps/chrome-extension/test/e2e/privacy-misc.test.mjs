// Task 10, privacy: Meet's own window, broken tracking, turning on during a share, turning on without
// a click, the plugin reloaded under an open window. PRD 1, sections 3–5; design, "Что делает плагин при
// каждом ShareState", "Плашка на странице Meet". PRD 2–5 rerun it: npm run test:privacy.
// picker: 'tab' — the share stays "choosing" until the demo tab exists. Steps run in order on one browser;
// the reload goes last: after it the plugin is gone from every open Meet tab.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { launch } from './harness.mjs';
import {
  bringToFront,
  noProblems,
  presentedAt,
  session,
  sleep,
  startTimeline,
  timeline,
  toTab,
  turnOnWithWindow,
  waitFor,
  waitNoWindow,
  waitPanel,
  waitWinMode,
} from './privacy-helpers.mjs';

describe('privacy: misc', () => {
  let b;
  let meetA;
  const log = () => b.evalSW('BC.diagLog.read()');

  before(async () => {
    b = await launch({ picker: 'tab' });
    await b.setTestMode(true);
  });

  after(async () => {
    await b?.close();
  });

  test('Turn on while choosing: the session is on, no window, no panel; tab chosen -> "The hint window needs one more click."', async () => {
    meetA = await b.openMeet();
    await startTimeline(meetA);
    await meetA.clickSelector('#presentScreen');
    await waitFor(async () => (await toTab(b, meetA, 'page/status')).share?.state === 'choosing', 3000, 'choosing');

    const start = (await timeline(meetA)).length;
    const res = await toTab(b, meetA, 'session/turn-on', {}, { userGesture: true });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal((await session(b)).state, 'on');
    assert.equal((await session(b)).tabId, await meetA.tabId());
    await sleep(700);
    assert.equal((await meetA.pip()).open, false);
    assert.equal((await meetA.panel()).visible, false);

    await b.openDemo(); // the picker selects it
    await presentedAt(meetA);
    const p = await waitPanel(meetA, 'offer-failed');
    assert.ok(p.text.startsWith('The hint window needs one more click.'), p.text);
    assert.ok(!(await timeline(meetA)).slice(start).some((e) => e.type.startsWith('win:') && e.data.ours), 'none of our windows opened during the share');
    await meetA.evalMain('stopPresent()');
  });

  test("Meet's own window pushes ours out -> offer \"The hint window was closed.\" -> Show hints -> ours is back", async () => {
    await bringToFront(b, meetA);
    await meetA.clickPanelButton('Show hints');
    await waitWinMode(meetA, 'normal');
    await waitFor(async () => !(await meetA.panel()).visible, 2000, 'offer gone');

    await meetA.clickSelector('#meetpip');
    await waitFor(async () => {
      const w = await meetA.pip();
      return w.open && !w.ours;
    }, 3000, "Meet's window");
    const p = await waitPanel(meetA, 'offer-closed');
    assert.ok(p.text.startsWith('The hint window was closed.'), p.text);

    await meetA.clickPanelButton('Show hints');
    await waitWinMode(meetA, 'normal');
    await waitFor(async () => !(await meetA.panel()).visible, 2000, 'offer gone');
  });

  test('session/turn-on without a click -> the session is on, the window did not open -> "The hint window needs one more click."', async () => {
    const meetB = await b.openMeet(); // a fresh tab: no click has ever been made in it
    const res = await toTab(b, meetB, 'session/turn-on', {}, { userGesture: false });
    assert.equal(res.ok, true, JSON.stringify(res));
    const p = await waitPanel(meetB, 'offer-failed');
    assert.ok(p.text.startsWith('The hint window needs one more click.'), p.text);
    assert.ok(p.buttons.includes('Show hints'));
    assert.equal((await meetB.pip()).open, false);
    assert.equal((await session(b)).tabId, await meetB.tabId());
  });

  test('breakHook() -> the window closes, page/status.tracking is broken, session/turn-on answers tracking', async () => {
    const meetC = await b.openMeet();
    await turnOnWithWindow(b, meetC);
    await meetC.evalMain('breakHook()');
    await waitNoWindow(meetC, 5000);

    const st = await toTab(b, meetC, 'page/status');
    assert.equal(st.tracking, 'broken');
    assert.equal(st.share.state, 'unknown');
    const res = await toTab(b, meetC, 'session/turn-on', {}, { userGesture: true });
    assert.deepEqual(res, { ok: false, reason: 'tracking' });
    await sleep(500);
    assert.equal((await meetC.pip()).open, false);

    const closed = (await log()).filter((e) => e.ctx === 'page' && e.type === 'window/closed').at(-1);
    assert.deepEqual(closed?.data, { byUs: true, reason: 'privacy' });
  });

  test('chrome.runtime.reload() -> within 3 s the old window is closed and no panel is left', async () => {
    const meetD = await b.openMeet();
    await turnOnWithWindow(b, meetD);
    const meetE = await b.openMeet(); // in a call, the assistant is on in another tab: the reminder shows
    await waitPanel(meetE, 'reminder', 5000);

    // Panel of the page, read from the page world: the plugin's world of an old version may be gone.
    const panelShown = (meet) =>
      meet.evalMain(`(() => {
        const h = document.getElementById('bc-assistant-panel');
        return !!h && getComputedStyle(h).display !== 'none' && h.getClientRects().length > 0;
      })()`);
    assert.equal(await panelShown(meetE), true);

    await b.evalSW('setTimeout(() => chrome.runtime.reload(), 0), true');
    const t0 = Date.now();
    await waitFor(async () => !(await meetD.pip()).open, 3000, 'old window closed');
    await waitFor(async () => !(await panelShown(meetE)), 3000 - (Date.now() - t0), 'no panel');
    console.log(`# window closed and panel gone ${Date.now() - t0} ms after the reload`);
    assert.equal(await panelShown(meetD), false);
    await sleep(2500); // the orphaned scripts must stay quiet: no errors from timers or calls
  });

  test('no plugin errors', () => noProblems(b));
});
