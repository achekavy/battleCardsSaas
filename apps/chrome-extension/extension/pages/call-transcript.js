// The opener can hand over a viewId. Only the worker sends transcript data.
(() => {
  'use strict';
  const rows = new Map();
  const compact = document.getElementById('compact');
  const history = document.getElementById('history');
  const header = document.getElementById('transcript-header');
  const title = header.querySelector('h1');
  const voice = document.getElementById('voice-indicator');
  const timeFormat = new Intl.DateTimeFormat(undefined, {
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  });
  let layout;
  let port;
  let followedTop = null;
  const pending = new Map();

  function element(tag, className, text) {
    const node = document.createElement(tag);
    node.className = className;
    node.textContent = text;
    return node;
  }

  const trackLabel = (track) => element('span', `track ${track}`, track === 'lead' ? 'Lead' : 'You');

  function upsert(row) {
    const entry = rows.get(row.id);
    if (entry) {
      entry.row = row;
      if (entry.text.textContent !== row.text) entry.text.textContent = row.text;
      return;
    }
    const node = element('div', 'utterance', '');
    node.dataset.id = row.id;
    const meta = element('div', 'meta', '');
    meta.append(trackLabel(row.track), element('time', '', timeFormat.format(row.at)));
    const text = element('div', 'speech', row.text);
    node.append(meta, text);
    history.append(node);
    rows.set(row.id, { row, node, text });
  }

  function clear() {
    rows.clear();
    history.replaceChildren();
    compact.replaceChildren();
    compact.hidden = true;
    history.hidden = true;
    header.hidden = true;
    layout = undefined;
    followedTop = null;
  }

  function rightAlign() {
    if (layout === 'compact') compact.scrollLeft = compact.scrollWidth;
  }

  function drawCompact() {
    let remaining = 1000;
    const visible = [];
    for (let node = history.lastElementChild; node && remaining > 0; node = node.previousElementSibling) {
      const { track, text } = rows.get(Number(node.dataset.id)).row;
      let start = Math.max(0, text.length - remaining);
      const first = text.charCodeAt(start);
      if (start > 0 && first >= 0xdc00 && first <= 0xdfff) start++;
      if (start < text.length) visible.push({ track, text: text.slice(start) });
      if (start > 0) break;
      remaining -= text.length + 1;
    }
    const contents = document.createDocumentFragment();
    let track;
    for (const row of visible.reverse()) {
      if (track !== undefined) contents.append(' ');
      if (track !== row.track) contents.append(trackLabel(row.track), ' ');
      contents.append(row.text);
      track = row.track;
    }
    if (!rows.size) contents.append(element('span', 'listening', 'Listening…'));
    compact.replaceChildren(contents);
    rightAlign();
  }

  const atBottom = () => history.scrollHeight - history.clientHeight - history.scrollTop <= 2;
  const followsEnd = () => history.scrollTop === followedTop || atBottom();

  function bottom() {
    history.scrollTop = history.scrollHeight;
    followedTop = history.scrollTop;
  }

  function firstVisible() {
    const top = history.getBoundingClientRect().top;
    let lo = 0;
    let hi = history.children.length;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (history.children[mid].getBoundingClientRect().bottom <= top) lo = mid + 1;
      else hi = mid;
    }
    return history.children[lo];
  }

  function preserveScroll(change) {
    if (history.hidden) return change();
    if (followsEnd()) {
      change();
      bottom();
      return;
    }
    const anchor = firstVisible();
    const next = anchor?.nextElementSibling;
    const top = anchor?.getBoundingClientRect().top;
    change();
    const kept = anchor?.isConnected ? anchor : next;
    if (kept) history.scrollTop += kept.getBoundingClientRect().top - top;
  }

  function show(next) {
    layout = next;
    document.body.dataset.layout = layout;
    header.hidden = false;
    title.hidden = layout !== 'expanded';
    compact.hidden = layout !== 'compact';
    history.hidden = layout !== 'expanded';
    if (layout === 'expanded') bottom();
    else drawCompact();
  }

  function showSpeech(speaking) {
    const label = speaking ? 'Speech detected' : 'No speech detected';
    voice.toggleAttribute('data-speaking', speaking);
    voice.title = label;
    voice.setAttribute('aria-label', label);
  }

  function receive(message) {
    if (message.type === 'transcript/reset') {
      clear();
      for (const row of message.rows) upsert(row);
      showSpeech(message.speaking);
      show(message.layout);
    } else if (layout && message.type === 'transcript/speech') {
      showSpeech(message.speaking);
    } else if (layout && message.type === 'transcript/layout') {
      show(message.layout);
    } else if (layout && message.type === 'transcript/upsert') {
      preserveScroll(() => upsert(message.row));
      if (layout === 'compact') drawCompact();
    } else if (layout && message.type === 'transcript/remove') {
      preserveScroll(() => {
        rows.get(message.id)?.node.remove();
        rows.delete(message.id);
      });
      if (layout === 'compact') drawCompact();
    }
  }

  new ResizeObserver(rightAlign).observe(compact);
  // The PiP can finish resizing the iframe after the new layout message arrives.
  new ResizeObserver(() => {
    if (layout === 'expanded' && followsEnd()) bottom();
  }).observe(history);
  history.addEventListener('scroll', () => {
    if (layout === 'expanded' && history.scrollTop !== followedTop) {
      followedTop = atBottom() ? history.scrollTop : null;
    }
  });
  window.addEventListener('message', (event) => {
    const { source, origin, data } = event;
    // Chrome reports the Meet opener as the source of calls made by its isolated world.
    const opener = parent !== window && parent.opener;
    if (port || !event.isTrusted || !opener || source !== opener || origin !== 'https://meet.google.com' ||
        data?.type !== 'transcript/bind' || typeof data.viewId !== 'string' || pending.has(data.viewId)) return;
    const { viewId } = data;
    const candidate = chrome.runtime.connect({ name: 'call-transcript-view' });
    pending.set(viewId, candidate);
    candidate.onMessage.addListener((message) => {
      if (!port) {
        if (message.type !== 'transcript/reset') return;
        // A bind from the opener is only a candidate until the worker delivers the snapshot.
        port = candidate;
        for (const other of pending.values()) {
          if (other !== port) other.disconnect();
        }
        pending.clear();
      }
      if (port === candidate) receive(message);
    });
    candidate.onDisconnect.addListener(() => {
      void chrome.runtime.lastError;
      pending.delete(viewId);
      if (port === candidate) clear();
    });
    candidate.postMessage({ type: 'transcript/bind', viewId });
  });
})();
