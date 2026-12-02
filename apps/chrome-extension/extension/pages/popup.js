// Toolbar menu: the assistant's state for the active tab, Turn on / Turn off, Show hint window,
// going to the Meet tab, links, test hints. Rules: docs/design/01-hint-display.md, "Меню значка",
// "Включение", "Тексты интерфейса". Turn on and Show hint window carry the menu click to the Meet tab:
// the command is sent first thing in the click handler, before any await or check.
(() => {
  'use strict';
  const BC = (globalThis.BC = globalThis.BC || {});

  const MEET_ORIGIN = 'https://meet.google.com';
  const RETRY_MS = 500; // page/status says tracking is "starting": ask again...
  const RETRY_FOR_MS = 3000; // ...but not longer than this
  const LATER_MS = 5000;
  const TWO_NOW = ['optimove.price', 'smartico.integrations'];
  const TWO_LATER = ['mindbox.feature', 'optimove.integrations'];

  const TEXT = {
    notCall: 'Open your Google Meet call and click the BC icon there.',
    reload: 'Reload the Meet tab to use the assistant.',
    broken:
      "Hints are off on this page: the assistant can't watch screen sharing. Reload the Meet tab, then turn the assistant on.",
    off: 'Assistant is off.',
    on: 'Assistant is on.',
    otherTab: 'The assistant is on in another Meet tab.',
  };

  const $ = (id) => document.getElementById(id);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let view = { state: null, tab: null, on: false }; // what the menu shows now
  let refreshes = 0; // only the latest refresh() draws

  function urlOf(s) {
    try {
      return new URL(s);
    } catch {
      return null;
    }
  }
  const isMeet = (url) => urlOf(url)?.origin === MEET_ORIGIN;
  const isCall = (url) => isMeet(url) && BC.config.MEETING_PATH.test(urlOf(url).pathname);

  const toSW = (type, payload = {}) => chrome.runtime.sendMessage(BC.msg(BC.TO.SW, type, payload));

  // The tab's answer to page/status; null if the tab has no content script (opened before the plugin
  // was installed or updated). While tracking is starting, asks again.
  async function pageStatus(tabId) {
    const t0 = Date.now();
    for (;;) {
      let st = null;
      try {
        st = (await chrome.tabs.sendMessage(tabId, BC.msg(BC.TO.PAGE, BC.MSG.PAGE_STATUS), { frameId: 0 })) ?? null;
      } catch {
        st = null;
      }
      if (!st || st.tracking !== 'starting' || Date.now() - t0 >= RETRY_FOR_MS) return st;
      await sleep(RETRY_MS);
    }
  }

  // Where Go to Meet tab leads: the session tab if a call is open there, otherwise the first Meet
  // call tab. Not the active tab.
  async function callTab(sessionTabId, activeTabId) {
    if (sessionTabId != null && sessionTabId !== activeTabId) {
      try {
        const tab = await chrome.tabs.get(sessionTabId);
        if (isCall(tab.url)) return tab;
      } catch {
        // the tab is gone: fall back to any call tab
      }
    }
    const tabs = await chrome.tabs.query({ url: `${MEET_ORIGIN}/*` });
    return tabs.find((t) => t.id !== activeTabId && isCall(t.url)) || null;
  }

  // --- the states of "Меню значка" ---

  const btn = (label, onClick, primary = false) => ({ label, onClick, primary });

  function brokenView(tab, on) {
    const buttons = [btn('Reload Meet tab', () => reloadTab(tab.id), true)];
    if (on) buttons.push(btn('Turn off', turnOff));
    return { state: 'broken', text: TEXT.broken, buttons, tab, on };
  }

  async function load(tab) {
    if (!tab) tab = (await chrome.tabs.query({ active: true, currentWindow: true }))[0] || null;
    const st = tab && isMeet(tab.url) ? await pageStatus(tab.id) : null;
    const sw = await toSW(BC.MSG.SESSION_GET).catch(() => null);
    const on = sw?.session?.state === 'on';
    const sessionTabId = on ? sw.tabId : null;

    // Not a call: by the tab's own answer, or by the address if the tab did not answer.
    if (!tab || !isMeet(tab.url) || (st ? !st.meeting : !isCall(tab.url))) {
      const target = await callTab(sessionTabId, tab?.id);
      const buttons = target ? [btn('Go to Meet tab', () => goToTab(target), true)] : [];
      return { state: 'not-call', text: TEXT.notCall, buttons, tab, on };
    }
    if (!st) return { state: 'reload', text: TEXT.reload, buttons: [btn('Reload Meet tab', () => reloadTab(tab.id), true)], tab, on };
    // "starting" for longer than RETRY_FOR_MS: the tab will call it broken itself, don't offer Turn on.
    if (st.tracking !== 'ok') return brokenView(tab, on);
    if (on && sessionTabId !== tab.id) return { state: 'other-tab', text: TEXT.otherTab, buttons: [btn('Turn off', turnOff)], tab, on };
    if (on) {
      const canShow = !st.windowOpen && BC.contracts.hintsVisible(st.share?.state);
      const buttons = [btn('Turn off', turnOff)];
      if (canShow) buttons.unshift(btn('Show hint window', () => showWindow(tab.id), true));
      return { state: canShow ? 'on-closed' : 'on', text: TEXT.on, buttons, tab, on };
    }
    return { state: 'off', text: TEXT.off, buttons: [btn('Turn on', () => turnOn(tab.id), true)], tab, on };
  }

  function draw(next) {
    view = next;
    document.body.dataset.state = view.state;
    const status = $('status');
    status.textContent = view.text;
    status.classList.toggle('warn', view.state === 'reload' || view.state === 'broken');
    $('actions').replaceChildren(
      ...view.buttons.map((b) => {
        const el = document.createElement('button');
        el.type = 'button';
        el.textContent = b.label;
        if (b.primary) el.className = 'primary';
        el.addEventListener('click', b.onClick);
        return el;
      })
    );
    setTestEnabled(view.on);
  }

  // tab: {id, url} of the tab to show the state for; without it, the active tab of this window.
  // Resolves with the state name.
  async function refresh(tab) {
    const mine = ++refreshes;
    const next = await load(tab);
    if (mine === refreshes) draw(next);
    return next.state;
  }

  // --- actions ---

  // `sent` is the promise of a command that carried the click. Resolves with the tab's answer (null if none).
  async function afterClickCommand(sent, tabId) {
    let res = null;
    try {
      res = (await sent) ?? null;
    } catch {
      res = null;
    }
    if (res?.ok) {
      window.close();
    } else if (res?.reason === 'tracking') {
      refreshes++; // a refresh still in flight must not draw over this
      draw(brokenView(view.tab?.id === tabId ? view.tab : { id: tabId }, view.on));
    } else {
      await refresh(view.tab);
    }
    return res;
  }

  function turnOn(tabId) {
    const sent = chrome.tabs.sendMessage(tabId, BC.msg(BC.TO.PAGE, BC.MSG.SESSION_TURN_ON), { frameId: 0 });
    return afterClickCommand(sent, tabId);
  }

  function showWindow(tabId) {
    const sent = chrome.tabs.sendMessage(tabId, BC.msg(BC.TO.PAGE, BC.MSG.WINDOW_OPEN), { frameId: 0 });
    return afterClickCommand(sent, tabId);
  }

  async function turnOff() {
    await toSW(BC.MSG.SESSION_STOP, { reason: 'user' }).catch(() => null);
    return refresh(view.tab);
  }

  async function goToTab(tab) {
    try {
      await chrome.tabs.update(tab.id, { active: true });
      await chrome.windows.update(tab.windowId, { focused: true });
    } catch {
      await refresh(view.tab); // the tab was closed meanwhile
      return;
    }
    window.close();
  }

  async function reloadTab(tabId) {
    await chrome.tabs.reload(tabId).catch(() => {});
    window.close();
  }

  // --- test hints: only in test mode ---

  function sendCards(cardIds, delayMs) {
    toSW(BC.MSG.TEST_SHOW_CARDS, { cardIds, delayMs }).catch(() => {});
  }

  function setTestEnabled(on) {
    $('test-off').hidden = on;
    for (const el of $('test').querySelectorAll('button')) el.disabled = !on;
  }

  function testButton(label, onClick) {
    const el = document.createElement('button');
    el.type = 'button';
    el.textContent = label;
    el.addEventListener('click', onClick);
    return el;
  }

  async function loadTestHints() {
    const { testMode } = await chrome.storage.local.get('testMode');
    if (testMode !== true) return;
    const set = await toSW(BC.MSG.CARDSET_GET);
    if (!Array.isArray(set?.cards)) throw new Error(`no card set: ${set?.error || 'empty answer'}`);
    const names = new Map(set.competitors.map((c) => [c.id, c.name]));
    $('test-cards').replaceChildren(
      ...set.cards.flatMap((card) => {
        const label = document.createElement('span');
        label.textContent = `${names.get(card.competitorId) || card.competitorId} · ${BC.contracts.TOPIC_LABELS[card.topic]}`;
        return [
          label,
          testButton('Show', () => sendCards([card.id], 0)),
          testButton('In 5 s', () => sendCards([card.id], LATER_MS)),
        ];
      })
    );
    $('test').hidden = false;
    setTestEnabled(view.on);
  }

  BC.popup = { refresh, turnOn, showWindow, turnOff };

  $('two-now').addEventListener('click', () => sendCards(TWO_NOW, 0));
  $('two-later').addEventListener('click', () => sendCards(TWO_LATER, LATER_MS));
  $('guide').addEventListener('click', () => {
    chrome.tabs.create({ url: chrome.runtime.getURL('pages/welcome.html') }).then(() => window.close());
  });
  $('settings').addEventListener('click', () => {
    chrome.runtime.openOptionsPage().then(() => window.close());
  });
  $('version').textContent = `v${chrome.runtime.getManifest().version}`;
  setTestEnabled(false);

  refresh().catch((e) => console.error('BC popup: refresh failed', e));
  loadTestHints().catch((e) => console.error('BC popup: test hints failed', e));
})();
