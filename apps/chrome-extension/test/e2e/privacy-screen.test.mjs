// Task 10, privacy: sharing the entire screen (picker: 'screen'). PRD 1, section 5; design, "Что делает
// плагин при каждом ShareState", "Гейт", "Плашка на странице Meet". PRD 2–5 rerun it: npm run test:privacy.
// Steps run in order on one browser: each one starts from the state the previous one left.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { launch } from './harness.mjs';
import {
  AFTER_SHARE,
  OBSERVED_SLACK_MS,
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

describe('privacy: entire screen', () => {
  let b;
  let meet;
  const log = () => b.evalSW('BC.diagLog.read()');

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

  test('share starts: blank while choosing, panel hidden; screen chosen: window closed before the gate answer, picture held >= 250 ms after it', async () => {
    const start = (await timeline(meet)).length;
    await meet.clickSelector('#presentScreen');
    const shown = await presentedAt(meet);
    await waitNoWindow(meet);
    const tl = (await timeline(meet)).slice(start);
    const at = (i) => `#${i} ${JSON.stringify(tl[i])}`;

    const choosing = tl.findIndex((e) => e.type === 'main:share/snapshot' && e.data.pending === 1);
    const req = tl.findIndex((e) => e.type === 'main:gate/request');
    assert.ok(choosing >= 0, 'a snapshot with pending: 1');
    assert.ok(req > choosing, 'gate/request after choosing started');
    assert.equal(tl[req].data.surface, 'monitor');

    // While choosing (before the picture came): the window went blank — no cards, no text — and never showed hints again.
    const blank = tl.findIndex((e) => e.type === 'win:draw' && e.data.mode === 'blank');
    assert.ok(blank >= 0 && blank < req, `blank before gate/request: blank ${blank}, request ${req}`);
    for (let i = blank; i < tl.length; i++) {
      if (tl[i].type !== 'win:draw') continue;
      assert.equal(tl[i].data.mode, 'blank', at(i));
      assert.equal(tl[i].data.cards, 0, at(i));
      assert.equal(tl[i].data.text, 0, at(i));
    }

    // The gate: our window is gone before the answer, the answer says so, the picture waits 250 ms more.
    const id = tl[req].data.id;
    const ack = tl.findIndex((e) => e.type === 'page:gate/ack' && e.data.id === id);
    const closed = tl.findIndex((e) => e.type === 'win:closed');
    assert.ok(ack > req, 'gate/ack from the content script');
    assert.equal(tl[ack].data.closedWindow, true);
    assert.ok(closed > req && closed < ack, `window closed between the request and the answer: request ${req}, closed ${closed}, ack ${ack}`);
    assert.ok(shown >= tl[ack].at + 250 - OBSERVED_SLACK_MS, `picture given ${shown - tl[ack].at} ms after the answer, want >= 250`);

    // Nothing of the plugin is on the page the whole time.
    assert.ok(!tl.some((e) => e.type === 'panel' && e.data.visible), 'panel never visible');
    assert.ok(!tl.some((e) => e.type === 'win:open' && e.data.ours), 'none of our windows opened');

    const entry = (await log()).find((e) => e.ctx === 'page' && e.type === 'gate' && e.data.id === id);
    assert.ok(entry, 'gate in the log');
    assert.equal(entry.data.closedWindow, true);
    assert.equal(entry.data.surface, 'monitor');
    assert.equal(typeof entry.data.waitedMs, 'number');
    assert.ok(entry.data.waitedMs <= 450 + 50, `waited ${entry.data.waitedMs} ms`);
  });

  test('a card during the share: no window, no panel; window/open answers sharing', async () => {
    const start = (await timeline(meet)).length;
    await showCards(b, ['mindbox.price']);
    await waitFor(async () => (await meet.evalIso('BC.controller.cards()')).expanded.includes('mindbox.price'), 3000, 'card in the list');
    const res = await toTab(b, meet, 'window/open', {}, { userGesture: true });
    assert.deepEqual(res, { ok: false, reason: 'sharing' });
    await sleep(700);
    assert.equal((await meet.pip()).open, false);
    assert.equal((await meet.panel()).visible, false);
    const tl = (await timeline(meet)).slice(start);
    assert.ok(!tl.some((e) => (e.type === 'win:open' && e.data.ours) || (e.type === 'panel' && e.data.visible)), JSON.stringify(tl));
  });

  test('stopPresent(): panel "1 hint was hidden" with Show hints; the click brings the window with this card', async () => {
    await meet.evalMain('stopPresent()');
    const p = await waitPanel(meet, 'offer-after-share');
    assert.ok(p.text.startsWith(AFTER_SHARE('1 hint was hidden')), p.text);
    assert.ok(p.buttons.includes('Show hints'), JSON.stringify(p.buttons));
    assert.equal((await meet.pip()).open, false, 'the window does not come back by itself');

    await meet.clickPanelButton('Show hints');
    const w = await waitWinMode(meet, 'normal');
    assert.deepEqual(w.expanded, ['optimove.price', 'mindbox.price']);
    await waitFor(async () => !(await meet.panel()).visible, 2000, 'offer gone');

    const period = (await log()).filter((e) => e.ctx === 'page' && e.type === 'share/hidden').at(-1);
    assert.equal(period?.data.hiddenCards, 1);
    assert.equal(period?.data.offer, true);
  });

  test('a message on the panel hides as soon as a share starts; no window open -> the picture is not held; after: "hints were hidden"', async () => {
    await meet.evalMain('documentPictureInPicture.window.close()');
    await waitPanel(meet, 'offer-closed');
    const start = (await timeline(meet)).length;
    await meet.clickSelector('#presentScreen');
    const shown = await presentedAt(meet);
    await sleep(500);
    const tl = (await timeline(meet)).slice(start);

    const req = tl.findIndex((e) => e.type === 'main:gate/request');
    const hide = tl.findIndex((e) => e.type === 'panel');
    assert.ok(req >= 0, 'gate/request');
    assert.ok(hide >= 0 && hide < req && tl[hide].data.visible === false, `panel hidden before the picture: ${JSON.stringify(tl)}`);
    assert.ok(!tl.some((e) => e.type === 'panel' && e.data.visible), 'panel stays hidden');
    assert.equal((await meet.panel()).visible, false);

    const ack = tl.find((e) => e.type === 'page:gate/ack' && e.data.id === tl[req].data.id);
    assert.equal(ack?.data.closedWindow, false);
    assert.ok(shown - ack.at < 200, `no window to close: picture given ${shown - ack.at} ms after the answer`);

    await meet.evalMain('stopPresent()');
    const p = await waitPanel(meet, 'offer-after-share');
    assert.ok(p.text.startsWith(AFTER_SHARE('hints were hidden')), p.text);
  });

  // "Гейт": the request and the snapshot may come in any order, so the gate closes the window by itself.
  test('the gate closes the window by itself, before ShareState says screen; after: the offer', async () => {
    await meet.clickPanelButton('Show hints'); // the offer left by the previous step
    await waitWinMode(meet, 'normal');
    // The content script never hears the snapshot with the screen picture: only gate/request tells it.
    // Dropped where the interception posts it (window.top.postMessage): a listener added now would run
    // after the content script's one.
    await meet.evalMain(`(() => {
      const post = window.postMessage;
      window.__restorePost = () => { window.postMessage = post; };
      window.postMessage = function (m, ...rest) {
        if (m && m.__bcHints === 1 && m.type === 'share/snapshot' && m.data.tracks.some((t) => t.live && t.surface === 'monitor')) return;
        return post.call(this, m, ...rest);
      };
    })()`);
    const start = (await timeline(meet)).length;
    await meet.clickSelector('#presentScreen');
    const shown = await presentedAt(meet);
    await waitNoWindow(meet);
    assert.equal((await toTab(b, meet, 'page/status')).share.state, 'choosing', 'the screen snapshot was kept from the content script');

    const tl = (await timeline(meet)).slice(start);
    const req = tl.findIndex((e) => e.type === 'main:gate/request');
    const ack = tl.findIndex((e) => e.type === 'page:gate/ack' && e.data.id === tl[req]?.data.id);
    const closed = tl.findIndex((e) => e.type === 'win:closed');
    assert.ok(req >= 0 && closed > req && ack > closed, `request ${req}, closed ${closed}, ack ${ack}`);
    assert.equal(tl[ack].data.closedWindow, true);
    assert.ok(shown >= tl[ack].at + 250 - OBSERVED_SLACK_MS, `picture given ${shown - tl[ack].at} ms after the answer`);

    await meet.evalMain(`window.__restorePost()`);
    await meet.evalMain('stopPresent()');
    const p = await waitPanel(meet, 'offer-after-share');
    assert.ok(p.text.startsWith(AFTER_SHARE('hints were hidden')), p.text);
  });

  test('no plugin errors', () => noProblems(b));
});
