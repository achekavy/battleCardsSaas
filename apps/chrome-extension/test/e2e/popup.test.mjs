// Task 11: the toolbar menu (pages/popup.html). Chrome can't open the real toolbar popup in tests,
// so the menu is opened as a plugin page in a separate window, and the Meet tab is passed to
// BC.popup.refresh(tab). Steps run in order on one browser: each starts from the state the previous one left.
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

const MEET_URL = 'https://meet.google.com/abc-defg-hij';

describe('toolbar menu', () => {
  let b;
  let meet;
  let meetId;
  let demoId;

  const openMenu = () => b.openExtPage('pages/popup.html', { newWindow: true });
  // What the menu shows now.
  const shown = (ext) =>
    ext.eval(`({
      state: document.body.dataset.state ?? null,
      text: document.getElementById('status').textContent,
      buttons: [...document.querySelectorAll('#actions button')].map((b) => b.textContent),
    })`);
  // refresh(tab) in the menu, then what it shows.
  async function menuFor(ext, tab) {
    await ext.eval(`BC.popup.refresh(${JSON.stringify(tab)})`);
    return shown(ext);
  }
  const ourWindow = async () => {
    const p = await meet.pip();
    return p.open && p.ours;
  };
  // Calls BC.popup.<fn>(tabId) like a click in the menu. On {ok: true} the menu closes itself,
  // so the answer may never come back: then null.
  async function clickCommand(ext, fn, tabId) {
    try {
      return await ext.eval(`BC.popup.${fn}(${tabId})`, { userGesture: true });
    } catch (e) {
      if (/closed|Target|Session|not found|Cannot find context/i.test(String(e.message))) return null;
      throw e;
    }
  }
  // Clicks the menu's own button like the manager: the command that needs the click must be sent
  // synchronously inside the click handler, before any await. Resolves with whether it was.
  const clickSendsAtOnce = (ext, label) =>
    ext.eval(
      `(() => {
        let sent = false;
        const real = chrome.tabs.sendMessage;
        chrome.tabs.sendMessage = function (...a) { sent = true; return real.apply(this, a); };
        [...document.querySelectorAll('#actions button')].find((e) => e.textContent === ${JSON.stringify(label)}).click();
        chrome.tabs.sendMessage = real;
        return sent;
      })()`,
      { userGesture: true }
    );
  // Waits for our window; if the click did not reach the tab, the panel offers one more click.
  async function windowOpenedBy(what) {
    for (let i = 0; i < 10; i++) {
      if (await ourWindow()) return 'gesture';
      await sleep(100);
    }
    await meet.clickPanelButton('Show hints');
    await waitFor(ourWindow, 3000, `our window after ${what}`);
    return 'offer-click';
  }

  before(async () => {
    b = await launch();
    meet = await b.openMeet();
    meetId = await meet.tabId();
    await b.openDemo(); // now the active tab of its window
    demoId = await b.evalSW(
      `chrome.tabs.query({ active: true }).then((tabs) => tabs.find((t) => !t.url)?.id ?? null)`
    );
    assert.ok(demoId, 'demo tab id');
    await waitFor(async () => (await meet.evalIso('BC.controller ? true : false')) === true, 5000, 'controller');
  });

  after(async () => {
    await b?.close();
  });

  test('a non-Meet tab: text about the call and Go to Meet tab', async () => {
    const ext = await openMenu();
    const m = await menuFor(ext, { id: demoId });
    assert.equal(m.state, 'not-call');
    assert.equal(m.text, 'Open your Google Meet call and click the BC icon there.');
    assert.deepEqual(m.buttons, ['Go to Meet tab']);
    await ext.eval(`document.querySelector('#actions button').click()`).catch(() => {}); // the menu closes itself
    await waitFor(() => b.evalSW(`chrome.tabs.get(${meetId}).then((t) => t.active)`), 3000, 'Meet tab active');
    await ext.close();
  });

  test('a Meet tab without the content script: Reload the Meet tab', async () => {
    const ext = await openMenu();
    const m = await menuFor(ext, { id: demoId, url: MEET_URL });
    assert.equal(m.state, 'reload');
    assert.equal(m.text, 'Reload the Meet tab to use the assistant.');
    assert.deepEqual(m.buttons, ['Reload Meet tab']);
    // a Meet page that is not a call (the start page), opened before the plugin: not "reload"
    assert.equal((await menuFor(ext, { id: demoId, url: 'https://meet.google.com/landing' })).state, 'not-call');
    await ext.close();
  });

  test('test hints are absent without test mode', async () => {
    const ext = await openMenu();
    await menuFor(ext, { id: meetId, url: MEET_URL });
    assert.equal(await ext.eval(`document.getElementById('test').hidden`), true);
    assert.equal(await ext.eval(`document.querySelectorAll('#test-cards button').length`), 0);
    await ext.close();
  });

  test('off: Turn on opens the hint window', async () => {
    const ext = await openMenu();
    const m = await menuFor(ext, { id: meetId, url: MEET_URL });
    assert.equal(m.state, 'off');
    assert.equal(m.text, 'Assistant is off.');
    assert.deepEqual(m.buttons, ['Turn on']);
    assert.equal(await clickSendsAtOnce(ext, 'Turn on'), true, 'session/turn-on is sent inside the click');
    console.log(`# Turn on opened the window by: ${await windowOpenedBy('Turn on')}`);
    await waitFor(async () => (await b.evalSW('BC.session.get()')).state === 'on', 3000, 'session on');
    await ext.close();
  });

  test('on, window open: only Turn off', async () => {
    const ext = await openMenu();
    const m = await menuFor(ext, { id: meetId, url: MEET_URL });
    assert.equal(m.state, 'on');
    assert.equal(m.text, 'Assistant is on.');
    assert.deepEqual(m.buttons, ['Turn off']);
    await ext.close();
  });

  test('on, window closed: Show hint window brings it back', async () => {
    await meet.evalMain('documentPictureInPicture.window.close()');
    await waitFor(async () => !(await meet.pip()).open, 3000, 'window closed');
    const ext = await openMenu();
    const m = await menuFor(ext, { id: meetId, url: MEET_URL });
    assert.equal(m.state, 'on-closed');
    assert.deepEqual(m.buttons, ['Show hint window', 'Turn off']);
    assert.equal(await clickSendsAtOnce(ext, 'Show hint window'), true, 'window/open is sent inside the click');
    console.log(`# Show hint window opened the window by: ${await windowOpenedBy('Show hint window')}`);
    await ext.close();
  });

  test('another Meet tab while on: the assistant is on in another tab', async () => {
    const other = await b.openMeet();
    const otherId = await other.tabId();
    const ext = await openMenu();
    const m = await menuFor(ext, { id: otherId, url: MEET_URL });
    assert.equal(m.state, 'other-tab');
    assert.equal(m.text, 'The assistant is on in another Meet tab.');
    assert.deepEqual(m.buttons, ['Turn off']);
    await ext.close();
    await b.evalSW(`chrome.tabs.remove(${otherId})`);
  });

  test('test mode: 9 cards and two pairs, disabled while off', async () => {
    await b.setTestMode(true);
    await b.evalSW(`BC.session.stop('user')`);
    const ext = await openMenu();
    await waitFor(() => ext.eval(`!document.getElementById('test').hidden`), 3000, 'test hints shown');
    await menuFor(ext, { id: meetId, url: MEET_URL });
    const t = await ext.eval(`({
      rows: [...document.querySelectorAll('#test-cards span')].map((e) => e.textContent),
      cardButtons: [...document.querySelectorAll('#test-cards button')].map((e) => e.textContent),
      pairs: [...document.querySelectorAll('#test > .buttons button')].map((e) => e.textContent),
      disabled: [...document.querySelectorAll('#test button')].every((e) => e.disabled),
      note: document.getElementById('test-off').hidden ? null : document.getElementById('test-off').textContent,
    })`);
    assert.deepEqual(t.rows, [
      'Mindbox · Price',
      'Mindbox · Integrations',
      'Mindbox · Feature',
      'Smartico · Price',
      'Smartico · Integrations',
      'Smartico · Feature',
      'Optimove · Price',
      'Optimove · Integrations',
      'Optimove · Feature',
    ]);
    assert.deepEqual(t.cardButtons, Array(9).fill(['Show', 'In 5 s']).flat());
    assert.deepEqual(t.pairs, ['Two at once', 'Two in 5 s']);
    assert.equal(t.disabled, true, 'buttons are disabled while the assistant is off');
    assert.equal(t.note, 'Turn the assistant on to test hints.');
    await ext.close();
  });

  test('test mode: In 5 s, menu closed at once — the card comes in 5 ± 1 s', async () => {
    console.log(`# Turn on opened the window by: ${await b.turnOn(meet)}`);
    const ext = await openMenu();
    await menuFor(ext, { id: meetId, url: MEET_URL });
    await waitFor(() => ext.eval(`!document.querySelector('#test-cards button').disabled`), 3000, 'test hints enabled');
    const clicked = await ext.eval(`(() => {
      const label = [...document.querySelectorAll('#test-cards span')].find((e) => e.textContent === 'Smartico · Feature');
      label.nextElementSibling.nextElementSibling.click(); // In 5 s
      return Date.now();
    })()`);
    await ext.close();
    const cardShown = () =>
      meet.evalMain(`!!documentPictureInPicture.window?.document.querySelector('.card[data-card-id="smartico.feature"]')`);
    await waitFor(cardShown, 7000, 'card smartico.feature in the window');
    const delay = Date.now() - clicked;
    console.log(`# In 5 s: the card came after ${delay} ms`);
    assert.ok(delay >= 4000 && delay <= 6000, `delay ${delay} ms`);
  });

  test('Turn off', async () => {
    const ext = await openMenu();
    await menuFor(ext, { id: meetId, url: MEET_URL });
    const state = await ext.eval('BC.popup.turnOff()');
    assert.equal(state, 'off');
    assert.equal((await b.evalSW('BC.session.get()')).state, 'off');
    await waitFor(async () => !(await meet.pip()).open, 3000, 'window closed after Turn off');
    await ext.close();
  });

  test('tracking broken: the warning, Turn off while on, never Turn on', async () => {
    console.log(`# Turn on opened the window by: ${await b.turnOn(meet)}`);
    await meet.evalMain('breakHook()');
    const ext = await openMenu();
    // the interception notices the swap within a few seconds
    const m = await waitFor(async () => {
      const s = await menuFor(ext, { id: meetId, url: MEET_URL });
      return s.state === 'broken' ? s : null;
    }, 6000, 'menu shows broken tracking');
    assert.equal(
      m.text,
      "Hints are off on this page: the assistant can't watch screen sharing. Reload the Meet tab, then turn the assistant on."
    );
    assert.deepEqual(m.buttons, ['Reload Meet tab', 'Turn off']);
    assert.equal(await ext.eval('BC.popup.turnOff()'), 'broken');
    assert.equal((await b.evalSW('BC.session.get()')).state, 'off');
    assert.deepEqual((await shown(ext)).buttons, ['Reload Meet tab']);
    // A Turn on that was already on screen: the tab refuses, the menu shows the warning.
    const res = await clickCommand(ext, 'turnOn', meetId);
    assert.deepEqual(res, { ok: false, reason: 'tracking' });
    assert.equal((await shown(ext)).state, 'broken');
    assert.equal(await ourWindow(), false);
    await ext.close();
  });

  test('no plugin errors', () => {
    assert.deepEqual(b.problems, []);
  });
});
