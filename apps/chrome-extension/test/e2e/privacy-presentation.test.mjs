// Task 2, PRD 5: presentation mode in the Meet tab (picker: 'screen'). Rules: docs/design/05-presentation-mode.md,
// "Что меняется во вкладке Meet", "Переходы", "Гейт"; PRD 1 rules without the mode are in privacy-screen.test.mjs.
// PRD 2–5 rerun it: npm run test:privacy. Steps run in order on one browser. Broken tracking stays broken until the
// tab reloads, so the breakHook step and the restart step each open their own Meet tab.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { launch } from './harness.mjs';
import {
  AFTER_SHARE,
  noProblems,
  presentedAt,
  showCards,
  sleep,
  startTimeline,
  timeline,
  toTab,
  turnOnWithWindow,
  waitFor,
  waitNoWindow,
  waitPanel,
  waitWinMode,
  win,
} from './privacy-helpers.mjs';

const BAR = 'Presentation mode: everyone sees hints and transcript';
const TIP = 'Share a tab, not a window';

describe('privacy: presentation mode', () => {
  let b;
  let meet;
  const log = () => b.evalSW('BC.diagLog.read()');
  const session = () => b.evalSW('BC.session.get()');
  // The menu's checkbox: session/presentation for the call that is on.
  const setMode = (on) =>
    b.evalSW(`BC.session.get().then((s) => BC.session.setPresentation({ on: ${on}, callId: s.callId }))`);
  // Both streams of the share are still live: the picture did not stop when our window moved.
  const shareLive = (m) => m.evalMain('window.__streams.length > 0 && window.__streams.every((s) => s.active)');
  const waitBar = (m) =>
    waitFor(
      async () => {
        const w = await win(m);
        return w?.text.startsWith(BAR) ? w : null;
      },
      3000,
      'presentation bar in the window'
    );

  before(async () => {
    b = await launch({ picker: 'screen' });
    await b.setTestMode(true);
    meet = await b.openMeet();
    await startTimeline(meet);
    await turnOnWithWindow(b, meet);
    await showCards(b, ['optimove.price']);
    await waitFor(async () => (await win(meet))?.expanded.includes('optimove.price'), 3000, 'card on screen');
  });

  after(async () => {
    await b?.close();
  });

  test('mode off (PRD 1): the entire screen closes the window; the end of the share offers it back', async () => {
    assert.equal((await session()).presentation, undefined);
    await meet.clickSelector('#presentScreen');
    await presentedAt(meet);
    await waitNoWindow(meet);
    await meet.evalMain('stopPresent()');
    const p = await waitPanel(meet, 'offer-after-share');
    assert.ok(p.text.startsWith(AFTER_SHARE('hints were hidden')), p.text);
    await meet.clickPanelButton('Show hints');
    await waitWinMode(meet, 'normal');
  });

  test('mode on: the window starts with the red bar and has no "share a tab" tip; the journal has the change', async () => {
    await setMode(true);
    assert.equal((await session()).presentation, true);
    const w = await waitBar(meet);
    assert.ok(!w.text.includes(TIP), w.text);
    assert.ok((await log()).some((e) => e.ctx === 'page' && e.type === 'presentation' && e.data.on === true), 'presentation in the log');
  });

  test('the share of the entire screen: no blank, no close, the gate answers at once and the picture is not held', async () => {
    const start = (await timeline(meet)).length;
    await meet.clickSelector('#presentScreen');
    const shown = await presentedAt(meet);
    await sleep(300);
    const tl = (await timeline(meet)).slice(start);
    const req = tl.findIndex((e) => e.type === 'main:gate/request');
    assert.ok(req >= 0, 'gate/request');
    assert.equal(tl[req].data.surface, 'monitor');

    const ack = tl.find((e) => e.type === 'page:gate/ack' && e.data.id === tl[req].data.id);
    assert.equal(ack?.data.closedWindow, false, 'the gate keeps the window');
    assert.ok(shown - tl[req].at < 100, `picture given ${shown - tl[req].at} ms after the gate request, want < 100`);
    assert.ok(!tl.some((e) => e.type === 'win:draw' && e.data.mode === 'blank'), 'the window never went blank');
    assert.ok(!tl.some((e) => e.type === 'win:closed'), 'the window never closed');
    assert.ok((await meet.pip()).ours, 'our window is open');

    const entry = (await log()).find((e) => e.ctx === 'page' && e.type === 'gate' && e.data.id === tl[req].data.id);
    assert.equal(entry?.data.presentation, true, 'gate in the log says presentation');
    assert.equal(entry?.data.closedWindow, false);
  });

  test('a card during the share shows in the window; no offer on the panel', async () => {
    await showCards(b, ['mindbox.price']);
    await waitFor(async () => (await win(meet))?.expanded.includes('mindbox.price'), 3000, 'card in the window');
    assert.equal((await meet.panel()).visible, false);
  });

  test('the share ends: no offer after the share; the window keeps its cards and the bar', async () => {
    await meet.evalMain('stopPresent()');
    await sleep(1000);
    assert.equal((await meet.panel()).visible, false);
    const w = await win(meet);
    assert.ok(w.expanded.includes('optimove.price') && w.expanded.includes('mindbox.price'), JSON.stringify(w.expanded));
    assert.ok(w.text.startsWith(BAR), w.text);
  });

  test('Meet takes the place of our window during the share: the offer shows at once, Show hints brings it back, the share goes on', async () => {
    await meet.clickSelector('#presentScreen');
    await presentedAt(meet);
    await meet.clickSelector('#meetpip');
    await waitFor(async () => {
      const p = await meet.pip();
      return p.open && !p.ours;
    }, 3000, 'Meet window replaced ours');
    const offer = await waitPanel(meet, 'offer-closed');
    assert.ok(offer.text.includes('The hint window was closed.'), offer.text);
    assert.ok(await shareLive(meet), 'the share goes on');

    await meet.clickPanelButton('Show hints');
    await waitWinMode(meet, 'normal');
    assert.equal((await meet.pip()).ours, true);
    assert.ok(await shareLive(meet), 'the share goes on after Show hints');
    await waitFor(async () => !(await meet.panel()).visible, 2000, 'offer gone');

    await meet.evalMain('stopPresent()');
    await sleep(1000);
    assert.equal((await meet.panel()).visible, false);
  });

  test('mode turned off during the share: the window closes within 500 ms; a card is hidden; the end says "1 hint was hidden"', async () => {
    await meet.clickSelector('#presentScreen');
    await presentedAt(meet);
    assert.ok(await win(meet), 'window open during presentation');

    await setMode(false);
    await waitNoWindow(meet, 500);
    assert.equal((await meet.panel()).visible, false);
    assert.equal((await session()).presentation, undefined);

    await showCards(b, ['smartico.price']);
    await waitFor(async () => (await meet.evalIso('BC.controller.cards()')).expanded.includes('smartico.price'), 3000, 'card in the list');
    assert.deepEqual(await toTab(b, meet, 'window/open', {}, { userGesture: true }), { ok: false, reason: 'sharing' });
    assert.equal((await meet.pip()).open, false);

    await meet.evalMain('stopPresent()');
    const p = await waitPanel(meet, 'offer-after-share');
    assert.ok(p.text.startsWith(AFTER_SHARE('1 hint was hidden')), p.text);
    await meet.clickPanelButton('Show hints');
    const w = await waitWinMode(meet, 'normal');
    assert.ok(w.expanded.includes('smartico.price'), JSON.stringify(w.expanded));
    assert.ok(!w.text.startsWith(BAR), 'no bar without the mode');
    assert.ok(
      (await log()).some((e) => e.ctx === 'page' && e.type === 'presentation' && e.data.on === false),
      'presentation off in the log'
    );
  });

  test('mode turned on during a hidden period: no "hidden N"; the closed window is offered back during the share', async () => {
    await meet.clickSelector('#presentScreen');
    await presentedAt(meet);
    await waitNoWindow(meet); // mode off: the gate closed the window
    await showCards(b, ['optimove.price']);
    await waitFor(async () => (await meet.evalIso('BC.controller.cards()')).expanded.includes('optimove.price'), 3000, 'hidden card in the list');

    const t0 = Date.now();
    await setMode(true);
    const offer = await waitPanel(meet, 'offer-closed');
    assert.ok(offer.text.includes('The hint window was closed.'), offer.text);
    const ended = await waitFor(
      async () => (await log()).find((e) => e.ctx === 'page' && e.type === 'share/hidden' && e.t >= t0),
      3000,
      'share/hidden in the log'
    );
    assert.equal(ended.data.hiddenCards, 1);

    await meet.evalMain('stopPresent()');
    await sleep(1000);
    const p = await meet.panel();
    assert.ok(p.kind !== 'offer-after-share' && !p.text.includes('hidden'), JSON.stringify(p));
    await meet.clickPanelButton('Show hints');
    await waitBar(meet);
  });

  test('tracking broken with the mode on: the window stays and gets cards; the mode off closes it', async () => {
    meet = await b.openMeet(); // a new tab: broken tracking would stay broken in the old one
    await turnOnWithWindow(b, meet);
    await setMode(true);
    await waitBar(meet);

    await meet.evalMain('breakHook()');
    await waitFor(async () => (await toTab(b, meet, 'page/status')).tracking === 'broken', 8000, 'tracking broken');
    await sleep(500);
    assert.equal((await meet.pip()).ours, true, 'the window stays while tracking is broken');

    await showCards(b, ['optimove.integrations']);
    await waitFor(async () => (await win(meet))?.expanded.includes('optimove.integrations'), 3000, 'card with broken tracking');

    await setMode(false);
    await waitNoWindow(meet, 1000);
    const closed = (await log()).filter((e) => e.ctx === 'page' && e.type === 'window/closed').at(-1);
    assert.deepEqual(closed?.data, { byUs: true, reason: 'privacy' });
  });

  test('the mode does not survive the assistant: turned off and on again, a share closes the window as in PRD 1', async () => {
    meet = await b.openMeet();
    await startTimeline(meet);
    await turnOnWithWindow(b, meet);
    await setMode(true);
    await waitBar(meet);

    await b.evalSW(`BC.session.stop('user')`);
    await turnOnWithWindow(b, meet);
    assert.equal((await session()).presentation, undefined, 'the new session has no mode');
    assert.equal((await win(meet)).text.startsWith(BAR), false);

    const start = (await timeline(meet)).length;
    await meet.clickSelector('#presentScreen');
    await presentedAt(meet);
    await waitNoWindow(meet);
    const tl = (await timeline(meet)).slice(start);
    const req = tl.findIndex((e) => e.type === 'main:gate/request');
    const ack = tl.find((e) => e.type === 'page:gate/ack' && e.data.id === tl[req]?.data.id);
    assert.equal(ack?.data.closedWindow, true, 'the gate closed the window');

    await meet.evalMain('stopPresent()');
    const p = await waitPanel(meet, 'offer-after-share');
    assert.ok(p.text.startsWith(AFTER_SHARE('hints were hidden')), p.text);
  });

  test('the assistant turns off in the mode during the share: the panel stays hidden until the share ends', async () => {
    await meet.clickPanelButton('Show hints');
    await waitWinMode(meet, 'normal');
    await setMode(true);
    await waitBar(meet);
    await meet.clickSelector('#presentScreen');
    await presentedAt(meet);
    assert.equal((await meet.pip()).ours, true, 'window open during presentation');

    await b.evalSW(`BC.session.stop('time_limit')`);
    await waitNoWindow(meet);
    await sleep(1000); // the "turned off" notice waits for the settings
    assert.equal((await meet.panel()).visible, false, 'nothing on the panel during the share');

    await meet.evalMain('stopPresent()');
    const p = await waitPanel(meet, 'stopped');
    assert.ok(p.text.startsWith('The assistant turned off'), p.text);
  });

  test('no plugin errors', () => noProblems(b));
});
