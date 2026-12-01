// Task 10, privacy: sharing a tab (picker: 'tab'). PRD 1, section 5; design, "Что делает плагин при каждом
// ShareState". PRD 2–5 rerun it: npm run test:privacy.
// The picker selects the tab titled "BC Demo Tab" and waits until such a tab exists: until the demo tab
// is opened, the share stays in "choosing". Steps run in order on one browser.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { launch } from './harness.mjs';
import {
  OBSERVED_SLACK_MS,
  bringToFront,
  noProblems,
  presentedAt,
  showCards,
  sleep,
  startTimeline,
  timeline,
  turnOnWithWindow,
  waitFor,
  waitPanel,
  waitWinMode,
  win,
} from './privacy-helpers.mjs';

describe('privacy: tab', () => {
  let b;
  let meet;
  let start; // timeline index at the start of the share
  let demo; // the demo tab the picker selects
  const log = () => b.evalSW('BC.diagLog.read()');
  const waitExpanded = (ids, timeoutMs = 3000) =>
    waitFor(async () => {
      const w = await win(meet);
      return w && w.mode === 'normal' && JSON.stringify(w.expanded) === JSON.stringify(ids) ? w : null;
    }, timeoutMs, `expanded ${ids}`);

  before(async () => {
    b = await launch({ picker: 'tab' });
    await b.setTestMode(true);
    meet = await b.openMeet();
    await startTimeline(meet);
    await turnOnWithWindow(b, meet);
    await showCards(b, ['optimove.price']);
    await waitExpanded(['optimove.price']);
  });

  after(async () => {
    await b?.close();
  });

  test('while choosing: the window is blank, the panel hidden, a new card waits', async () => {
    start = (await timeline(meet)).length;
    await meet.clickSelector('#presentScreen');
    let w = await waitWinMode(meet, 'blank');
    assert.deepEqual([w.expanded, w.rows, w.text.trim()], [[], [], '']);

    await showCards(b, ['smartico.price']);
    await waitFor(async () => (await meet.evalIso('BC.controller.cards()')).expanded.includes('smartico.price'), 3000, 'card in the list');
    await sleep(1000); // still choosing: the picker waits for the demo tab
    w = await win(meet);
    assert.equal(w?.mode, 'blank');
    assert.deepEqual([w.expanded, w.rows, w.text.trim()], [[], [], '']);
    assert.equal((await meet.panel()).visible, false);

    const tl = (await timeline(meet)).slice(start);
    assert.ok(!tl.some((e) => e.type === 'win:draw' && e.data.cards > 0), 'no card drawn while choosing');
    assert.ok(!tl.some((e) => e.type === 'main:gate/request'));
  });

  test('tab chosen: the cards are back, the picture is not held, a card during the share shows at once', async () => {
    demo = await b.openDemo(); // the picker selects it
    const shown = await presentedAt(meet);
    await waitExpanded(['optimove.price', 'smartico.price']);

    const tl = (await timeline(meet)).slice(start);
    assert.ok(!tl.some((e) => e.type === 'main:gate/request'), 'no gate for a tab');
    const snap = tl.find((e) => e.type === 'main:share/snapshot' && e.data.tracks.some((t) => t.live && t.surface === 'browser'));
    assert.ok(snap, 'snapshot with a live tab picture');
    assert.ok(shown >= snap.at - OBSERVED_SLACK_MS && shown - snap.at < 100, `picture given ${shown - snap.at} ms after the snapshot`);
    assert.ok(!tl.some((e) => e.type === 'win:closed'), 'the window stayed open');

    await showCards(b, ['mindbox.feature']);
    const t0 = Date.now();
    await waitFor(async () => (await win(meet))?.expanded.includes('mindbox.feature'), 1000, 'card visible during the tab share');
    console.log(`# card visible ${Date.now() - t0} ms after it was sent`);
  });

  test('the panel is visible during a tab share: the window closed by someone else -> offer -> Show hints', async () => {
    await meet.evalMain('documentPictureInPicture.window.close()');
    const p = await waitPanel(meet, 'offer-closed');
    assert.ok(p.text.startsWith('The hint window was closed.'), p.text);
    await bringToFront(b, meet); // the manager clicks the panel in the Meet tab
    await meet.clickPanelButton('Show hints');
    await waitWinMode(meet, 'normal');
    await waitFor(async () => !(await meet.panel()).visible, 2000, 'offer gone');
  });

  // Resolves once the tab logged ShareState `state` at or after `since`.
  const waitShareLogged = (state, since) =>
    waitFor(async () => (await log()).some((e) => e.ctx === 'page' && e.type === 'share' && e.data.state === state && e.t >= since), 3000, `ShareState ${state}`);

  test('share stopped: no message on the panel, the window keeps the cards', async () => {
    const since = Date.now();
    await meet.evalMain('stopPresent()');
    await waitShareLogged('none', since);
    await sleep(1000);
    assert.equal((await meet.panel()).visible, false, JSON.stringify(await meet.panel()));
    const w = await win(meet);
    assert.equal(w?.mode, 'normal');
    assert.ok(w.expanded.includes('mindbox.feature'));

    const period = (await log()).filter((e) => e.ctx === 'page' && e.type === 'share/hidden').at(-1);
    assert.equal(period?.data.offer, false, 'only choosing was hidden: no message after');
  });

  test('window closed, offer dismissed with ×, then a tab share: no message after it', async () => {
    await meet.evalMain('documentPictureInPicture.window.close()');
    await waitPanel(meet, 'offer-closed');
    await meet.clickPanelButton('×');
    await waitFor(async () => !(await meet.panel()).visible, 2000, 'offer dismissed');

    const since = Date.now();
    await meet.clickSelector('#presentScreen'); // the demo tab exists: chosen at once
    await presentedAt(meet);
    await waitShareLogged('tab', since);
    await meet.evalMain('stopPresent()');
    await waitShareLogged('none', since);
    await sleep(1000);
    assert.equal((await meet.panel()).visible, false, JSON.stringify(await meet.panel()));
    assert.equal(await win(meet), null, 'our window stays closed');
  });

  // "Плашка на странице Meet": a card came while the window is closed -> the offer; while choosing it waits.
  test('window closed, no message, a card while choosing -> tab chosen: "New hint. The hint window is closed."', async () => {
    await demo.eval(`document.title = 'Not the demo tab'`); // the picker waits for a new one
    const since = Date.now();
    await meet.clickSelector('#presentScreen');
    await waitShareLogged('choosing', since);
    await showCards(b, ['smartico.feature']);
    await waitFor(async () => (await meet.evalIso('BC.controller.cards()')).expanded.includes('smartico.feature'), 3000, 'card in the list');
    await sleep(500);
    assert.equal((await meet.panel()).visible, false, 'nothing on the panel while choosing');

    await b.openDemo(); // the picker selects it
    await presentedAt(meet);
    const p = await waitPanel(meet, 'offer-card');
    assert.ok(p.text.startsWith('New hint. The hint window is closed.'), p.text);
    assert.ok(p.buttons.includes('Show hints'), JSON.stringify(p.buttons));
    assert.equal(await win(meet), null, 'the window does not open by itself');
    const period = await waitFor(
      async () => (await log()).filter((e) => e.ctx === 'page' && e.type === 'share/hidden' && e.t >= since).at(-1),
      3000,
      'hidden period in the log'
    );
    assert.deepEqual([period.data.hiddenCards, period.data.offer], [1, false]);
    await meet.evalMain('stopPresent()');
  });

  test('no plugin errors', () => noProblems(b));
});
