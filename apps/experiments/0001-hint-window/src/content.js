// BC spike 0001 — controller in the Meet tab (isolated content-script world, top frame only).
// Opens the floating hint window (Document Picture-in-Picture), applies the privacy rules
// while the screen is shared, shows in-page test controls and writes the event log.
// Throwaway experiment code, not product code.
(() => {
  'use strict';

  if (window.top !== window) return;
  if (window.__bcSpike0001Iso) return;
  window.__bcSpike0001Iso = true;

  const TAG = '__bcSpike0001';
  const DEFAULT_SETTINGS = {
    meetAutoPip: 'leave', // A: leave Meet alone | B: 'block' | C: 'ours'
    hintsInMeetPip: false, // D
    shareStart: 'blank', // 'blank' | 'close'
    windowShare: 'hide', // 'hide' | 'leak-test'
    gateMs: 250,
    preferInitialPlacement: false,
    pipWidth: 360,
    pipHeight: 260,
  };
  const MAIN_KEYS = ['meetAutoPip', 'gateMs', 'pipWidth', 'pipHeight', 'preferInitialPlacement'];
  const MAX_EXPANDED = 2;
  const MAX_ROWS = 5;
  const PROMPT_TIMEOUT_MS = 15000;
  const LEAVE_CONFIRM_MS = 2500;

  const S = {
    settings: Object.assign({}, DEFAULT_SETTINGS),
    assistantOn: false,
    enabledBy: null,
    // our hint window
    pip: null,
    pipSource: null,
    pipAuto: false,
    pipOpenedAt: 0,
    closingByUs: null,
    lastBounds: null,
    boundsDirty: false,
    // privacy
    privacyMode: 'normal', // normal | blank | hide-all | leak-test | no-tracking
    hiddenSince: 0,
    closedByPrivacy: false,
    unsafeShareSeen: false,
    shareByInst: {}, // MAIN instance id -> { pending, tracks }
    mainTop: null,
    hookLost: false,
    // Meet's own floating window
    meetPip: null,
    lastMeetPipRequestAt: 0,
    // cards
    cards: [],
    cardSeq: 0,
    showAllRows: false,
    // call state
    pc: { connected: 0, total: 0 },
    leaveBtn: false,
    inCall: false,
    leftCandidateAt: 0,
    promptShownThisCall: false,
    promptTimer: null,
    lastVisibleAt: Date.now(),
  };

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------
  function el(doc, tag, cls, text) {
    const node = doc.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }

  function debounce(fn, ms) {
    let timer = null;
    return (...args) => {
      clearTimeout(timer);
      timer = setTimeout(() => fn(...args), ms);
    };
  }

  function bounds(w) {
    try {
      return { x: w.screenX, y: w.screenY, w: w.outerWidth, h: w.outerHeight, iw: w.innerWidth, ih: w.innerHeight };
    } catch (_) {
      return null;
    }
  }

  function activationNow() {
    return navigator.userActivation ? navigator.userActivation.isActive : null;
  }

  function log(type, data) {
    const entry = { t: Date.now(), ctx: 'meet', type, data: data || {} };
    try {
      chrome.runtime.sendMessage({ kind: 'log', entry }).catch(() => {});
    } catch (_) {
      /* extension was reloaded; this content script is orphaned */
    }
  }

  // ---------------------------------------------------------------------------
  // Bridge with the MAIN world (main-world.js)
  // ---------------------------------------------------------------------------
  function toMain(type, data) {
    window.postMessage({ [TAG]: 1, from: 'iso', type, data: data || {} }, location.origin);
  }

  function sendSettingsToMain() {
    const s = {};
    for (const k of MAIN_KEYS) s[k] = S.settings[k];
    toMain('settings', s);
  }

  window.addEventListener('message', (e) => {
    const d = e.data;
    if (!d || d[TAG] !== 1 || d.from !== 'main') return;
    onMain(d);
  });

  const SHARE_EVENTS = new Set(['gdm-call', 'gdm-resolved', 'gdm-rejected', 'share-state', 'gdm-hook-lost']);

  function onMain(d) {
    const type = d.type;
    const data = d.data || {};
    if (!(type === 'share-state' && data.reason === 'poll')) {
      log(`main:${type}`, Object.assign({ frame: d.frame }, data));
    }
    if (typeof data.pending === 'number' && Array.isArray(data.tracks)) {
      S.shareByInst[d.inst] = { pending: data.pending, tracks: data.tracks };
    }
    switch (type) {
      case 'main-ready':
        if (d.frame === 'top') {
          S.mainTop = data;
          renderChip();
        }
        break;
      case 'gdm-hook-lost':
        if (d.frame === 'top') S.hookLost = true;
        break;
      case 'meet-pip-request':
        S.lastMeetPipRequestAt = Date.now();
        break;
      case 'pc-state':
        if (d.frame === 'top') {
          S.pc = { connected: data.connected, total: data.total };
          updateInCall();
        }
        break;
      default:
        break;
    }
    if (SHARE_EVENTS.has(type)) applyPrivacy(type);
    if (type === 'gdm-resolved' && d.frame === 'top' && data.surface !== 'browser') ackWhenHidden(data.id);
  }

  // ---------------------------------------------------------------------------
  // Privacy rules (PRD 1, section 5)
  // ---------------------------------------------------------------------------
  function shareAgg() {
    let pending = 0;
    const tracks = [];
    for (const key of Object.keys(S.shareByInst)) {
      const s = S.shareByInst[key];
      pending += s.pending || 0;
      for (const t of s.tracks || []) tracks.push(t);
    }
    return { pending, tracks };
  }

  function trackingReliable() {
    return !!(S.mainTop && S.mainTop.hooks && S.mainTop.hooks.gdm) && !S.hookLost;
  }

  function computePrivacyMode() {
    if (S.assistantOn && !trackingReliable()) return 'no-tracking'; // PRD 1, 5.7: no hints at all
    const { pending, tracks } = shareAgg();
    const unsafe = tracks.filter((t) => t.state === 'live' && t.surface !== 'browser');
    if (unsafe.some((t) => t.surface !== 'window')) return 'hide-all'; // entire screen or unknown
    if (unsafe.length) return S.settings.windowShare === 'leak-test' ? 'leak-test' : 'hide-all';
    if (pending > 0) return S.settings.shareStart === 'close' ? 'hide-all' : 'blank';
    return 'normal';
  }

  function applyPrivacy(reason) {
    const prev = S.privacyMode;
    const mode = computePrivacyMode();
    const agg = shareAgg();
    if (agg.tracks.some((t) => t.state === 'live' && t.surface !== 'browser')) S.unsafeShareSeen = true;
    if (mode === prev) return;
    S.privacyMode = mode;
    log('privacy-mode', { from: prev, to: mode, reason, pending: agg.pending, tracks: agg.tracks });
    if (prev === 'normal') S.hiddenSince = Date.now();
    // The in-page controls hide during any share; with broken tracking they stay to show the warning.
    setChipHidden(mode !== 'normal' && mode !== 'no-tracking');
    if (mode === 'hide-all' || mode === 'no-tracking') {
      if (livePip()) {
        S.closedByPrivacy = true;
        closePip(`privacy:${reason}`);
      }
      removeMeetPipPanel();
    } else if (mode === 'blank') {
      renderPip();
      removeMeetPipPanel();
    } else {
      renderPip();
      renderMeetPipPanel();
    }
    if (mode === 'normal') onPrivacyCleared(prev);
  }

  function onPrivacyCleared(prev) {
    const hidden = S.cards.filter((c) => c.addedAt >= S.hiddenSince).length;
    const unsafe = S.unsafeShareSeen;
    S.unsafeShareSeen = false;
    if (unsafe && S.settings.windowShare === 'leak-test') {
      setSetting('windowShare', 'hide');
      log('leak-test-reset', {});
    }
    if (S.assistantOn && S.closedByPrivacy && !livePip() && prev !== 'no-tracking') {
      const text = unsafe
        ? `While you were sharing your screen, hints hidden: ${hidden}. Share a tab instead — then only you see hints.`
        : 'The hint window was hidden while you were choosing what to share.';
      showToast(text, 'Show hint window', () => openPip('restore-after-share'));
      log('restore-offered', { hidden, unsafe, prev });
    }
    S.closedByPrivacy = false;
    renderChip();
  }

  // Tells main-world.js that our window is gone, so Meet may get the stream.
  async function ackWhenHidden(id) {
    const t0 = performance.now();
    let closed = true;
    if (S.privacyMode !== 'leak-test') closed = await waitPipClosed(450);
    toMain('hide-ack', { id });
    log('hide-ack', { id, waitedMs: Math.round(performance.now() - t0), closed, privacyMode: S.privacyMode });
  }

  function waitPipClosed(timeoutMs) {
    return new Promise((resolve) => {
      if (!livePip()) {
        resolve(true);
        return;
      }
      const t0 = Date.now();
      const timer = setInterval(() => {
        if (!livePip() || Date.now() - t0 > timeoutMs) {
          clearInterval(timer);
          resolve(!livePip());
        }
      }, 15);
    });
  }

  function setSetting(key, value) {
    chrome.storage.local
      .get('settings')
      .then(({ settings }) => {
        const next = Object.assign({}, DEFAULT_SETTINGS, settings || {}, { [key]: value });
        return chrome.storage.local.set({ settings: next });
      })
      .catch(() => {});
  }

  // ---------------------------------------------------------------------------
  // Our hint window (Document Picture-in-Picture)
  // ---------------------------------------------------------------------------
  const dppIso = window.documentPictureInPicture;

  function livePip() {
    const w = S.pip;
    return w && !w.closed ? w : null;
  }

  // Must be called synchronously from a click handler: requestWindow() needs a user activation.
  function openPip(source) {
    if (livePip()) {
      log('pip-open-skip', { source, reason: 'already-open' });
      renderPip();
      return;
    }
    if (!dppIso) {
      log('pip-open-failed', { source, msg: 'documentPictureInPicture is not available' });
      return;
    }
    if (S.privacyMode === 'hide-all') {
      log('pip-open-blocked', { source, reason: 'window or screen share in progress' });
      showToast('Hints stay hidden while you share a window or the entire screen.');
      return;
    }
    if (S.privacyMode === 'no-tracking') {
      log('pip-open-blocked', { source, reason: 'screen-share tracking is not working' });
      showToast('Screen-share tracking does not work on this page, so hints stay hidden. Reload the Meet tab.');
      return;
    }
    const activation = activationNow();
    const options = {
      width: S.settings.pipWidth,
      height: S.settings.pipHeight,
      preferInitialWindowPlacement: !!S.settings.preferInitialPlacement,
      disallowReturnToOpener: true,
    };
    const root = document.documentElement;
    root.setAttribute('data-bc-spike-opening', source);
    const t0 = performance.now();
    let promise;
    try {
      promise = dppIso.requestWindow(options);
    } catch (e) {
      root.removeAttribute('data-bc-spike-opening');
      log('pip-open-failed', { source, world: 'isolated', name: e && e.name, msg: e && e.message, activation, sync: true });
      onOpenFailed(source, e, activation);
      return;
    }
    promise.then(
      (w) => {
        root.removeAttribute('data-bc-spike-opening');
        try {
          w.document.documentElement.setAttribute('data-bc-spike', source);
        } catch (_) {
          /* ignore */
        }
        log('pip-opened', {
          source,
          world: 'isolated',
          ms: Math.round(performance.now() - t0),
          activation,
          bounds: bounds(w),
          meetPipWasOpen: !!S.meetPip,
        });
        adoptPip(w, source, false);
      },
      (e) => {
        root.removeAttribute('data-bc-spike-opening');
        log('pip-open-failed', { source, world: 'isolated', name: e && e.name, msg: e && e.message, activation });
        onOpenFailed(source, e, activation);
      }
    );
  }

  function onOpenFailed(source, error, activation) {
    // Activation was there, yet the isolated world failed: retry once from the MAIN world.
    if (activation && error && error.name === 'NotAllowedError' && !String(source).startsWith('main:')) {
      log('pip-open-retry-main', { source });
      toMain('open-ours', { source });
      return;
    }
    showToast('The hint window needs one click to open.', 'Open hint window', () => openPip('one-more-click'));
  }

  function adoptPip(w, source, auto) {
    if (S.pip === w) return;
    S.pip = w;
    S.pipSource = source;
    S.pipAuto = !!auto;
    S.pipOpenedAt = Date.now();
    S.closedByPrivacy = false;
    installPipStyles(w);
    w.addEventListener('pagehide', () => onPipHide(w));
    w.addEventListener(
      'resize',
      debounce(() => log('pip-resized', { bounds: bounds(w) }), 500)
    );
    startBoundsWatch(w);
    hideToast();
    renderPip();
    renderChip();
    setTimeout(() => {
      try {
        log('pip-focus-check', { pipHasFocus: w.document.hasFocus(), meetHasFocus: document.hasFocus() });
      } catch (_) {
        /* ignore */
      }
    }, 400);
    // Safety net: a window that appeared during a window/screen share is closed at once.
    if (S.privacyMode === 'hide-all' || S.privacyMode === 'no-tracking') {
      S.closedByPrivacy = true;
      closePip('privacy:opened-while-hidden');
    }
  }

  function closePip(reason) {
    const w = livePip();
    if (!w) return;
    S.closingByUs = reason;
    try {
      w.close();
    } catch (e) {
      log('pip-close-error', { reason, msg: String((e && e.message) || e) });
    }
  }

  function onPipHide(w) {
    if (S.pip !== w) return;
    const facts = {
      byPlugin: S.closingByUs,
      source: S.pipSource,
      auto: S.pipAuto,
      openSec: Math.round((Date.now() - S.pipOpenedAt) / 100) / 10,
      msSinceMeetPipRequest: S.lastMeetPipRequestAt ? Date.now() - S.lastMeetPipRequestAt : null,
      meetVisibility: document.visibilityState,
      msSinceMeetVisible: document.visibilityState === 'visible' ? Date.now() - S.lastVisibleAt : null,
      lastBounds: S.lastBounds,
    };
    S.pip = null;
    S.closingByUs = null;
    stopBoundsWatch();
    log('pip-closed', facts);
    setTimeout(() => {
      let nowOpen = null;
      try {
        const cur = dppIso && dppIso.window;
        if (cur) nowOpen = cur.document.documentElement.hasAttribute('data-bc-spike') ? 'ours' : 'meet';
      } catch (_) {
        /* ignore */
      }
      log('pip-closed-followup', { nowOpen });
    }, 1500);
    if (!facts.byPlugin && S.assistantOn && S.privacyMode === 'normal') {
      showToast('The hint window was closed.', 'Open hint window', () => openPip('restore'));
    }
    renderChip();
  }

  let boundsTimer = null;
  function startBoundsWatch(w) {
    stopBoundsWatch();
    S.lastBounds = bounds(w);
    S.boundsDirty = false;
    boundsTimer = setInterval(() => {
      if (!livePip()) {
        stopBoundsWatch();
        return;
      }
      const b = bounds(w);
      const a = S.lastBounds;
      if (b && a && (b.x !== a.x || b.y !== a.y || b.w !== a.w || b.h !== a.h)) {
        S.lastBounds = b;
        S.boundsDirty = true;
      } else if (S.boundsDirty) {
        S.boundsDirty = false;
        log('pip-bounds', { bounds: S.lastBounds, screen: { w: screen.availWidth, h: screen.availHeight } });
      }
    }, 1000);
  }

  function stopBoundsWatch() {
    if (boundsTimer) clearInterval(boundsTimer);
    boundsTimer = null;
  }

  function resizePip(w, size) {
    const width = S.settings.pipWidth;
    const height = size === 'small' ? 110 : S.settings.pipHeight;
    try {
      w.resizeTo(width, height);
      log('pip-resize-ok', { size, width, height });
    } catch (e) {
      log('pip-resize-failed', { size, name: e && e.name, msg: e && e.message });
    }
  }

  // Detects Meet's own floating window and our windows opened from the MAIN world.
  if (dppIso) {
    dppIso.addEventListener('enter', (e) => {
      const w = e.window;
      const opening = document.documentElement.getAttribute('data-bc-spike-opening');
      if (opening) {
        log('pip-enter', { ours: true, opening });
        if (opening === 'autopip' || opening.startsWith('main:')) adoptPip(w, opening, opening === 'autopip');
        return;
      }
      S.meetPip = w;
      log('meet-pip-enter', { bounds: bounds(w), oursStillOpen: !!livePip() });
      try {
        w.addEventListener('pagehide', () => {
          if (S.meetPip === w) {
            S.meetPip = null;
            log('meet-pip-closed', {});
          }
        });
      } catch (_) {
        /* ignore */
      }
      setTimeout(renderMeetPipPanel, 400);
    });
  }

  // ---------------------------------------------------------------------------
  // Rendering: our window, cards, and variant D panel inside Meet's window
  // ---------------------------------------------------------------------------
  const PIP_CSS = `
    :root { color-scheme: dark; }
    html, body { margin: 0; padding: 0; height: 100%; background: #1d2127; color: #e8eaed;
      font: 13px/1.35 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif; overflow-y: auto; }
    body.blank { background: #4a4f57; }
    .hdr { display: flex; align-items: center; gap: 6px; padding: 5px 8px; font-size: 11px; color: #9aa0a6;
      border-bottom: 1px solid #2f343b; position: sticky; top: 0; background: #1d2127; }
    .dot { width: 8px; height: 8px; border-radius: 50%; background: #9aa0a6; flex: none; }
    .dot.on { background: #34a853; }
    .tag { margin-left: auto; letter-spacing: .08em; color: #f28b82; font-weight: 700; }
    .hbtn { border: 0; background: #2f343b; color: #e8eaed; border-radius: 4px; width: 20px; height: 18px;
      cursor: pointer; padding: 0; font-size: 12px; line-height: 18px; }
    .list { padding: 6px; display: flex; flex-direction: column; gap: 6px; }
    .card { background: #ffd84d; color: #111; border-radius: 6px; padding: 7px 26px 8px 10px; position: relative; }
    .card .meta { font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: .04em; opacity: .75; }
    .card .title { font-weight: 700; margin: 2px 0 3px; }
    .card .body { display: -webkit-box; -webkit-line-clamp: 5; -webkit-box-orient: vertical; overflow: hidden; }
    .card .x { position: absolute; top: 3px; right: 4px; border: 0; background: transparent; font-size: 17px;
      line-height: 17px; cursor: pointer; color: #111; padding: 2px; }
    .row { background: #2b3038; color: #e8eaed; border-radius: 6px; padding: 5px 8px; white-space: nowrap;
      overflow: hidden; text-overflow: ellipsis; cursor: pointer; }
    .more { align-self: flex-start; border: 0; background: transparent; color: #8ab4f8; cursor: pointer; padding: 2px 4px; }
    .empty { color: #9aa0a6; padding: 8px; }
    .leak { background: #d93025; color: #fff; font-weight: 700; padding: 4px 8px; }
  `;

  function installStyles(doc, target, css) {
    try {
      const view = doc.defaultView;
      const sheet = new view.CSSStyleSheet();
      sheet.replaceSync(css);
      target.adoptedStyleSheets = [sheet];
    } catch (e) {
      const style = doc.createElement('style');
      style.textContent = css;
      (target.head || target).append(style);
      log('style-fallback', { msg: String((e && e.message) || e) });
    }
  }

  function installPipStyles(w) {
    installStyles(w.document, w.document, PIP_CSS);
  }

  function renderAll() {
    renderPip();
    renderMeetPipPanel();
  }

  function renderPip() {
    const w = livePip();
    if (!w) return;
    const doc = w.document;
    if (!doc.body) doc.documentElement.append(doc.createElement('body'));
    const body = doc.body;
    body.replaceChildren();
    if (S.privacyMode === 'blank') {
      body.className = 'blank';
      return;
    }
    body.className = '';
    const header = el(doc, 'div', 'hdr');
    header.append(
      el(doc, 'span', S.assistantOn ? 'dot on' : 'dot'),
      el(doc, 'span', 'ttl', S.assistantOn ? 'Assistant is on' : 'Assistant is off'),
      el(doc, 'span', 'tag', 'BC SPIKE')
    );
    const small = el(doc, 'button', 'hbtn', '–');
    small.title = 'Small window (resize test)';
    small.addEventListener('click', () => resizePip(w, 'small'));
    const normal = el(doc, 'button', 'hbtn', '+');
    normal.title = 'Normal window (resize test)';
    normal.addEventListener('click', () => resizePip(w, 'normal'));
    header.append(small, normal);
    body.append(header);
    if (S.privacyMode === 'leak-test') {
      body.append(el(doc, 'div', 'leak', 'LEAK TEST: this window stays visible during a window share'));
    }
    body.append(renderCardList(doc));
  }

  function renderCardList(doc) {
    const list = el(doc, 'div', 'list');
    if (!S.cards.length) {
      list.append(el(doc, 'div', 'empty', S.assistantOn ? 'No hints yet.' : 'Assistant is off.'));
      return list;
    }
    const expanded = S.cards.filter((c) => c.expanded);
    const rows = S.cards.filter((c) => !c.expanded);
    for (const c of expanded) list.append(cardEl(doc, c, true));
    const visibleRows = S.showAllRows ? rows : rows.slice(0, MAX_ROWS);
    for (const c of visibleRows) list.append(rowEl(doc, c));
    if (rows.length > visibleRows.length) {
      const more = el(doc, 'button', 'more', `More ${rows.length - visibleRows.length}`);
      more.addEventListener('click', () => {
        S.showAllRows = true;
        renderAll();
      });
      list.append(more);
    }
    return list;
  }

  function cardEl(doc, c, withClose) {
    const box = el(doc, 'div', 'card');
    box.append(
      el(doc, 'div', 'meta', `${c.card.competitor} · ${c.card.type}`),
      el(doc, 'div', 'title', c.card.title),
      el(doc, 'div', 'body', c.card.body)
    );
    if (withClose) {
      const x = el(doc, 'button', 'x', '×');
      x.title = 'Close (collapse to one line)';
      x.addEventListener('click', () => {
        c.expanded = false;
        log('card-collapsed', { id: c.card.id });
        renderAll();
      });
      box.append(x);
    }
    return box;
  }

  function rowEl(doc, c) {
    const row = el(doc, 'div', 'row', `${c.card.competitor} · ${c.card.type} — ${c.card.title}`);
    row.addEventListener('click', () => {
      expandCard(c);
      log('card-expanded', { id: c.card.id, how: 'click' });
      renderAll();
    });
    return row;
  }

  function expandCard(c) {
    c.expanded = true;
    c.expandedAt = Date.now();
    const others = S.cards.filter((x) => x.expanded && x !== c).sort((a, b) => b.expandedAt - a.expandedAt);
    others.slice(MAX_EXPANDED - 1).forEach((x) => {
      x.expanded = false;
    });
  }

  function showCard(card, sentAt, source) {
    if (!S.assistantOn) {
      log('card-ignored', { id: card.id, reason: 'assistant-off' });
      showToast('The assistant is off — enable it first.');
      return;
    }
    const now = Date.now();
    let c = S.cards.find((x) => x.card.id === card.id);
    const duplicate = !!c;
    if (c) S.cards.splice(S.cards.indexOf(c), 1);
    else c = { key: ++S.cardSeq, card };
    c.addedAt = now;
    S.cards.unshift(c);
    expandCard(c);
    log('card-shown', {
      id: card.id,
      duplicate,
      source,
      latencyMs: sentAt ? now - sentAt : null,
      privacyMode: S.privacyMode,
      pipOpen: !!livePip(),
      meetPipOpen: !!S.meetPip,
      meetVisibility: document.visibilityState,
    });
    renderAll();
    if (!livePip() && S.privacyMode === 'normal') {
      showToast('New hint, but the hint window is closed.', 'Open hint window', () => openPip('card-toast'));
    }
  }

  // Variant D: a hint panel injected into Meet's own floating window.
  function renderMeetPipPanel() {
    const w = S.meetPip;
    const allowed =
      w && !w.closed && S.settings.hintsInMeetPip && S.assistantOn && (S.privacyMode === 'normal' || S.privacyMode === 'leak-test');
    if (!allowed) {
      removeMeetPipPanel();
      return;
    }
    try {
      const doc = w.document;
      let host = doc.getElementById('bc-spike-panel');
      if (!host) {
        host = doc.createElement('div');
        host.id = 'bc-spike-panel';
        host.style.cssText = 'position:fixed;left:0;right:0;bottom:0;z-index:2147483647;max-height:60%;overflow:auto;';
        (doc.body || doc.documentElement).append(host);
        const shadow = host.attachShadow({ mode: 'open' });
        installStyles(doc, shadow, PIP_CSS);
      }
      const shadow = host.shadowRoot;
      shadow.replaceChildren();
      const latest = S.cards.find((c) => c.expanded) || S.cards[0];
      if (latest) shadow.append(cardEl(doc, latest, false));
      else shadow.append(el(doc, 'div', 'empty', 'BC spike: no hints yet'));
      log('meet-pip-panel', { card: latest ? latest.card.id : null });
    } catch (e) {
      log('meet-pip-panel-error', { msg: String((e && e.message) || e) });
    }
  }

  function removeMeetPipPanel() {
    const w = S.meetPip;
    if (!w || w.closed) return;
    try {
      const host = w.document.getElementById('bc-spike-panel');
      if (host) {
        host.remove();
        log('meet-pip-panel-removed', {});
      }
    } catch (_) {
      /* ignore */
    }
  }

  // ---------------------------------------------------------------------------
  // In-page test controls on the Meet page (top-left corner)
  // ---------------------------------------------------------------------------
  const CHIP_CSS = `
    :host { all: initial; }
    .box { font: 12px/1.35 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif; color: #e8eaed;
      background: rgba(32,33,36,.95); border: 1px solid #5f6368; border-radius: 8px; padding: 6px 8px; max-width: 390px;
      box-shadow: 0 2px 8px rgba(0,0,0,.45); }
    .head { display: flex; gap: 6px; align-items: center; cursor: pointer; user-select: none; }
    .badge { background: #f28b82; color: #202124; font-weight: 700; border-radius: 4px; padding: 1px 5px; flex: none; }
    .status { color: #bdc1c6; }
    .btns { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 6px; }
    button { font: inherit; color: #202124; background: #e8eaed; border: 0; border-radius: 4px; padding: 3px 7px; cursor: pointer; }
    button.primary { background: #8ab4f8; }
    .prompt, .toast { margin-top: 6px; padding: 7px; border-radius: 6px; background: #303134; }
    .prompt b { display: block; margin-bottom: 5px; font-size: 13px; }
    .row { display: flex; gap: 6px; margin-top: 5px; }
    .warn { color: #fdd663; margin-top: 4px; }
    .collapsed .btns, .collapsed .toast, .collapsed .warn { display: none; }
    [hidden] { display: none !important; }
  `;

  let ui = null;

  function button(label, onClick, primary) {
    const b = el(document, 'button', primary ? 'primary' : '', label);
    b.addEventListener('click', onClick);
    return b;
  }

  function mountUi() {
    if (ui || !document.documentElement) return;
    const host = document.createElement('div');
    host.id = 'bc-spike-0001-host';
    host.style.cssText = 'position:fixed;top:8px;left:8px;z-index:2147483647;';
    const root = host.attachShadow({ mode: 'open' });
    installStyles(document, root, CHIP_CSS);

    const box = el(document, 'div', 'box');
    const head = el(document, 'div', 'head');
    const badge = el(document, 'span', 'badge', 'BC spike');
    const status = el(document, 'span', 'status', '');
    head.append(badge, status);
    head.addEventListener('click', () => box.classList.toggle('collapsed'));

    const warn = el(document, 'div', 'warn');
    warn.hidden = true;

    const btns = el(document, 'div', 'btns');
    btns.append(
      button('Prompt', () => showPrompt('chip')),
      button(
        'Open hint window',
        () => {
          openPip('chip'); // first: uses this click's activation
          if (!S.assistantOn) setAssistant(true, 'chip');
        },
        true
      ),
      button('Close hint window', () => closePip('chip')),
      button('Disable', () => setAssistant(false, 'chip'))
    );

    const prompt = el(document, 'div', 'prompt');
    prompt.hidden = true;
    const promptRow = el(document, 'div', 'row');
    promptRow.append(
      button(
        'Enable',
        () => {
          hidePrompt();
          enableFromPage('page-prompt');
        },
        true
      ),
      button('Not now', () => {
        hidePrompt();
        log('prompt-dismissed', {});
      })
    );
    prompt.append(el(document, 'b', '', 'Enable assistant?'), promptRow);

    const toast = el(document, 'div', 'toast');
    toast.hidden = true;
    const toastText = el(document, 'div', '');
    const toastRow = el(document, 'div', 'row');
    toast.append(toastText, toastRow);

    box.append(head, warn, btns, prompt, toast);
    root.append(box);
    document.documentElement.append(host);
    ui = { host, box, status, warn, prompt, toast, toastText, toastRow };
    renderChip();
    log('ui-mounted', {});
  }

  function setChipHidden(hidden) {
    if (ui) ui.host.style.display = hidden ? 'none' : '';
  }

  function shareLabel() {
    const { pending, tracks } = shareAgg();
    const live = tracks.filter((t) => t.state === 'live').map((t) => t.surface);
    if (live.length) return live.join('+');
    return pending ? 'choosing' : 'none';
  }

  function renderChip() {
    if (!ui) return;
    ui.status.textContent =
      `${S.assistantOn ? 'ON' : 'OFF'} · window: ${livePip() ? 'open' : 'closed'}` +
      ` · share: ${shareLabel()} · tracking: ${trackingReliable() ? 'ok' : 'NOT OK'}`;
    if (!trackingReliable()) {
      ui.warn.hidden = false;
      ui.warn.textContent = S.mainTop
        ? 'Screen-share tracking is lost on this page: hints will stay hidden. Reload the Meet tab.'
        : 'Screen-share tracking has not started. Reload the Meet tab (the plugin was installed after it opened).';
    } else {
      ui.warn.hidden = true;
    }
  }

  function showPrompt(source) {
    if (!ui) return;
    ui.prompt.hidden = false;
    ui.box.classList.remove('collapsed');
    log('prompt-shown', { source });
    clearTimeout(S.promptTimer);
    S.promptTimer = setTimeout(() => {
      if (ui && !ui.prompt.hidden) {
        ui.prompt.hidden = true;
        log('prompt-timeout', {});
      }
    }, PROMPT_TIMEOUT_MS);
  }

  function hidePrompt() {
    clearTimeout(S.promptTimer);
    if (ui) ui.prompt.hidden = true;
  }

  function showToast(text, actionLabel, action) {
    if (!ui) return;
    ui.toastText.textContent = text;
    ui.toastRow.replaceChildren();
    if (actionLabel && action) {
      ui.toastRow.append(
        button(
          actionLabel,
          () => {
            hideToast();
            action();
          },
          true
        )
      );
    }
    ui.toastRow.append(button('OK', hideToast));
    ui.toast.hidden = false;
    ui.box.classList.remove('collapsed');
  }

  function hideToast() {
    if (ui) ui.toast.hidden = true;
  }

  // ---------------------------------------------------------------------------
  // Assistant on/off (experiment Q5: which single action can do everything)
  // ---------------------------------------------------------------------------
  function enableFromPage(source) {
    openPip(source); // must stay first: uses the click's user activation
    setAssistant(true, source);
    try {
      chrome.runtime
        .sendMessage({ kind: 'try-tabcapture', source })
        .then((r) => log('tabcapture-from-page', r || {}))
        .catch((e) => log('tabcapture-from-page', { ok: false, error: String((e && e.message) || e) }));
    } catch (_) {
      /* ignore */
    }
  }

  function setAssistant(on, source) {
    if (S.assistantOn === on) {
      renderChip();
      return;
    }
    S.assistantOn = on;
    S.enabledBy = on ? source : null;
    log('assistant', { on, source, trackingReliable: trackingReliable() });
    if (on && !trackingReliable()) {
      showToast('Screen-share tracking does not work on this page, so hints stay hidden. Reload the Meet tab.');
    }
    if (!on) {
      closePip('assistant-off');
      S.cards = [];
      S.showAllRows = false;
      removeMeetPipPanel();
      try {
        chrome.runtime.sendMessage({ kind: 'stop-audio', source }).catch(() => {});
      } catch (_) {
        /* ignore */
      }
    }
    applyPrivacy('assistant');
    renderAll();
    renderChip();
  }

  // ---------------------------------------------------------------------------
  // Call state: in a call vs pre-join screen; auto-off after leaving
  // ---------------------------------------------------------------------------
  const LEAVE_SELECTOR = [
    '[aria-label*="Leave call" i]',
    '[aria-label*="Покинуть" i]',
    '[aria-label*="Выйти из звонка" i]',
    '[data-tooltip*="Leave call" i]',
  ].join(',');

  function pollLeaveButton() {
    let visible = false;
    try {
      visible = !!document.querySelector(LEAVE_SELECTOR);
    } catch (_) {
      /* ignore */
    }
    if (visible !== S.leaveBtn) {
      S.leaveBtn = visible;
      log('leave-button', { visible });
      updateInCall();
    }
  }

  function updateInCall() {
    const signal = S.pc.connected > 0 || S.leaveBtn;
    if (signal) {
      S.leftCandidateAt = 0;
      if (!S.inCall) {
        S.inCall = true;
        log('in-call', { pc: S.pc, leaveBtn: S.leaveBtn });
        if (!S.assistantOn && !S.promptShownThisCall) {
          S.promptShownThisCall = true;
          showPrompt('joined-call');
        }
      }
    } else if (S.inCall && !S.leftCandidateAt) {
      S.leftCandidateAt = Date.now();
    }
    renderChip();
  }

  setInterval(() => {
    pollLeaveButton();
    if (S.inCall && S.leftCandidateAt && Date.now() - S.leftCandidateAt > LEAVE_CONFIRM_MS) {
      S.inCall = false;
      S.leftCandidateAt = 0;
      S.promptShownThisCall = false;
      log('left-call', { pc: S.pc, leaveBtn: S.leaveBtn });
      if (S.assistantOn) setAssistant(false, 'left-call');
    }
  }, 1000);

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') S.lastVisibleAt = Date.now();
    log('meet-visibility', { state: document.visibilityState, pipOpen: !!livePip(), meetPipOpen: !!S.meetPip });
  });

  // ---------------------------------------------------------------------------
  // Messages from the service worker / popup
  // ---------------------------------------------------------------------------
  function statusForPopup() {
    return {
      assistantOn: S.assistantOn,
      enabledBy: S.enabledBy,
      pipOpen: !!livePip(),
      pipSource: S.pipSource,
      privacyMode: S.privacyMode,
      share: shareAgg(),
      shareLabel: shareLabel(),
      trackingReliable: trackingReliable(),
      inCall: S.inCall,
      cards: S.cards.length,
      meetPipOpen: !!S.meetPip,
      visibility: document.visibilityState,
    };
  }

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || !msg.kind || msg.target === 'offscreen') return undefined;
    switch (msg.kind) {
      case 'enable':
        // From the toolbar, the keyboard shortcut or the context menu. Opening the window
        // works only if this page still has a fresh user activation (e.g. the right-click).
        log('enable-request', { source: msg.source, activation: activationNow() });
        openPip(msg.source);
        setAssistant(true, msg.source);
        sendResponse({ ok: true, activation: activationNow() });
        return undefined;
      case 'disable':
        setAssistant(false, msg.source || 'sw');
        sendResponse({ ok: true });
        return undefined;
      case 'show-card':
        showCard(msg.card, msg.sentAt, msg.source);
        sendResponse({ ok: true });
        return undefined;
      case 'show-prompt':
        showPrompt(msg.source || 'popup');
        sendResponse({ ok: true });
        return undefined;
      case 'get-status':
        sendResponse(statusForPopup());
        return undefined;
      default:
        return undefined;
    }
  });

  // ---------------------------------------------------------------------------
  // Settings and start-up
  // ---------------------------------------------------------------------------
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes.settings) return;
    S.settings = Object.assign({}, DEFAULT_SETTINGS, changes.settings.newValue || {});
    sendSettingsToMain();
    log('settings-changed', S.settings);
    applyPrivacy('settings');
    renderMeetPipPanel();
    renderChip();
  });

  chrome.storage.local
    .get('settings')
    .then(({ settings }) => {
      S.settings = Object.assign({}, DEFAULT_SETTINGS, settings || {});
      sendSettingsToMain();
      toMain('ping');
      log('content-ready', {
        meetingPage: /^\/[a-z]{3,4}-[a-z]{3,4}-[a-z]{3,4}/.test(location.pathname),
        version: chrome.runtime.getManifest().version,
        settings: S.settings,
        dpp: !!dppIso,
      });
    })
    .catch(() => {});

  toMain('ping');

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mountUi, { once: true });
  } else {
    mountUi();
  }
})();
