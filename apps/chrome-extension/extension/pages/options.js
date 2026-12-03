// Settings page (chrome.storage.local): AssemblyAI key, microphone, minutes, test limit, Test mode and the diagnostic log.
// The log is written by the service worker (background/diag-log.js); this page shows and copies it,
// and clears it through the service worker (`log/clear`) so the clear and the batch writes go one after another.
(() => {
  'use strict';
  const BC = (globalThis.BC = globalThis.BC || {});
  const $ = (id) => document.getElementById(id);

  // The same rule as connect() in offscreen/assemblyai.js: printable ASCII, no spaces inside.
  const KEY_CHARS = /^[!-~]+$/;

  let noteTimer = null;
  function note(text) {
    $('log-note').textContent = text;
    clearTimeout(noteTimer);
    if (text) noteTimer = setTimeout(() => note(''), 3000);
  }

  // One JSON line per entry.
  const toText = (entries) => entries.map((e) => JSON.stringify(e)).join('\n');

  // Shown key: only the last 4 characters. A very short key is not shown at all.
  function renderKey(key) {
    if (typeof key !== 'string' || !key) $('key-saved').textContent = 'Not saved yet.';
    else $('key-saved').textContent = key.length > 8 ? `Saved. Ends with …${key.slice(-4)}` : 'Saved.';
  }

  async function renderMic() {
    const granted = (await BC.micPermission.state()) === 'granted';
    $('mic-state').textContent = granted ? 'Allowed' : 'Not allowed';
    $('mic-allow').disabled = granted;
  }

  const minutes = (seconds) => ((Number(seconds) || 0) / 60).toFixed(1);
  const pair = (byEngine) => `Lead ${minutes(byEngine?.lead)} · Manager ${minutes(byEngine?.rep)}`;

  // Local calendar month, as the service worker counts it (background/usage.js).
  function monthOf(date) {
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
  }

  // usage: { lastCall: {byEngine}, month: {ym, byEngine} } in seconds. A month that is over shows zero.
  function renderUsage(usage) {
    const now = new Date();
    const last = usage?.lastCall?.byEngine?.assemblyai;
    const month = usage?.month?.ym === monthOf(now) ? usage.month.byEngine?.assemblyai : null;
    const name = now.toLocaleString('en-US', { month: 'long', year: 'numeric' });
    $('usage-last').textContent = `Last call: ${pair(last)}`;
    $('usage-month').textContent = `${name}: ${pair(month)}`;
  }

  // The test limit exists only in Test mode. 2 hours is the normal limit; 2 minutes checks the limit by hand.
  function renderLimit(testMode, ms) {
    $('test-limit-section').hidden = !testMode;
    $('test-limit').value = String(ms === BC.config.TEST_SESSION_LIMIT_MS ? ms : BC.config.SESSION_LIMIT_MS);
  }

  async function refresh() {
    const { testMode, diagLog, assemblyaiKey, usage, testSessionLimitMs } = await chrome.storage.local.get([
      'testMode',
      'diagLog',
      'assemblyaiKey',
      'usage',
      'testSessionLimitMs',
    ]);
    const entries = Array.isArray(diagLog) ? diagLog : [];
    $('test-mode').checked = testMode === true;
    $('test-mode').disabled = false;
    $('log-count').textContent = String(entries.length);
    $('log-unit').textContent = entries.length === 1 ? 'event' : 'events';
    // Rewriting the field resets the reader's selection and scroll: only when the text changed, keeping both
    // (the log grows at the end, so the positions stay right).
    const text = toText(entries);
    const log = $('log');
    if (log.value !== text) {
      const { scrollTop, selectionStart, selectionEnd } = log;
      log.value = text;
      log.setSelectionRange(selectionStart, selectionEnd);
      log.scrollTop = scrollTop;
    }
    $('log-copy').disabled = !entries.length;
    $('log-clear').disabled = !entries.length;
    renderKey(assemblyaiKey);
    renderUsage(usage);
    renderLimit(testMode === true, testSessionLimitMs);
    await renderMic();
  }

  // Saves the key without spaces at the ends. The key itself is never shown or logged: the field is emptied after saving.
  async function saveKey() {
    const key = $('key').value.trim();
    $('key-error').textContent = '';
    if (!key) return;
    if (!KEY_CHARS.test(key)) {
      $('key-error').textContent = 'Key has unexpected characters.';
      return;
    }
    await chrome.storage.local.set({ assemblyaiKey: key });
    $('key').value = '';
  }

  async function copyLog() {
    try {
      await navigator.clipboard.writeText($('log').value);
      note('Copied.');
    } catch (e) {
      note(`Could not copy: ${String(e?.message || e)}`);
    }
  }

  async function clearLog() {
    const r = await chrome.runtime.sendMessage(BC.msg(BC.TO.SW, BC.MSG.LOG_CLEAR));
    if (r?.ok !== true) throw new Error(r?.error || 'no answer');
    note('Cleared.');
  }

  $('key-form').addEventListener('submit', (e) => {
    e.preventDefault();
    saveKey().catch((err) => {
      $('key-error').textContent = `Could not save: ${String(err?.message || err)}`;
    });
  });
  $('mic-allow').addEventListener('click', () => {
    BC.micPermission
      .request()
      .then(() => renderMic())
      .catch((e) => console.error('BC options: microphone request failed', e));
  });
  $('test-limit').addEventListener('change', (e) => {
    chrome.storage.local.set({ testSessionLimitMs: Number(e.target.value) }).catch((err) => {
      note(`Could not save: ${String(err?.message || err)}`);
    });
  });
  $('test-mode').addEventListener('change', (e) => {
    chrome.storage.local.set({ testMode: e.target.checked }).catch((err) => {
      note(`Could not save: ${String(err?.message || err)}`);
      refresh().catch((er) => console.error('BC options: refresh failed', er)); // the switch shows what is stored
    });
  });
  $('log-copy').addEventListener('click', copyLog);
  $('log-clear').addEventListener('click', () => clearLog().catch((e) => note(`Could not clear: ${String(e?.message || e)}`)));
  $('version').textContent = `BC assistant v${chrome.runtime.getManifest().version}`;

  // The page follows the log, the key, the minutes and the test mode while it is open.
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    const mine = ['testMode', 'diagLog', 'assemblyaiKey', 'usage', 'testSessionLimitMs'];
    if (mine.some((k) => k in changes)) refresh().catch((e) => console.error('BC options: refresh failed', e));
  });

  // The test limit choices: 2 hours (the real limit) and 2 minutes (for checks by hand).
  $('test-limit').append(
    new Option('2 hours', String(BC.config.SESSION_LIMIT_MS)),
    new Option('2 minutes', String(BC.config.TEST_SESSION_LIMIT_MS))
  );

  BC.options = { refresh };
  refresh().catch((e) => console.error('BC options: refresh failed', e));
})();
