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
const KEY_NOTE = 'The assistant turned off: the AssemblyAI key is wrong. Enter a new key in BC Settings, then turn it on again.';
const LIMIT_NOTE = 'The assistant turned off: 2 hours have passed. Turn it on again if the call is still going.';

describe('toolbar menu', () => {
  let b;
  let meet;
  let meetId;
  let demoId;

  // The menu opens with the microphone granted, so Turn on does not open the microphone page;
  // the tests that need another answer change it in the menu page.
  async function openMenu() {
    const ext = await b.openExtPage('pages/popup.html', { newWindow: true });
    await ext.eval(`navigator.permissions.query = async () => ({ state: 'granted' })`);
    return ext;
  }
  // What the menu shows now.
  const shown = (ext) =>
    ext.eval(`({
      state: document.body.dataset.state ?? null,
      text: document.getElementById('status').textContent,
      reason: document.getElementById('reason').hidden ? null : document.getElementById('reason').textContent,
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
  // Clicks the menu's own button like the manager. The commands that need the click (`watched`, as
  // "namespace.function") must be called synchronously inside the click handler, before any await.
  // Resolves with whether all of them were.
  const clickSendsAtOnce = (ext, label, watched = ['tabs.sendMessage']) =>
    ext.eval(
      `(() => {
        const watched = ${JSON.stringify(watched)};
        const hits = new Set();
        const restore = watched.map((path) => {
          const [ns, fn] = path.split('.');
          const real = chrome[ns][fn];
          chrome[ns][fn] = function (...a) { hits.add(path); return real.apply(this, a); };
          return () => { chrome[ns][fn] = real; };
        });
        try {
          [...document.querySelectorAll('#actions button')].find((e) => e.textContent === ${JSON.stringify(label)}).click();
        } finally {
          restore.forEach((r) => r());
        }
        return watched.every((p) => hits.has(p));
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
  // Tabs of the microphone page (pages/mic.html), as the service worker sees them.
  const micTabs = () =>
    b.evalSW(
      `chrome.tabs.query({}).then((ts) => ts.filter((t) => (t.url || '').startsWith(chrome.runtime.getURL('pages/mic.html'))).map((t) => t.id))`
    );
  // Records the stream ids the service worker receives from the menu (wrapped in place, same call).
  const recordStreamIds = () =>
    b.evalSW(`(() => {
      const real = BC.audioControl.onStreamId;
      globalThis.__streamIds = [];
      BC.audioControl.onStreamId = (p) => { globalThis.__streamIds.push(p); return real(p); };
    })()`);

  before(async () => {
    b = await launch();
    meet = await b.openMeet();
    meetId = await meet.tabId();
    await b.openDemo(); // now the active tab of its window
    demoId = await b.evalSW(
      `chrome.tabs.query({ active: true }).then((tabs) => tabs.find((t) => !t.url)?.id ?? null)`
    );
    assert.ok(demoId, 'demo tab id');
    await b.evalSW(`chrome.storage.local.set({ assemblyaiKey: 'test-key' })`); // a fake key: the menu needs one to turn on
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

  test('no key: Settings instead of Turn on', async () => {
    await b.evalSW(`chrome.storage.local.remove('assemblyaiKey')`);
    try {
      const ext = await openMenu();
      const m = await menuFor(ext, { id: meetId, url: MEET_URL });
      assert.equal(m.state, 'no-key');
      assert.equal(m.text, 'Add your AssemblyAI key in Settings to use the assistant.');
      assert.deepEqual(m.buttons, ['Settings']);
      assert.equal(m.reason, null);
      await ext.close();
    } finally {
      await b.evalSW(`chrome.storage.local.set({ assemblyaiKey: 'test-key' })`);
    }
  });

  test('test hints and Live transcript are absent without test mode', async () => {
    const ext = await openMenu();
    await menuFor(ext, { id: meetId, url: MEET_URL });
    assert.equal(await ext.eval(`document.getElementById('test').hidden`), true);
    assert.equal(await ext.eval(`document.querySelectorAll('#test-cards button').length`), 0);
    assert.equal(await ext.eval(`document.getElementById('live').hidden`), true);
    await ext.close();
  });

  test('off: Turn on opens the hint window and sends the stream id; no microphone page', async () => {
    const ext = await openMenu();
    const m = await menuFor(ext, { id: meetId, url: MEET_URL });
    assert.equal(m.state, 'off');
    assert.equal(m.text, 'Assistant is off.');
    assert.equal(m.reason, null);
    assert.deepEqual(m.buttons, ['Turn on']);
    await recordStreamIds();
    assert.equal(
      await clickSendsAtOnce(ext, 'Turn on', ['tabs.sendMessage', 'tabCapture.getMediaStreamId']),
      true,
      'session/turn-on and the stream id are sent inside the click'
    );
    console.log(`# Turn on opened the window by: ${await windowOpenedBy('Turn on')}`);
    await waitFor(async () => (await b.evalSW('BC.session.get()')).state === 'on', 3000, 'session on');
    // the stream id: in headless Chrome tabCapture refuses ("not invoked"), so the menu sends the error
    const ids = await waitFor(async () => {
      const list = await b.evalSW('globalThis.__streamIds');
      return list.length ? list : null;
    }, 3000, 'audio/stream-id');
    assert.equal(ids.length, 1);
    assert.equal(ids[0].tabId, meetId);
    assert.ok(typeof ids[0].streamId === 'string' || typeof ids[0].error === 'string', 'a stream id or an error');
    console.log(`# audio/stream-id: ${ids[0].streamId ? 'stream id' : `error: ${ids[0].error}`}`);
    assert.deepEqual(await micTabs(), [], 'microphone granted: no microphone page');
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

  test('test mode: 12 cards, two pairs and Live transcript, disabled while off', async () => {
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
      live: document.getElementById('live').hidden,
    })`);
    assert.deepEqual(t.rows, [
      'Mindbox · Summary',
      'Mindbox · Price',
      'Mindbox · Integrations',
      'Mindbox · Feature',
      'Smartico · Summary',
      'Smartico · Price',
      'Smartico · Integrations',
      'Smartico · Feature',
      'Optimove · Summary',
      'Optimove · Price',
      'Optimove · Integrations',
      'Optimove · Feature',
    ]);
    assert.deepEqual(t.cardButtons, Array(12).fill(['Show', 'In 5 s']).flat());
    assert.deepEqual(t.pairs, ['Two at once', 'Two in 5 s']);
    assert.equal(t.disabled, true, 'buttons are disabled while the assistant is off');
    assert.equal(t.note, 'Turn the assistant on to test hints.');
    assert.equal(t.live, false, 'Live transcript is shown in test mode');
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

  test('microphone not allowed: Turn on still turns on, and opens the microphone page for this tab', async () => {
    const ext = await openMenu();
    await menuFor(ext, { id: meetId, url: MEET_URL });
    await ext.eval(`navigator.permissions.query = async () => ({ state: 'prompt' })`);
    assert.equal(await clickSendsAtOnce(ext, 'Turn on'), true);
    const [micTab] = await waitFor(async () => {
      const ids = await micTabs();
      return ids.length ? ids : null;
    }, 3000, 'microphone page');
    const url = await b.evalSW(`chrome.tabs.get(${micTab}).then((t) => t.url)`);
    assert.ok(url.endsWith(`/pages/mic.html?tab=${meetId}`), url);
    await waitFor(async () => (await b.evalSW('BC.session.get()')).state === 'on', 3000, 'session on');
    await b.evalSW(`chrome.tabs.remove(${micTab})`);
    await ext.close();
    await b.evalSW(`BC.session.stop('user')`);
  });

  test('stopped by the time limit: the line under "Assistant is off."', async () => {
    console.log(`# Turn on opened the window by: ${await b.turnOn(meet)}`);
    await b.evalSW(`BC.session.stop('time_limit', { tabId: ${meetId} })`);
    const ext = await openMenu();
    const m = await menuFor(ext, { id: meetId, url: MEET_URL });
    assert.equal(m.state, 'off');
    assert.equal(m.text, 'Assistant is off.');
    assert.equal(m.reason, LIMIT_NOTE);
    assert.deepEqual(m.buttons, ['Turn on']);
    await ext.close();
  });

  test('test mode with a 2-minute test limit: the line says 2 minutes', async () => {
    await b.evalSW(`chrome.storage.local.set({ testMode: true, testSessionLimitMs: 120000 })`);
    try {
      console.log(`# Turn on opened the window by: ${await b.turnOn(meet)}`);
      await b.evalSW(`BC.session.stop('time_limit', { tabId: ${meetId} })`);
      const ext = await openMenu();
      const m = await menuFor(ext, { id: meetId, url: MEET_URL });
      assert.equal(m.reason, LIMIT_NOTE.replace('2 hours', '2 minutes'));
      await ext.close();
    } finally {
      await b.evalSW(`chrome.storage.local.remove('testSessionLimitMs')`);
    }
  });

  test('stopped by a wrong key: the same text as on the Meet page', async () => {
    console.log(`# Turn on opened the window by: ${await b.turnOn(meet)}`);
    await b.evalSW(
      `BC.audioControl.onTranscriberStatus({ state: 'error', error: 'bad_key', engine: 'assemblyai', since: Date.now() })`
    );
    const ext = await openMenu();
    const m = await menuFor(ext, { id: meetId, url: MEET_URL });
    assert.equal(m.state, 'off');
    assert.equal(m.reason, KEY_NOTE);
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
