// The Saved calls page in real Chrome (task 6): docs/design/saved-transcripts.md, "Что видит менеджер",
// "Как форматируем", "Переключатель", "Приватность". Expected texts are written here by hand from the design,
// not taken from BC.callFormat: the test must catch a wrong format in the code.
// Steps run in order on one browser: each starts from the state the previous one left.
import { after, afterEach, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { launch, sleep, ROOT } from './harness.mjs';

const PAGE = 'pages/saved-calls.html';
const ID = {
  today: 'aaaaaaaa-1111-4111-8111-000000000001',
  yday: 'aaaaaaaa-1111-4111-8111-000000000002',
  old: 'aaaaaaaa-1111-4111-8111-000000000003',
  extra1: 'aaaaaaaa-1111-4111-8111-000000000004',
  extra2: 'aaaaaaaa-1111-4111-8111-000000000005',
};
const XSS = '<img src=x onerror="window.__xss = 1">';
const BIG = 'x'.repeat(300000);

// Local time like the plugin's (same computer): n days before today at h:m:s.
const at = (daysAgo, h, m, s = 0) => {
  const d = new Date();
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() - daysAgo, h, m, s).getTime();
};
const two = (n) => String(n).padStart(2, '0');
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const dateText = (ms) => { const d = new Date(ms); return `${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}`; };
const isoDay = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`; };
const sizeText = (bytes) => (bytes === 0 ? '0 MB' : bytes / 1048576 < 0.1 ? '<0.1 MB' : `${(bytes / 1048576).toFixed(1)} MB`);

const CALLS = {
  today: {
    id: ID.today, start: at(0, 14, 30), end: at(0, 15, 12), code: 'abc-defg-hij',
    phrases: [
      { track: 'lead', at: at(0, 14, 31, 51), text: 'We may go with another vendor.' },
      { track: 'rep', at: at(0, 14, 32, 3), text: 'Why?' },
    ],
  },
  yday: {
    id: ID.yday, start: at(1, 16, 10), end: at(1, 16, 28), code: 'uvw-xyza-bcd',
    // arrival order differs from the order of speech: the page shows the order of speech
    phrases: [
      { track: 'rep', at: at(1, 16, 10, 40), text: 'Second to speak, first to arrive.' },
      { track: 'lead', at: at(1, 16, 10, 20), text: XSS },
    ],
  },
  old: {
    id: ID.old, start: at(10, 9, 5), end: at(10, 9, 47), code: null,
    phrases: [{ track: 'lead', at: at(10, 9, 6), text: BIG }, { track: 'rep', at: at(10, 9, 7), text: 'Ok' }],
  },
};
const bytesOf = (...calls) => calls.reduce((sum, c) => sum + c.phrases.reduce((s, p) => s + Buffer.byteLength(p.text), 0), 0);

let b;
const downloadDirs = []; // every download folder, removed after the run
// Every plugin page a step opens is closed after the step, even when it fails: a page left open would make the
// later "the plugin opened no Saved calls tab" check fail for a reason that is not the plugin's.
const opened = [];
async function openPage(page, options) {
  const ext = await b.openExtPage(page, options);
  opened.push(ext);
  return ext;
}

async function waitFor(fn, timeoutMs, what) {
  const t0 = Date.now();
  for (;;) {
    let v = false;
    try { v = await fn(); } catch { v = false; } // the page may be navigating
    if (v) return v;
    if (Date.now() - t0 > timeoutMs) throw new Error(`timeout: ${what}`);
    await sleep(50);
  }
}

const seed = (c) =>
  b.evalSW(`(async () => {
    const c = ${JSON.stringify(c)};
    await BC.callStore.begin({ callId: c.id, startedAt: c.start, meetCode: c.code });
    for (const p of c.phrases) await BC.callStore.addPhrase(c.id, { track: p.track, startMs: p.at, endMs: p.at + 1000, text: p.text, isFinal: true });
    await BC.callStore.end({ callId: c.id, stopReason: 'call_ended', endedAt: c.end });
  })()`);
const wipe = () => b.evalSW('BC.callStore.removeAll()');
const dbPhrases = (callId) =>
  b.evalSW(`new Promise((resolve, reject) => {
    const open = indexedDB.open('bc-calls');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const q = db.transaction('phrases').objectStore('phrases').getAll(IDBKeyRange.bound([${JSON.stringify(callId)}, 0], [${JSON.stringify(callId)}, Infinity]));
      q.onsuccess = () => { db.close(); resolve(q.result.length); };
      q.onerror = () => reject(q.error);
    };
  })`);
// A real call record: get gives null when there is no call and false after a database error.
const inDb = async (callId) => (await b.evalSW(`BC.callStore.get(${JSON.stringify(callId)})`))?.call != null;

async function openList() {
  const ext = await openPage(PAGE);
  // drawn, and the switch shows the stored state (it is disabled until then)
  await waitFor(() => ext.eval(`document.getElementById('summary').textContent !== '' && !document.getElementById('toggle').disabled`), 5000, 'list drawn');
  return ext;
}
const openCall = (callId) => openPage(`${PAGE}?call=${encodeURIComponent(callId)}`);
const callPageDrawn = (ext) => waitFor(() => ext.eval(`document.getElementById('title').textContent !== ''`), 5000, 'call drawn');

// What the list shows now.
const listState = (ext) =>
  ext.eval(`(() => {
    const q = (n, s) => n.querySelector(s)?.textContent ?? null;
    return {
      summary: document.getElementById('summary').textContent,
      empty: document.getElementById('empty').hidden ? null : document.getElementById('empty').textContent,
      deleteAll: { disabled: document.getElementById('delete-all').disabled },
      items: [...document.getElementById('list').children].map((n) =>
        n.classList.contains('day')
          ? { day: n.textContent }
          : { id: n.dataset.callId, when: q(n, '.when'), dur: q(n, '.dur'), code: q(n, '.code'), actions: [...n.querySelectorAll('[data-action]')].map((a) => a.dataset.action) }
      ),
    };
  })()`);
const rowIds = async (ext) => (await listState(ext)).items.filter((i) => i.id).map((i) => i.id);

// What the call page shows now.
const callState = (ext) =>
  ext.eval(`(() => {
    const visible = (id) => document.getElementById(id).getClientRects().length > 0;
    return {
      title: document.getElementById('title').textContent,
      status: document.getElementById('status').textContent,
      listHidden: document.getElementById('list-view').hidden,
      buttons: { download: visible('download'), copy: visible('copy'), del: visible('delete') },
      backHref: document.getElementById('back').getAttribute('href'),
      phrases: [...document.querySelectorAll('#phrases .phrase')].map((p) => ({
        time: p.querySelector('.time').textContent, who: p.querySelector('.who').textContent, text: p.querySelector('.text').textContent,
      })),
    };
  })()`);

const click = (ext, selector) => ext.eval(`document.querySelector(${JSON.stringify(selector)}).click()`, { userGesture: true });
const confirmState = (ext) =>
  ext.eval(`(() => {
    const c = document.querySelector('.confirm');
    return c ? { text: c.querySelector('.confirm-text').textContent, buttons: [...c.querySelectorAll('button')].map((x) => x.textContent) } : null;
  })()`);

// Waits for the one file in a fresh download folder and returns its name and text.
async function takeDownload(trigger) {
  const downloads = mkdtempSync(path.join(tmpdir(), 'bc-downloads-'));
  downloadDirs.push(downloads);
  await b.cdp('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads });
  await trigger();
  const name = await waitFor(() => { const f = readdirSync(downloads); return f.length === 1 && !f[0].endsWith('.crdownload') && f[0]; }, 8000, 'downloaded file');
  return { name, text: readFileSync(path.join(downloads, name), 'utf8') };
}

const expectedToday = () => {
  const c = CALLS.today;
  return {
    name: `${isoDay(c.start)}_14-30_${c.id}.md`,
    text: `# Call, ${dateText(c.start)}, 14:30–15:12 (42 min), Meet abc-defg-hij\n\n[14:31:51] Lead: We may go with another vendor.\n[14:32:03] You: Why?\n`,
  };
};

describe('Saved calls page', () => {
  let meet = null;
  let openCallId = null;

  before(async () => {
    b = await launch({ picker: null });
  });
  afterEach(async () => {
    while (opened.length) await opened.pop().close();
  });
  after(async () => {
    for (const dir of downloadDirs) rmSync(dir, { recursive: true, force: true });
    if (b) await b.close();
  });

  test('empty list: the message, 0 calls, the switch is on by default', async () => {
    const ext = await openList();
    const s = await listState(ext);
    assert.equal(s.summary, '0 calls · 0 MB');
    assert.equal(s.empty, 'No saved calls yet. Turn on the assistant in a Meet call: its transcript will appear here.');
    assert.deepEqual(s.items, []);
    assert.equal(s.deleteAll.disabled, true, 'nothing to delete');
    assert.equal(await ext.eval(`document.getElementById('toggle').checked`), true, 'no saveTranscripts key = on');
    assert.equal(await ext.eval(`document.getElementById('call-view').hidden`), true);
    await ext.close();
  });

  test('list: groups Today / Yesterday / date, newest first, time, duration, code, size', async () => {
    for (const c of Object.values(CALLS)) await seed(c);
    const ext = await openList();
    const s = await listState(ext);
    assert.equal(s.summary, `3 calls · ${sizeText(bytesOf(CALLS.today, CALLS.yday, CALLS.old))}`);
    assert.equal(s.empty, null);
    assert.deepEqual(s.items, [
      { day: 'Today' },
      { id: ID.today, when: '14:30', dur: '42 min', code: 'abc-defg-hij', actions: ['open', 'download', 'delete'] },
      { day: 'Yesterday' },
      { id: ID.yday, when: '16:10', dur: '18 min', code: 'uvw-xyza-bcd', actions: ['open', 'download', 'delete'] },
      { day: dateText(CALLS.old.start) },
      { id: ID.old, when: '09:05', dur: '42 min', code: null, actions: ['open', 'download', 'delete'] },
    ]);
    assert.equal(s.deleteAll.disabled, false);
    assert.equal(await ext.eval(`document.querySelector('[data-action="open"]').getAttribute('href')`), `saved-calls.html?call=${ID.today}`);
    await ext.close();
  });

  test('Open: phrases in the order of speech, labels, times; HTML in a phrase stays text; Back works', async () => {
    const ext = await openList();
    await click(ext, `.row[data-call-id="${ID.yday}"] [data-action="open"]`);
    await waitFor(() => ext.eval(`!document.getElementById('call-view').hidden && document.getElementById('title').textContent !== ''`), 5000, 'call page');
    const s = await callState(ext);
    assert.equal(s.title, `Call, ${dateText(CALLS.yday.start)}, 16:10–16:28 (18 min), Meet uvw-xyza-bcd`);
    assert.equal(s.status, '');
    assert.equal(s.listHidden, true);
    assert.deepEqual(s.buttons, { download: true, copy: true, del: true });
    assert.equal(s.backHref, 'saved-calls.html');
    assert.deepEqual(s.phrases, [
      { time: '16:10:20', who: 'Lead', text: XSS },
      { time: '16:10:40', who: 'You', text: 'Second to speak, first to arrive.' },
    ]);
    assert.equal(await ext.eval(`document.querySelector('#phrases img')`), null, 'no element made from the phrase');
    assert.equal(await ext.eval(`typeof window.__xss`), 'undefined', 'nothing from the phrase ran');
    await ext.eval('history.back()');
    await waitFor(() => ext.eval(`!document.getElementById('list-view').hidden && document.querySelectorAll('.row').length === 3`), 5000, 'Back to the list');
    await ext.close();
  });

  test('Download: the file name and text from the design, from the call page and from the list; Copy puts the same text', async () => {
    const want = expectedToday();
    // from the call page
    const ext = await openCall(ID.today);
    await callPageDrawn(ext);
    const file = await takeDownload(() => click(ext, '#download'));
    assert.equal(file.name, want.name);
    assert.equal(file.text, want.text);
    assert.ok(file.name.startsWith(`${isoDay(CALLS.today.start)}_14-30_`), 'the time in the name is the time in the list');
    assert.equal((await listStateOf(ID.today)).when, '14:30');

    // Copy: headless Chrome has no focused document for the real clipboard, the write is replaced by a spy
    await ext.eval(`navigator.clipboard.writeText = (t) => ((window.__copied = t), Promise.resolve())`);
    await click(ext, '#copy');
    await waitFor(() => ext.eval(`document.getElementById('copy').textContent === 'Copied'`), 2000, 'Copied label');
    assert.equal(await ext.eval('window.__copied'), want.text);
    await waitFor(() => ext.eval(`document.getElementById('copy').textContent === 'Copy'`), 4000, 'label back to Copy');
    await ext.close();

    // from the list: the same file
    const list = await openList();
    const again = await takeDownload(() => click(list, `.row[data-call-id="${ID.today}"] [data-action="download"]`));
    assert.deepEqual(again, file);
    await list.close();
  });

  async function listStateOf(callId) {
    const ext = await openList();
    try {
      return (await listState(ext)).items.find((i) => i.id === callId);
    } finally {
      await ext.close();
    }
  }

  test('switch: writes saveTranscripts, and shows the stored state when the page opens', async () => {
    const stored = () => b.evalSW(`chrome.storage.local.get('saveTranscripts').then((r) => r.saveTranscripts)`);
    const checked = (ext) => ext.eval(`document.getElementById('toggle').checked`);
    let ext = await openList();
    assert.equal(await checked(ext), true);
    await click(ext, '#toggle');
    await waitFor(async () => (await stored()) === false, 3000, 'saveTranscripts false');
    await ext.close();
    ext = await openList();
    assert.equal(await checked(ext), false, 'off after reopening');
    await click(ext, '#toggle');
    await waitFor(async () => (await stored()) === true, 3000, 'saveTranscripts true');
    await ext.close();
    ext = await openList();
    assert.equal(await checked(ext), true);
    await ext.close();
    await b.evalSW(`chrome.storage.local.remove('saveTranscripts')`);
  });

  test('database error in the service worker: "could not read / delete", never "no calls" or "not found"; nothing is lost', async () => {
    const listStatus = (ext) => ext.eval(`document.getElementById('list-status').textContent`);
    const ext = await openList();
    assert.deepEqual((await rowIds(ext)).sort(), [ID.today, ID.yday, ID.old].sort());
    // The real store, with IndexedDB failing to open (the open connection is dropped first, as when the worker sleeps).
    await b.evalSW(`(async () => {
      await BC.callStore._closeForTest();
      indexedDB.open = () => { throw new DOMException('test: the database is broken', 'UnknownError'); };
    })()`);
    try {
      await click(ext, `.row[data-call-id="${ID.yday}"] [data-action="delete"]`);
      await click(ext, '.confirm .yes');
      await waitFor(async () => (await listStatus(ext)) === 'Could not delete. Try again.', 5000, 'delete error');
      assert.equal(await confirmState(ext), null, 'the question is closed');
      assert.equal(await ext.eval(`document.querySelector('.row[data-call-id="${ID.yday}"] [data-action="delete"]').hidden`), false, 'Delete is back');

      await click(ext, '#delete-all');
      await click(ext, '.confirm .yes');
      await waitFor(async () => (await confirmState(ext)) === null && !(await ext.eval(`document.getElementById('delete-all').hidden`)), 5000, 'Delete all back');
      assert.equal(await listStatus(ext), 'Could not delete. Try again.');

      await click(ext, `.row[data-call-id="${ID.today}"] [data-action="download"]`);
      await waitFor(async () => (await listStatus(ext)) === 'Could not read this call. Reload the page.', 5000, 'download error');
      assert.deepEqual((await rowIds(ext)).sort(), [ID.today, ID.yday, ID.old].sort(), 'the list still shows the calls');
      await ext.close();

      const list = await openPage(PAGE);
      await waitFor(async () => (await listStatus(list)) !== '', 5000, 'list error');
      const s = await listState(list);
      assert.equal(await listStatus(list), 'Could not read saved calls. Reload the page.');
      assert.equal(s.empty, null, 'not "No saved calls yet"');
      assert.notEqual(s.summary, '0 calls · 0 MB', 'not "0 calls"');
      assert.deepEqual(s.items, []);
      assert.equal(s.deleteAll.disabled, true, 'no Delete all that does nothing');
      await list.close();

      const page = await openCall(ID.today);
      await waitFor(() => page.eval(`document.getElementById('status').textContent !== ''`), 5000, 'call error');
      const c = await callState(page);
      assert.equal(c.status, 'Could not read saved calls. Reload the page.', 'not "This call is not found"');
      assert.deepEqual(c.buttons, { download: false, copy: false, del: false });
      await page.close();
    } finally {
      await b.evalSW('delete indexedDB.open');
    }
    const again = await openList();
    assert.deepEqual((await rowIds(again)).sort(), [ID.today, ID.yday, ID.old].sort(), 'nothing was lost or deleted');
    await again.close();
    for (const c of Object.values(CALLS)) assert.equal(await dbPhrases(c.id), c.phrases.length);
  });

  test('no answer, "in progress" answer, a failed setting write, a failed re-read: the page says so and shows nothing stale', async () => {
    const ext = await openList();
    const listStatus = () => ext.eval(`document.getElementById('list-status').textContent`);
    // calls/delete gets the answer from window.__answer ('throw' = sendMessage throws at once, as after a plugin update);
    // every other message goes to the real service worker.
    await ext.eval(`(() => {
      const real = chrome.runtime.sendMessage.bind(chrome.runtime);
      chrome.runtime.sendMessage = (m) => {
        if (m.type !== 'calls/delete') return real(m);
        if (window.__answer === 'throw') throw new Error('Extension context invalidated.');
        if (window.__answer === 'reject') return Promise.reject(new Error('Receiving end does not exist.'));
        return Promise.resolve(window.__answer);
      };
    })()`);
    const cases = [
      [{ ok: false, error: 'in_progress' }, 'This call is still in progress. Delete it when the call is over.'],
      ['reject', 'Could not delete. Try again.'],
      ['throw', 'Could not delete. Try again.'],
      [undefined, 'Could not delete. Try again.'], // no handler answered
    ];
    for (const [answer, text] of cases) {
      await ext.eval(`window.__answer = ${answer === undefined ? 'undefined' : JSON.stringify(answer)}; document.getElementById('list-status').textContent = ''`);
      await click(ext, `.row[data-call-id="${ID.today}"] [data-action="delete"]`);
      await click(ext, '.confirm .yes');
      await waitFor(async () => (await listStatus()) === text, 5000, `answer ${JSON.stringify(answer)}`);
      assert.equal(await confirmState(ext), null);
      assert.equal(await ext.eval(`document.querySelector('.row[data-call-id="${ID.today}"] [data-action="delete"]').hidden`), false);
    }
    assert.ok(await inDb(ID.today), 'the call is still there');

    // chrome.storage.local.set fails: the switch goes back and the stored value is not changed
    await ext.eval(`chrome.storage.local.set = () => Promise.reject(new Error('QUOTA_BYTES quota exceeded'))`);
    await click(ext, '#toggle');
    await waitFor(async () => (await listStatus()) === 'Could not change this setting. Try again.', 3000, 'setting error');
    assert.equal(await ext.eval(`document.getElementById('toggle').checked`), true, 'the switch shows the real state again');
    assert.equal(await b.evalSW(`chrome.storage.local.get('saveTranscripts').then((r) => r.saveTranscripts)`), undefined);

    // The delete went through, the list cannot be read again: no stale row of the deleted call stays on screen.
    await ext.eval(`(() => {
      const send = chrome.runtime.sendMessage;
      chrome.runtime.sendMessage = (m) => (m.type === 'calls/list' ? Promise.resolve({ ok: false, error: 'storage_error' }) : send(m));
      window.__answer = { ok: true };
    })()`);
    await click(ext, `.row[data-call-id="${ID.today}"] [data-action="delete"]`);
    await click(ext, '.confirm .yes');
    await waitFor(async () => (await listStatus()) === 'Could not read saved calls. Reload the page.', 5000, 'list error after delete');
    const s = await listState(ext);
    assert.deepEqual(s.items, []);
    assert.equal(s.deleteAll.disabled, true);
    assert.ok(await inDb(ID.today), 'the answer was faked: the call itself is still there');
    await ext.close();
  });

  test('a call that does not exist: the message and the way back', async () => {
    const ext = await openCall('no-such-call');
    await waitFor(() => ext.eval(`document.getElementById('status').textContent !== ''`), 5000, 'message');
    const s = await callState(ext);
    assert.equal(s.status, 'This call is not found. It may have been deleted.');
    assert.deepEqual(s.buttons, { download: false, copy: false, del: false });
    assert.deepEqual(s.phrases, []);
    assert.equal(s.backHref, 'saved-calls.html');
    await ext.close();
  });

  test('a call in progress: only Open in the list, no Download, Copy or Delete on its page', async () => {
    meet = await b.openMeet();
    await b.turnOn(meet);
    openCallId = (await b.evalSW('BC.session.get()')).callId;
    const session = await b.evalSW('BC.session.get()');
    await waitFor(() => b.evalSW(`BC.callStore.get(${JSON.stringify(openCallId)})`), 5000, 'call created on turn on');
    const spoken = at(0, 0, 0) + 1000; // the time is not what this step checks
    await b.evalSW(`BC.callStore.addPhrase(${JSON.stringify(openCallId)}, { track: 'lead', startMs: ${spoken}, endMs: ${spoken + 500}, text: 'Hello from a live call', isFinal: true })`);

    const ext = await openList();
    const s = await listState(ext);
    const row = s.items.find((i) => i.id === openCallId);
    const hhmm = `${two(new Date(session.startedAt).getHours())}:${two(new Date(session.startedAt).getMinutes())}`;
    assert.deepEqual(row, { id: openCallId, when: hhmm, dur: 'In progress', code: 'abc-defg-hij', actions: ['open'] });
    assert.equal(s.summary, `4 calls · ${sizeText(bytesOf(CALLS.today, CALLS.yday, CALLS.old) + Buffer.byteLength('Hello from a live call'))}`);
    await ext.close();

    const page = await openCall(openCallId);
    await callPageDrawn(page);
    const c = await callState(page);
    assert.equal(c.status, "In progress. The page doesn't update by itself: open the call again to see new words.");
    assert.deepEqual(c.buttons, { download: false, copy: false, del: false });
    assert.deepEqual(c.phrases.map((p) => p.text), ['Hello from a live call']);
    assert.match(c.title, /^Call, .*from \d\d:\d\d, Meet abc-defg-hij$/);
    await page.close();
  });

  test('privacy: Meet cannot reach calls/*, cannot open the page; the plugin does not open it by itself', async () => {
    // From the plugin's world in the Meet tab: every calls/* is refused, and nothing is deleted.
    const refused = await meet.evalIso(`(async () => {
      const out = {};
      for (const [type, payload] of [['calls/list', {}], ['calls/get', { callId: ${JSON.stringify(ID.today)} }], ['calls/delete', { callId: ${JSON.stringify(ID.today)} }], ['calls/delete-all', {}]]) {
        out[type] = await chrome.runtime.sendMessage({ to: 'sw', type, payload }).catch((e) => ({ thrown: String(e) }));
      }
      return out;
    })()`);
    for (const [type, answer] of Object.entries(refused)) {
      assert.equal(answer?.ok, false, `${type} from Meet: ${JSON.stringify(answer)}`);
      assert.equal(answer.calls, undefined);
      assert.equal(answer.phrases, undefined);
    }
    assert.ok(await inDb(ID.today) && (await dbPhrases(ID.today)) === 2, 'nothing was deleted');

    // From the page world of the Meet tab: the page is not readable and chrome.runtime is not there.
    const page = await meet.evalMain(`(async () => ({
      fetch: await fetch('chrome-extension://${b.extId}/${PAGE}').then(() => 'loaded', () => 'blocked'),
      sendMessage: await Promise.resolve().then(() => chrome.runtime.sendMessage('${b.extId}', { to: 'sw', type: 'calls/list', payload: {} })).then((r) => JSON.stringify(r), () => 'blocked'),
    }))()`);
    assert.equal(page.fetch, 'blocked');
    assert.equal(page.sendMessage, 'blocked');
    // The same fetch from a plugin page does work: the check above is not blocked by something else.
    const ext = await openPage('pages/options.html');
    assert.equal(await ext.eval(`fetch('chrome-extension://${b.extId}/${PAGE}').then((r) => r.ok, () => false)`), true);
    await ext.close();

    const manifest = JSON.parse(readFileSync(path.join(ROOT, 'extension/manifest.json'), 'utf8'));
    assert.ok(!JSON.stringify(manifest.web_accessible_resources ?? []).includes('saved-calls'));
    // The assistant is on now and was turned on by the test: the plugin opened no Saved calls tab.
    const targets = (await b.cdp('Target.getTargets')).targetInfos;
    assert.deepEqual(targets.filter((t) => t.url.includes('saved-calls')), []);
  });

  test('Delete on the call page: question, Cancel keeps, Delete removes the call and its phrases', async () => {
    const ext = await openCall(ID.old);
    await callPageDrawn(ext);
    assert.equal(await confirmState(ext), null);
    await click(ext, '#delete');
    assert.deepEqual(await confirmState(ext), { text: "Delete this call? You can't undo this.", buttons: ['Delete', 'Cancel'] });
    assert.equal(await ext.eval(`document.getElementById('delete').hidden`), true);
    await click(ext, '.confirm .no');
    assert.equal(await confirmState(ext), null);
    assert.equal(await ext.eval(`document.getElementById('delete').hidden`), false);
    assert.ok(await inDb(ID.old));
    assert.equal(await dbPhrases(ID.old), 2);

    await click(ext, '#delete');
    await click(ext, '.confirm .yes');
    await waitFor(() => ext.eval(`!document.getElementById('list-view').hidden && document.querySelectorAll('.row').length === 3`), 5000, 'back in the list without the call');
    assert.ok(!(await rowIds(ext)).includes(ID.old));
    assert.equal(await inDb(ID.old), false);
    assert.equal(await dbPhrases(ID.old), 0, 'no phrases left in the database');
    await ext.close();
  });

  test('Delete in the list: question in the row, Cancel keeps, Delete removes', async () => {
    const ext = await openList();
    const row = `.row[data-call-id="${ID.yday}"]`;
    await click(ext, `${row} [data-action="delete"]`);
    assert.deepEqual(await confirmState(ext), { text: "Delete this call? You can't undo this.", buttons: ['Delete', 'Cancel'] });
    assert.equal(await ext.eval(`document.querySelectorAll('.confirm').length`), 1);
    assert.equal(await ext.eval(`!!document.querySelector(${JSON.stringify(`${row} .confirm`)})`), true, 'the question is in the row');
    await click(ext, '.confirm .no');
    assert.equal(await confirmState(ext), null);
    assert.ok(await inDb(ID.yday));

    await click(ext, `${row} [data-action="delete"]`);
    await click(ext, '.confirm .yes');
    await waitFor(async () => !(await rowIds(ext)).includes(ID.yday), 5000, 'row gone');
    assert.equal((await listState(ext)).summary.startsWith('2 calls'), true);
    assert.equal(await inDb(ID.yday), false);
    assert.equal(await dbPhrases(ID.yday), 0);
    await ext.close();
  });

  test('Delete all calls: the question with the number and the call in progress; Cancel keeps; the call in progress stays', async () => {
    await seed({ ...CALLS.today, id: ID.extra1, phrases: [{ track: 'lead', at: at(2, 11, 0), text: 'one' }] });
    await seed({ ...CALLS.today, id: ID.extra2, phrases: [{ track: 'rep', at: at(3, 11, 0), text: 'two' }] });
    const ext = await openList();
    assert.deepEqual((await rowIds(ext)).sort(), [ID.today, ID.extra1, ID.extra2, openCallId].sort());
    await click(ext, '#delete-all');
    assert.deepEqual(await confirmState(ext), {
      text: "Delete all 3 saved calls? You can't undo this. A call in progress stays.",
      buttons: ['Delete', 'Cancel'],
    });
    await click(ext, '.confirm .no');
    assert.equal(await confirmState(ext), null);
    assert.equal((await rowIds(ext)).length, 4);

    await click(ext, '#delete-all');
    await click(ext, '.confirm .yes');
    await waitFor(async () => (await rowIds(ext)).length === 1, 5000, 'only the call in progress is left');
    assert.deepEqual(await rowIds(ext), [openCallId]);
    assert.equal((await listState(ext)).summary.startsWith('1 call · '), true);
    for (const id of [ID.today, ID.extra1, ID.extra2]) {
      assert.equal(await inDb(id), false);
      assert.equal(await dbPhrases(id), 0);
    }
    assert.equal(await dbPhrases(openCallId), 1, 'the call in progress kept its phrase');
    await ext.close();
  });

  test('after Turn off the call becomes a normal row; the plugin still opened no Saved calls tab', async () => {
    const menu = await openPage('pages/popup.html', { newWindow: true });
    try {
      const r = await menu.eval("chrome.runtime.sendMessage({ to: 'sw', type: 'session/stop', payload: { reason: 'user' } })");
      assert.equal(r.state, 'off');
    } finally {
      await menu.close();
    }
    const targets = (await b.cdp('Target.getTargets')).targetInfos;
    assert.deepEqual(targets.filter((t) => t.url.includes('saved-calls')), []);

    const ext = await openList();
    const row = (await listState(ext)).items.find((i) => i.id === openCallId);
    assert.match(row.dur, /^(<1 min|\d+ min)$/);
    assert.deepEqual(row.actions, ['open', 'download', 'delete']);
    await ext.close();
    assert.deepEqual(b.problems, [], 'no errors in plugin contexts');
  });
});
