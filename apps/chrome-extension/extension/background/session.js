// Assistant session state and toolbar icon. Rules: "Сеанс" in docs/design/01-hint-display.md.
// Stored as {...SessionState, tabId, pageId} in chrome.storage.session: the service worker sleeps,
// so the in-memory copy is only a cache of the stored value.
(() => {
  'use strict';
  const BC = (globalThis.BC = globalThis.BC || {});

  const KEY = 'session';
  const OFF = Object.freeze({ state: 'off' });
  const ICON_SIZES = [16, 32, 48, 128];

  let current = OFF;
  let initP = null;
  let queue = Promise.resolve();

  // Runs changes one at a time: two messages must not read the same old state and overwrite each other.
  function serial(fn) {
    const run = queue.then(fn);
    queue = run.catch(() => {});
    return run;
  }

  function publicState(s = current) {
    const out = { state: s.state };
    if (s.callId !== undefined) out.callId = s.callId;
    if (s.startedAt !== undefined) out.startedAt = s.startedAt;
    if (s.stopReason !== undefined) out.stopReason = s.stopReason;
    return out;
  }

  function log(type, data) {
    BC.diagLog?.append?.([{ t: Date.now(), type, data }], 'sw');
  }

  async function updateIcon() {
    const on = current.state === 'on';
    const path = {};
    for (const size of ICON_SIZES) path[size] = `/icons/bc-${on ? 'on' : 'off'}-${size}.png`;
    try {
      await Promise.all([
        chrome.action.setIcon({ path }),
        chrome.action.setTitle({ title: `BC assistant: ${on ? 'on' : 'off'}` }),
      ]);
    } catch (e) {
      console.error('BC session: icon update failed', e);
    }
  }

  // Best effort: the page may be gone or not listening yet.
  function notifyTab(tabId, state) {
    try {
      chrome.tabs
        .sendMessage(tabId, BC.msg(BC.TO.PAGE, BC.MSG.SESSION_STATE, state), { frameId: 0 })
        .catch(() => {});
    } catch {
      // tab is gone
    }
  }

  async function save(next) {
    await chrome.storage.session.set({ [KEY]: next });
    current = next;
    await updateIcon();
  }

  async function load() {
    const stored = (await chrome.storage.session.get(KEY))[KEY];
    current = stored && BC.contracts.check.SessionState(publicState(stored)).length === 0 ? stored : OFF;
    await updateIcon();
  }

  // Reads the stored session and sets the icon. Safe to call many times; every other call waits for it.
  function init() {
    if (!initP) {
      initP = load().catch((e) => {
        initP = null;
        throw e;
      });
    }
    return initP;
  }

  async function stopNow(reason, { notify }) {
    if (current.state !== 'on') return;
    const { tabId, callId } = current;
    await save({ state: 'off', stopReason: reason });
    log('session/off', { callId, reason });
    if (notify) notifyTab(tabId, publicState());
  }

  // Turn on in the Meet tab `tabId`. A session in another tab or page is stopped first ('user').
  function start({ tabId, pageId }) {
    return serial(async () => {
      await init();
      if (current.state === 'on' && current.tabId === tabId && current.pageId === pageId) return publicState();
      await stopNow('user', { notify: true });
      const next = { state: 'on', callId: crypto.randomUUID(), startedAt: Date.now(), tabId, pageId };
      await save(next);
      log('session/on', { callId: next.callId });
      notifyTab(tabId, publicState());
      return publicState();
    });
  }

  function stop(reason) {
    return serial(async () => {
      await init();
      if (reason === undefined || BC.contracts.check.SessionState({ state: 'off', stopReason: reason }).length) {
        throw new Error(`unknown stop reason ${JSON.stringify(reason)}`);
      }
      await stopNow(reason, { notify: true });
      return publicState();
    });
  }

  // Full stored state, with tabId and pageId. Not for sending outside the service worker.
  async function get() {
    await init();
    await queue;
    return { ...current };
  }

  // A Meet page starts and says hello. A new page in the session tab means reload or navigation: the call ended.
  // Answers the SessionState of this page.
  function onPageHello({ tabId, pageId }) {
    return serial(async () => {
      await init();
      if (current.state !== 'on' || current.tabId !== tabId) return { ...OFF };
      if (current.pageId === pageId) return publicState();
      await stopNow('call_ended', { notify: false });
      return { ...OFF };
    });
  }

  function onTabRemoved(tabId) {
    return serial(async () => {
      await init();
      if (current.state === 'on' && current.tabId === tabId) await stopNow('call_ended', { notify: false });
    });
  }

  BC.session = {
    init,
    start,
    stop,
    get,
    onPageHello,
    onTabRemoved,
    publicState: () => publicState(),
  };
})();
