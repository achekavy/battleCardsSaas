// Task 12: welcome page, settings page, diagnostic log. One browser; each step starts from the previous state.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { launch } from './harness.mjs';

const VERSION = JSON.parse(readFileSync(new URL('../../extension/manifest.json', import.meta.url), 'utf8')).version;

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

describe('welcome, settings, log', () => {
  let b;
  let ext; // the settings page, open from the Test mode step on

  const opts = (expr) => ext.eval(expr);
  const logLength = () => b.diagLog().then((l) => l.length);
  // Entries except the microphone state of a live call: the call's page writes those on its own time
  // (a real change of the microphone), so the quiet checks below do not count them. A test checks them itself.
  const quietLength = () => b.diagLog().then((l) => l.filter((e) => e.type !== 'mic/state').length);

  before(async () => {
    b = await launch({ picker: 'screen' });
  });
  after(async () => {
    if (b) await b.close();
  });

  test('a new profile opens the welcome tab', async () => {
    const tabs = () => b.evalSW(`chrome.tabs.query({}).then((ts) => ts.map((t) => t.url || t.pendingUrl || ''))`);
    const url = `chrome-extension://${b.extId}/pages/welcome.html`;
    await waitFor(async () => (await tabs()).includes(url), 10000, 'welcome tab after install');
    assert.equal((await tabs()).filter((u) => u === url).length, 1);
  });

  test('welcome page: the title, the microphone step and 9 rules', async () => {
    const page = await b.openExtPage('pages/welcome.html');
    try {
      assert.equal(await page.eval(`document.title`), 'BC assistant: how to avoid awkward moments');
      assert.equal(await page.eval(`document.querySelector('h1').textContent`), 'BC assistant: how to avoid awkward moments');
      const rules = await page.eval(`[...document.querySelectorAll('ol > li')].map((li) => li.textContent)`);
      assert.equal(rules.length, 9);
      assert.equal(await page.eval(`document.querySelector('#mic-allow').textContent`), 'Allow microphone');
      assert.equal(await page.eval(`document.querySelector('.before h2').textContent`), 'Before your first call');
      assert.equal(rules[0], 'Share a tab, not a window or your entire screen. Then only you see hints and the live transcript.');
      assert.match(rules[1], /hints and the live transcript hide unless Presentation mode is on/);
      assert.match(rules[2], /click the BC icon in the Chrome toolbar, then Turn on\.$/);
      assert.match(rules[4], /closes the window with your hints and live transcript\./);
      assert.match(rules[5], /Hints and the live transcript hide automatically only when you share through Meet\..*close the hint window first to hide both\.$/);
      assert.match(rules[6], /^Works only with Google Meet in Chrome on a Mac\.$/);
      assert.equal(rules[7], 'Use headphones: without them the assistant may mix up who is speaking.');
      // PRD 5, task 3: the presentation mode item is the last one
      assert.equal(
        rules[8],
        'To show the assistant to colleagues or clients, turn on Presentation mode in the BC menu. When you share your entire screen, everyone sees hints and the live transcript, including earlier speech if you expand it. Presentation mode turns off at the end of the call.'
      );
    } finally {
      await page.close();
    }
  });

  test('settings page: version, switch and log start empty and off', async () => {
    ext = await b.openExtPage('pages/options.html', { newWindow: true });
    await waitFor(() => opts(`!document.getElementById('test-mode').disabled`), 5000, 'settings loaded');
    assert.equal(await opts(`document.getElementById('test-mode').checked`), false);
    assert.equal(await opts(`document.getElementById('log-count').textContent`), '0');
    assert.equal(await opts(`document.getElementById('log').readOnly`), true);
    assert.equal(await opts(`document.getElementById('version').textContent`), `BC assistant v${VERSION}`);
  });

  test('without test mode the log does not grow', async () => {
    const meet = await b.openMeet();
    await b.turnOn(meet);
    await meet.evalMain(`document.getElementById('presentScreen').click()`);
    await waitFor(() => meet.evalMain(`window.__presentedAt != null`), 8000, 'screen shown');
    await sleep(1200);
    assert.equal(await logLength(), 0);
    await b.evalSW(`BC.session.stop('user')`);
    await meet.evalMain(`stopPresent()`);
  });

  test('the switch changes testMode', async () => {
    await opts(`document.getElementById('test-mode').click()`);
    await waitFor(() => b.evalSW(`chrome.storage.local.get('testMode').then((r) => r.testMode === true)`), 3000, 'testMode on');
    await opts(`document.getElementById('test-mode').click()`);
    await waitFor(() => b.evalSW(`chrome.storage.local.get('testMode').then((r) => r.testMode === false)`), 3000, 'testMode off');
    await opts(`document.getElementById('test-mode').click()`);
    await waitFor(() => b.evalSW(`chrome.storage.local.get('testMode').then((r) => r.testMode === true)`), 3000, 'testMode on again');
  });

  test('in test mode a screen share puts ShareState changes and the gate in the log; the page lists them', async () => {
    const meet = await b.openMeet();
    await b.turnOn(meet);
    await meet.evalMain(`document.getElementById('presentScreen').click()`);
    await waitFor(() => meet.evalMain(`window.__presentedAt != null`), 8000, 'screen shown');
    const types = await waitFor(async () => {
      const t = (await b.diagLog()).map((e) => e.type);
      return t.includes('gate') && t.includes('share') ? t : null;
    }, 5000, 'share and gate in the log');
    assert.ok(types.includes('session/on'));
    const log = await b.diagLog();
    const states = log.filter((e) => e.type === 'share').map((e) => e.data.state);
    assert.ok(states.includes('choosing') || states.includes('screen'), `share states: ${states}`);
    assert.ok(states.includes('screen'), `share states: ${states}`);
    // The open settings page follows the log without a reload: one JSON line per entry, same count.
    await waitFor(async () => Number(await opts(`document.getElementById('log-count').textContent`)) === (await logLength()), 5000, 'count follows the log');
    const lines = await opts(`document.getElementById('log').value.split('\\n')`);
    assert.equal(lines.length, await logLength());
    for (const line of lines) assert.equal(typeof JSON.parse(line).type, 'string');
    // Nothing from the call itself: only events, card ids and times.
    assert.doesNotMatch(lines.join('\n'), /"(text|title|body|transcript)"/);
    await b.evalSW(`BC.session.stop('user')`);
    await meet.evalMain(`stopPresent()`);
  });

  test('Copy puts the log on the clipboard', async () => {
    // Headless Chrome has no focused document for the real clipboard: the write is replaced by a spy.
    await opts(`navigator.clipboard.writeText = (t) => ((window.__copied = t), Promise.resolve()); document.getElementById('log-copy').click()`);
    assert.equal(await opts(`window.__copied === document.getElementById('log').value && window.__copied.length > 0`), true);
    assert.equal(await opts(`document.getElementById('log-note').textContent`), 'Copied.');
  });

  test('in test mode the microphone of a call goes into the log', async () => {
    const meet = await b.openMeet();
    const tabId = await meet.tabId();
    await b.turnOn(meet);
    const entry = await waitFor(async () => (await b.diagLog()).find((e) => e.type === 'mic/state' && e.data.sending === true) || null, 8000, 'mic/state in the log');
    assert.equal(entry.ctx, 'page');
    assert.equal(typeof entry.data.label, 'string');
    await b.evalSW(`BC.session.stop('user')`);
    await b.evalSW(`chrome.tabs.remove(${tabId})`);
  });

  test('Clear empties the log, even while the service worker is writing it', async () => {
    // A batch is still waiting in the service worker (written once per 250 ms) when Clear is clicked:
    // it must not bring the old entries back or land after the clear.
    assert.ok((await logLength()) > 0);
    await b.evalSW(`BC.diagLog.append([{ t: Date.now(), type: 'pending-before-clear', data: {} }], 'sw')`);
    await opts(`document.getElementById('log-clear').click()`);
    await waitFor(async () => (await quietLength()) === 0, 3000, 'log cleared');
    await sleep(800); // longer than the service worker's batch delay
    assert.equal(await quietLength(), 0);
    await waitFor(() => opts(`document.getElementById('log-count').textContent === '0' && document.getElementById('log').value === ''`), 3000, 'page cleared');
    assert.equal(await opts(`document.getElementById('log-note').textContent`), 'Cleared.');
    assert.equal(await opts(`document.getElementById('log-unit').textContent`), 'events');
    await b.evalSW(`BC.diagLog.append([{ t: Date.now(), type: 'one', data: {} }], 'sw'); BC.diagLog.flush()`);
    await waitFor(() => opts(`document.getElementById('log-count').textContent === '1'`), 3000, 'one entry');
    assert.equal(await opts(`document.getElementById('log-unit').textContent`), 'event');
    await opts(`document.getElementById('log-clear').click()`);
    await waitFor(async () => (await quietLength()) === 0, 3000, 'log cleared again');
  });

  test('a failed save puts the switch back', async () => {
    await opts(`window.__set = chrome.storage.local.set; chrome.storage.local.set = () => Promise.reject(new Error('quota'))`);
    await opts(`document.getElementById('test-mode').click()`);
    await waitFor(() => opts(`document.getElementById('log-note').textContent === 'Could not save: quota'`), 3000, 'error shown');
    await waitFor(() => opts(`document.getElementById('test-mode').checked === true`), 3000, 'switch back on');
    await opts(`chrome.storage.local.set = window.__set`);
    assert.equal(await b.evalSW(`chrome.storage.local.get('testMode').then((r) => r.testMode)`), true);
  });

  test('switching test mode off stops the log', async () => {
    await opts(`document.getElementById('test-mode').click()`);
    await waitFor(() => b.evalSW(`chrome.storage.local.get('testMode').then((r) => r.testMode === false)`), 3000, 'testMode off');
    // Strict, mic/state included: with test mode off nothing may be added, whatever the type. An entry that came
    // before the switch (a real mic change of an earlier call tab) is not this test's business, so compare with it.
    await b.evalSW(`BC.diagLog.flush()`);
    const before = await b.diagLog();
    const meet = await b.openMeet();
    await b.turnOn(meet);
    // The call's microphone state did reach the service worker while the log was off: the test is not vacuous.
    await waitFor(
      () => b.evalSW(`chrome.storage.session.get('micByTab').then((r) => Object.values(r.micByTab || {}).some((m) => m.sending === true))`),
      8000,
      'mic state of the new call'
    );
    await sleep(1200);
    await b.evalSW(`BC.diagLog.flush()`);
    assert.deepEqual(await b.diagLog(), before);
    await b.evalSW(`BC.session.stop('user')`);
    await ext.close();
  });

  test('settings: the key is saved without spaces at the ends; the page shows only its last 4 characters', async () => {
    ext = await b.openExtPage('pages/options.html', { newWindow: true });
    await waitFor(() => opts(`!document.getElementById('test-mode').disabled`), 5000, 'settings loaded');
    await opts(`document.getElementById('key').value = '  test-key-abcd  '; document.getElementById('key-save').click()`);
    await waitFor(() => b.evalSW(`chrome.storage.local.get('assemblyaiKey').then((r) => r.assemblyaiKey === 'test-key-abcd')`), 3000, 'key saved');
    // The page shows the saved key a moment later, when its storage listener has run.
    await waitFor(() => opts(`document.getElementById('key-saved').textContent === 'Saved. Ends with …abcd'`), 3000, 'key shown as saved');
    assert.equal(await opts(`document.getElementById('key').value`), '');
    assert.doesNotMatch(await opts(`document.body.innerText`), /test-key/);
  });

  test('settings: a key with a space inside or Cyrillic is not saved', async () => {
    for (const bad of ['test key', 'тест-ключ-abcd']) {
      await opts(`document.getElementById('key').value = ${JSON.stringify(bad)}; document.getElementById('key-save').click()`);
      await waitFor(() => opts(`document.getElementById('key-error').textContent === 'Key has unexpected characters.'`), 3000, 'error shown');
      assert.equal(await b.evalSW(`chrome.storage.local.get('assemblyaiKey').then((r) => r.assemblyaiKey)`), 'test-key-abcd');
    }
  });

  test('settings: the minutes show the stored usage: seconds turned into minutes with one decimal', async () => {
    const ym = await opts(`(() => { const d = new Date(); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0'); })()`);
    const name = await opts(`new Date().toLocaleString('en-US', { month: 'long', year: 'numeric' })`);
    await b.evalSW(`chrome.storage.local.set({
      usage: {
        lastCall: { callId: 'c1', startedAt: Date.now(), byEngine: { assemblyai: { lead: 750, rep: 660 } } },
        month: { ym: ${JSON.stringify(ym)}, byEngine: { assemblyai: { lead: 13800, rep: 11400 } } },
      },
    })`);
    await waitFor(() => opts(`document.getElementById('usage-last').textContent === 'Last call: Lead 12.5 · Manager 11.0'`), 3000, 'last call shown');
    assert.equal(await opts(`document.getElementById('usage-month').textContent`), `${name}: Lead 230.0 · Manager 190.0`);
  });

  test('settings: the test limit shows only in test mode and stores the choice', async () => {
    assert.equal(await opts(`document.getElementById('test-limit-section').hidden`), true);
    await opts(`document.getElementById('test-mode').click()`);
    await waitFor(() => opts(`document.getElementById('test-limit-section').hidden === false`), 3000, 'limit shown');
    assert.deepEqual(await opts(`[...document.getElementById('test-limit').options].map((o) => o.textContent)`), ['2 hours', '2 minutes']);
    await opts(`document.getElementById('test-limit').value = '120000'; document.getElementById('test-limit').dispatchEvent(new Event('change'))`);
    await waitFor(() => b.evalSW(`chrome.storage.local.get('testSessionLimitMs').then((r) => r.testSessionLimitMs === 120000)`), 3000, 'limit stored');
    // Back to the state the rest of the suite expects: test mode off, no key, no usage, the normal limit.
    await opts(`document.getElementById('test-mode').click()`);
    await waitFor(() => opts(`document.getElementById('test-limit-section').hidden === true`), 3000, 'limit hidden again');
    await b.evalSW(`chrome.storage.local.remove(['assemblyaiKey', 'usage', 'testSessionLimitMs'])`);
    await ext.close();
  });

  test('no errors in plugin contexts', () => {
    assert.deepEqual(b.problems, []);
  });
});

describe('microphone page: asks at once and says Done', () => {
  test('mic.html with the microphone allowed: Done', async () => {
    const b = await launch({ fakeMediaUi: true });
    try {
      const page = await b.openExtPage('pages/mic.html');
      try {
        await waitFor(() => page.eval(`document.getElementById('status').textContent`).then((t) => t === 'Done. You can go back to your call.'), 8000, 'Done shown');
        assert.equal(await page.eval(`document.getElementById('allow').hidden`), true);
      } finally {
        await page.close();
      }
      assert.deepEqual(b.problems, []);
    } finally {
      await b.close();
    }
  });
});
