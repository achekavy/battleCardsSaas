// Settings page: Test mode switch and the diagnostic log (chrome.storage.local `testMode`, `diagLog`).
// The log is written by the service worker (background/diag-log.js); this page shows and copies it,
// and clears it through the service worker (`log/clear`) so the clear and the batch writes go one after another.
(() => {
  'use strict';
  const BC = (globalThis.BC = globalThis.BC || {});
  const $ = (id) => document.getElementById(id);

  let noteTimer = null;
  function note(text) {
    $('log-note').textContent = text;
    clearTimeout(noteTimer);
    if (text) noteTimer = setTimeout(() => note(''), 3000);
  }

  // One JSON line per entry.
  const toText = (entries) => entries.map((e) => JSON.stringify(e)).join('\n');

  async function refresh() {
    const { testMode, diagLog } = await chrome.storage.local.get(['testMode', 'diagLog']);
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

  $('test-mode').addEventListener('change', (e) => {
    chrome.storage.local.set({ testMode: e.target.checked }).catch((err) => {
      note(`Could not save: ${String(err?.message || err)}`);
      refresh().catch((er) => console.error('BC options: refresh failed', er)); // the switch shows what is stored
    });
  });
  $('log-copy').addEventListener('click', copyLog);
  $('log-clear').addEventListener('click', () => clearLog().catch((e) => note(`Could not clear: ${String(e?.message || e)}`)));
  $('version').textContent = `BC assistant v${chrome.runtime.getManifest().version}`;

  // The log grows while this page is open: keep it current.
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && ('testMode' in changes || 'diagLog' in changes)) refresh().catch((e) => console.error('BC options: refresh failed', e));
  });

  BC.options = { refresh };
  refresh().catch((e) => console.error('BC options: refresh failed', e));
})();
