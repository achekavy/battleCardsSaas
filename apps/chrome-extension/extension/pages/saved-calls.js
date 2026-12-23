// Saved calls page: the list of calls and one call (docs/design/saved-transcripts.md, "Что видит менеджер").
// Opened only by the manager (the toolbar menu's Saved calls button). The data comes only from the service worker
// (calls/* messages): the page never reads the database. Every text, including the lead's words, goes in with
// textContent: never HTML. Words never go to the console. The page does not refresh by itself.
(() => {
  'use strict';
  const BC = (globalThis.BC = globalThis.BC || {});
  const F = BC.callFormat;
  const $ = (id) => document.getElementById(id);

  const TEXT = {
    notFound: 'This call is not found. It may have been deleted.',
    inProgress: "In progress. The page doesn't update by itself: open the call again to see new words.",
    readFailed: 'Could not read saved calls. Reload the page.',
    deleteFailed: 'Could not delete. Try again.',
    toggleFailed: 'Could not change this setting. Try again.',
    deleteBusy: 'This call is still in progress. Delete it when the call is over.',
    downloadFailed: 'Could not read this call. Reload the page.',
    copyFailed: 'Could not copy. Use Download instead.',
    confirmOne: "Delete this call? You can't undo this.",
    confirmAll: (n, inProgress) => `Delete all ${n} saved ${n === 1 ? 'call' : 'calls'}? You can't undo this.${inProgress ? ' A call in progress stays.' : ''}`,
  };
  const COPIED_MS = 1000;

  // The service worker's answer; null if it did not answer at all (sendMessage may also throw at once).
  async function ask(type, payload = {}) {
    try {
      return await chrome.runtime.sendMessage(BC.msg(BC.TO.SW, type, payload));
    } catch {
      return null;
    }
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }
  function button(label, { action, className, aria } = {}) {
    const b = el('button', className, label);
    b.type = 'button';
    if (action) b.dataset.action = action;
    if (aria) b.setAttribute('aria-label', aria);
    return b;
  }

  // --- confirmation: a line instead of the button; one at a time ---

  let closeConfirm = null;
  // Replaces `trigger` with the question and Delete / Cancel. onYes runs after Delete; it must redraw or call restore.
  function askConfirm(trigger, message, onYes) {
    closeConfirm?.(false);
    const box = el('span', 'confirm');
    box.setAttribute('role', 'group');
    box.setAttribute('aria-label', message);
    const yes = button('Delete', { className: 'yes' });
    const no = button('Cancel', { className: 'no' });
    box.append(el('span', 'confirm-text', message), yes, no);
    const restore = (focus) => {
      box.remove();
      trigger.hidden = false;
      if (focus) trigger.focus();
      if (closeConfirm === restore) closeConfirm = null;
    };
    closeConfirm = restore;
    no.addEventListener('click', () => restore(true));
    box.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !yes.disabled) restore(true); // not while the request is on its way
    });
    yes.addEventListener('click', async () => {
      yes.disabled = true;
      no.disabled = true;
      await onYes(restore);
    });
    trigger.hidden = true;
    trigger.after(box);
    no.focus(); // the safe choice is under the keyboard
  }

  // --- download and copy ---

  // {call, phrases}; 'not_found' if there is no such call; null if it could not be read.
  async function loadCall(callId) {
    const res = await ask(BC.MSG.CALLS_GET, { callId });
    if (res?.ok) return res;
    return res?.error === 'not_found' ? 'not_found' : null;
  }
  function saveFile(name, text) {
    const url = URL.createObjectURL(new Blob([text], { type: 'text/markdown;charset=utf-8' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }
  async function download(callId, say) {
    const found = await loadCall(callId);
    if (!found?.call || found.call.status !== 'closed') return say(TEXT.downloadFailed);
    say('');
    saveFile(F.fileName(found.call), F.fileText(found.call, found.phrases));
  }

  // --- the list ---

  let listRun = 0; // only the latest read draws

  function renderRow(call) {
    const open = call.status === 'open';
    const row = el('div', 'row');
    row.dataset.callId = call.callId;
    const info = el('div', 'info');
    info.append(el('span', 'when', F.formatTime(call.startedAt)), ' · ', el('span', 'dur', open ? 'In progress' : F.formatDuration(F.durationOf(call))));
    if (call.meetCode) info.append(' · ', el('span', 'code', call.meetCode));
    const actions = el('div', 'actions');
    const at = F.formatTime(call.startedAt);
    const link = el('a', 'btn', 'Open');
    link.href = `saved-calls.html?call=${encodeURIComponent(call.callId)}`;
    link.dataset.action = 'open';
    link.setAttribute('aria-label', `Open the call from ${at}`);
    actions.append(link);
    if (!open) {
      const dl = button('Download', { action: 'download', aria: `Download the call from ${at}` });
      const del = button('Delete', { action: 'delete', aria: `Delete the call from ${at}` });
      dl.addEventListener('click', () => download(call.callId, say));
      del.addEventListener('click', () =>
        askConfirm(del, TEXT.confirmOne, async (restore) => {
          const res = await ask(BC.MSG.CALLS_DELETE, { callId: call.callId });
          if (res?.ok) return showList(true);
          restore(true);
          say(res?.error === 'in_progress' ? TEXT.deleteBusy : TEXT.deleteFailed);
        })
      );
      actions.append(dl, del);
    }
    row.append(info, actions);
    return row;
  }

  const say = (text) => {
    $('list-status').textContent = text;
  };

  function renderList(calls, totalBytes) {
    const now = Date.now();
    $('summary').textContent = `${calls.length} ${calls.length === 1 ? 'call' : 'calls'} · ${F.formatSize(totalBytes)}`;
    $('empty').hidden = calls.length > 0;
    $('list').replaceChildren(
      ...F.groupByDay(calls, now).flatMap((group) => [
        el('h2', 'day', group.label),
        ...group.calls.map(renderRow),
      ])
    );
    const closed = calls.filter((c) => c.status === 'closed').length;
    const inProgress = calls.length > closed;
    const all = $('delete-all');
    all.disabled = closed === 0;
    all.onclick = () =>
      askConfirm(all, TEXT.confirmAll(closed, inProgress), async (restore) => {
        const res = await ask(BC.MSG.CALLS_DELETE_ALL);
        if (res?.ok) return showList(true);
        restore(true);
        say(TEXT.deleteFailed);
      });
  }

  async function showList(afterDelete = false) {
    $('list-view').hidden = false;
    $('call-view').hidden = true;
    closeConfirm?.(false);
    const mine = ++listRun;
    const res = await ask(BC.MSG.CALLS_LIST);
    if (mine !== listRun) return;
    if (!res?.ok) {
      // Nothing stale: rows read before (one may be just deleted) and Delete all go away with the error.
      $('summary').textContent = '';
      $('empty').hidden = true;
      $('list').replaceChildren();
      $('delete-all').disabled = true;
      say(TEXT.readFailed);
      return;
    }
    say('');
    renderList(res.calls, res.totalBytes);
    if (afterDelete) $('list-title').focus(); // the deleted button is gone: keep the keyboard place
  }

  async function setupToggle() {
    // The switch is disabled in the HTML until the stored state is known: an unchecked box must not say
    // "off" while transcripts are being saved. If the state cannot be read, it stays disabled.
    const { saveTranscripts } = await chrome.storage.local.get('saveTranscripts');
    $('toggle').checked = saveTranscripts !== false; // no key = on
    $('toggle').disabled = false;
    $('toggle').addEventListener('change', (e) => {
      const wanted = e.target.checked;
      chrome.storage.local.set({ saveTranscripts: wanted }).catch(() => {
        e.target.checked = !wanted; // the value before this click, whatever later clicks did
        say(TEXT.toggleFailed);
      });
    });
  }

  // --- one call ---

  function renderPhrase(p) {
    const row = el('p', 'phrase');
    row.append(el('span', 'time', F.formatClock(p.at)), el('span', 'who', p.track === 'lead' ? 'Lead' : 'You'), el('span', 'text', p.text));
    return row;
  }

  async function showCall(callId) {
    $('list-view').hidden = true;
    $('call-view').hidden = false;
    const status = (text) => {
      $('status').textContent = text;
    };
    const res = await loadCall(callId);
    // A call without a phrase is not in the list either (design, decision 13). A read error is not "not found":
    // the call may be there, and "It may have been deleted" would scare the manager for nothing.
    if (!res?.call || res.call.phraseCount === 0) {
      $('title').textContent = 'Saved call';
      $('call-actions').hidden = true;
      status(res === null ? TEXT.readFailed : TEXT.notFound);
      return;
    }
    const { call, phrases } = res;
    const open = call.status === 'open';
    $('title').textContent = F.callTitle(call);
    document.title = `BC assistant: ${F.callTitle(call)}`;
    $('phrases').replaceChildren(...F.sortPhrases(phrases).map(renderPhrase));
    $('call-actions').hidden = open;
    status(open ? TEXT.inProgress : '');
    if (open) return;
    const text = () => F.fileText(call, phrases);
    $('download').addEventListener('click', () => saveFile(F.fileName(call), text()));
    $('copy').addEventListener('click', async () => {
      const copy = $('copy');
      try {
        await navigator.clipboard.writeText(text());
      } catch {
        status(TEXT.copyFailed);
        return;
      }
      status('');
      copy.textContent = 'Copied';
      setTimeout(() => {
        copy.textContent = 'Copy';
      }, COPIED_MS);
    });
    const del = $('delete');
    del.addEventListener('click', () =>
      askConfirm(del, TEXT.confirmOne, async (restore) => {
        const result = await ask(BC.MSG.CALLS_DELETE, { callId });
        if (result?.ok) {
          location.href = 'saved-calls.html';
          return;
        }
        restore(true);
        status(result?.error === 'in_progress' ? TEXT.deleteBusy : TEXT.deleteFailed);
      })
    );
  }

  const callId = new URLSearchParams(location.search).get('call');
  if (callId) {
    showCall(callId).catch(() => {
      $('status').textContent = TEXT.readFailed;
    });
  } else {
    setupToggle().catch(() => {
      $('toggle').indeterminate = true; // neither on nor off: the state is unknown
    });
    showList().catch(() => say(TEXT.readFailed));
  }
})();
