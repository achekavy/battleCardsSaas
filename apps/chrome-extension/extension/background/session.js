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
  const listeners = [];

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
    if (s.state === 'on' && s.presentation === true) out.presentation = true;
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

  // Calls every listener without waiting for it, in the order of the changes: a listener that needs
  // its work done one at a time queues it itself. A listener error must not break the session queue.
  // Each listener gets its own copies, so one listener cannot change what the next one sees.
  function emitChange(prev) {
    for (const fn of listeners) {
      try {
        Promise.resolve(fn(publicState(current), { ...current }, { ...prev })).catch((e) =>
          console.error('BC session: onChange listener failed', e),
        );
      } catch (e) {
        console.error('BC session: onChange listener failed', e);
      }
    }
  }

  // Only real changes are saved (callers return early when nothing changes), so every save is announced.
  async function save(next) {
    await chrome.storage.session.set({ [KEY]: next });
    const prev = current;
    current = next;
    await updateIcon();
    emitChange(prev);
  }

  // A stored session in a wrong format counts as off. An 'on' session needs its call and tab.
  function isValidStored(s) {
    if (!s || BC.contracts.check.SessionState(publicState(s)).length) return false;
    if (s.state !== 'on') return s.presentation === undefined;
    return (
      typeof s.callId === 'string' &&
      typeof s.startedAt === 'number' &&
      Number.isInteger(s.tabId) &&
      typeof s.pageId === 'string' &&
      s.pageId.length > 0 &&
      (s.presentation === undefined || s.presentation === true)
    );
  }

  async function load() {
    const stored = (await chrome.storage.session.get(KEY))[KEY];
    current = isValidStored(stored) ? stored : OFF;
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

  // With `tabId`, stops only the session of that tab: a Meet tab must not end a session in another tab.
  // The check runs inside the queue, so a turn-on elsewhere cannot slip in between the check and the stop.
  function stop(reason, { tabId } = {}) {
    return serial(async () => {
      await init();
      if (reason === undefined || BC.contracts.check.SessionState({ state: 'off', stopReason: reason }).length) {
        throw new Error(`unknown stop reason ${JSON.stringify(reason)}`);
      }
      if (tabId !== undefined && current.state === 'on' && current.tabId !== tabId) return { ...OFF };
      await stopNow(reason, { notify: true });
      return publicState();
    });
  }

  // Toggle presentation mode. Only changes if the session is on and callId matches.
  // Not through save(): no onChange (recognition keeps the call context) and no icon change.
  function setPresentation({ on, callId }) {
    if (typeof on !== 'boolean') return Promise.reject(new Error('on must be a boolean'));
    return serial(async () => {
      await init();
      if (current.state !== 'on' || current.callId !== callId) return publicState();
      if (on === (current.presentation === true)) return publicState(); // no change
      // The field is stored only as true, never as false.
      const { presentation, ...rest } = current;
      const next = on ? { ...rest, presentation: true } : rest;
      await chrome.storage.session.set({ [KEY]: next });
      current = next;
      notifyTab(current.tabId, publicState());
      log('session/presentation', { callId, on });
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

  // The session tab is gone, or it left Meet for another site: no Meet page says hello there.
  function endInTab(tabId) {
    return serial(async () => {
      await init();
      if (current.state === 'on' && current.tabId === tabId) await stopNow('call_ended', { notify: false });
    });
  }

  BC.session = {
    init,
    start,
    stop,
    setPresentation,
    get,
    onPageHello,
    onTabRemoved: endInTab,
    onTabLeftMeet: endInTab,
    publicState: () => publicState(),
    // fn(publicState, full, prev) runs after every saved state change (turn on, turn off with any reason).
    // full and prev are the stored states after and before the change, with tabId and pageId:
    // on turn off, prev says which tab and call ended.
    onChange(fn) {
      if (typeof fn !== 'function') throw new Error('onChange needs a function');
      listeners.push(fn);
    },
  };
})();
