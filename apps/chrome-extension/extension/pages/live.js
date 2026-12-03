// Live transcript page (PRD 2, section 6; design "Структура кода" and "Тексты интерфейса").
// Test mode only: the service worker sends the text over the `live-feed` port, and disconnects it when test mode is off.
// Shows what the engine heard, by the speaker: a draft line is replaced by the next draft of its track, a final one fixes it.
(() => {
  'use strict';
  const BC = (globalThis.BC = globalThis.BC || {});
  const $ = (id) => document.getElementById(id);

  const MAX_LINES = 500;
  const LABELS = { lead: 'Lead', rep: 'Manager' };
  const LIVE_PORT = 'live-feed';

  let port = null;
  const drafts = new Map(); // track -> the draft line of that track on the page

  const pad = (n) => String(n).padStart(2, '0');
  const clock = (ms) => {
    const d = new Date(ms);
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  };

  // Keeps the page at the bottom when the reader has not scrolled up.
  function keepingBottom(change) {
    const stick = window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 4;
    change();
    if (stick) window.scrollTo(0, document.documentElement.scrollHeight);
  }

  // Writes the line's text with DOM nodes and textContent only: never HTML from the engine.
  function fill(el, seg) {
    el.className = seg.isFinal ? 'line' : 'line draft';
    const time = document.createElement('span');
    time.className = 'time';
    time.textContent = clock(seg.startMs);
    const who = document.createElement('span');
    who.className = 'who';
    who.textContent = `${LABELS[seg.track] ?? seg.track}:`;
    const text = document.createElement('span');
    text.className = 'text';
    text.textContent = seg.text;
    const lag = document.createElement('span');
    lag.className = 'lag';
    lag.textContent = `(${((seg.receivedAt - seg.endMs) / 1000).toFixed(1)} s)`;
    el.replaceChildren(time, ' ', who, ' ', text, ' ', lag);
  }

  function dropOldLines() {
    const lines = $('lines');
    while (lines.children.length > MAX_LINES) lines.firstElementChild.remove();
    for (const [track, el] of drafts) if (!el.isConnected) drafts.delete(track);
  }

  // An empty text drops the track's draft: the engine has nothing to show for it any more (PRD 3 reads the same rule).
  function onSegment(seg) {
    const draft = drafts.get(seg.track);
    if (!seg.text) {
      if (draft) {
        keepingBottom(() => draft.remove());
        drafts.delete(seg.track);
      }
      return;
    }
    let el = draft;
    keepingBottom(() => {
      if (!el) {
        el = document.createElement('div');
        $('lines').append(el);
      }
      fill(el, seg);
      dropOldLines();
    });
    if (seg.isFinal) drafts.delete(seg.track);
    else drafts.set(seg.track, el);
  }

  function renderStatus(status) {
    if (!status) $('status').textContent = 'Transcriber: not started';
    else $('status').textContent = `Transcriber: ${status.state}${status.error ? ` · ${status.error}` : ''}`;
  }

  // Test mode on: the feed is open. Off: nothing is shown and the port is closed.
  function applyMode(testMode) {
    $('off').hidden = testMode === true;
    if (testMode === true) connect();
    else if (port) {
      port.disconnect();
      port = null;
    }
  }

  function connect() {
    if (port) return;
    port = chrome.runtime.connect({ name: LIVE_PORT });
    port.onMessage.addListener(({ type, payload }) => {
      if (type === BC.MSG.TRANSCRIPT_SEGMENT) onSegment(payload);
    });
    port.onDisconnect.addListener(() => {
      port = null;
      // The service worker dropped the feed: reconnect in a second, if test mode is still on.
      setTimeout(() => {
        chrome.storage.local.get('testMode').then((r) => {
          if (r.testMode === true) connect();
        });
      }, 1000);
    });
  }

  chrome.storage.local.get('testMode').then((r) => applyMode(r.testMode === true));
  chrome.storage.session.get('transcriber').then((r) => renderStatus(r.transcriber ?? null));

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && 'testMode' in changes) applyMode(changes.testMode.newValue === true);
    if (area === 'session' && 'transcriber' in changes) renderStatus(changes.transcriber.newValue ?? null);
  });
})();
