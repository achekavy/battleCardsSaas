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
    noKey: 'Add your AssemblyAI key in Settings to use the assistant.',
    // The same lines as the notice on the Meet page (controller.js, PRD 2 "Тексты интерфейса").
    stoppedLimit: (ms) =>
      `The assistant turned off: ${BC.contracts.limitPassed(ms)}. Turn it on again if the call is still going.`,
    stoppedKey:
      'The assistant turned off: the AssemblyAI key is wrong. Enter a new key in BC Settings, then turn it on again.',
    stoppedFunds:
      'The assistant turned off: the AssemblyAI account is out of funds. Ask whoever gave you the key to top it up.',
    stoppedOther: 'The assistant turned off: speech recognition stopped working. Turn it on again.',
  };

  const $ = (id) => document.getElementById(id);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let view = { state: null, tab: null, on: false }; // what the menu shows now
  let refreshes = 0; // only the latest refresh() draws
  let presentationBusy = false; // the switch waits for the service worker's answer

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

  function brokenView(tab, on, presentation = null) {
    const buttons = [btn('Reload Meet tab', () => reloadTab(tab.id), true)];
    if (on) buttons.push(btn('Turn off', turnOff));
    return { state: 'broken', text: TEXT.broken, buttons, tab, on, presentation };
  }

  // The presentation switch: only while the assistant is on in this tab (design 05, "Меню значка").
  // Null otherwise, and the block stays hidden.
  function presentationOf(sw, tabId) {
    if (sw?.session?.state !== 'on' || sw.tabId !== tabId) return null;
    return { callId: sw.session.callId, on: sw.session.presentation === true };
  }

  // Why the assistant turned off by itself last time: the same text as on the Meet page's notice.
  // Null for a stop by the manager or any other reason.
  async function lastStopText(session, transcriber) {
    if (session?.stopReason === 'time_limit') {
      const settings = await chrome.storage.local.get(['testMode', 'testSessionLimitMs']);
      return TEXT.stoppedLimit(BC.contracts.sessionLimitMs(settings));
    }
    if (session?.stopReason !== 'error') return null;
    const e = transcriber?.error;
    if (e === 'bad_key') return TEXT.stoppedKey;
    if (e === 'no_funds') return TEXT.stoppedFunds;
    return TEXT.stoppedOther;
  }

  async function load(tab) {
    if (!tab) tab = (await chrome.tabs.query({ active: true, currentWindow: true }))[0] || null;
    const st = tab && isMeet(tab.url) ? await pageStatus(tab.id) : null;
    const sw = await toSW(BC.MSG.SESSION_GET).catch(() => null);
    const on = sw?.session?.state === 'on';
    const sessionTabId = on ? sw.tabId : null;
    const presentation = presentationOf(sw, tab?.id);

    // Not a call: by the tab's own answer, or by the address if the tab did not answer.
    if (!tab || !isMeet(tab.url) || (st ? !st.meeting : !isCall(tab.url))) {
      const target = await callTab(sessionTabId, tab?.id);
      const buttons = target ? [btn('Go to Meet tab', () => goToTab(target), true)] : [];
      return { state: 'not-call', text: TEXT.notCall, buttons, tab, on };
    }
    if (!st) return { state: 'reload', text: TEXT.reload, buttons: [btn('Reload Meet tab', () => reloadTab(tab.id), true)], tab, on };
    // "starting" for longer than RETRY_FOR_MS: the tab will call it broken itself, don't offer Turn on.
    // In presentation mode the tab shows hints without tracking (PRD 5), so the menu does too: Reload
    // would end the call's session in the middle of a demo.
    if (st.tracking !== 'ok' && presentation?.on !== true) return brokenView(tab, on, presentation);
    if (on && sessionTabId !== tab.id) return { state: 'other-tab', text: TEXT.otherTab, buttons: [btn('Turn off', turnOff)], tab, on };
    if (on) {
      // In presentation mode the hint window may be shown whatever the share state is (PRD 5).
      const canShow = !st.windowOpen && (presentation?.on === true || BC.contracts.hintsVisible(st.share?.state));
      const buttons = [btn('Turn off', turnOff)];
      if (canShow) buttons.unshift(btn('Show hint window', () => showWindow(tab.id), true));
      return { state: canShow ? 'on-closed' : 'on', text: TEXT.on, buttons, tab, on, presentation };
    }
    if (sw?.hasKey === false) return { state: 'no-key', text: TEXT.noKey, buttons: [btn('Settings', openSettings, true)], tab, on };
    const reason = await lastStopText(sw?.session, sw?.transcriber);
    return { state: 'off', text: TEXT.off, reason, buttons: [btn('Turn on', () => turnOn(tab.id), true)], tab, on };
  }

  function draw(next) {
    view = next;
    document.body.dataset.state = view.state;
    const status = $('status');
    status.textContent = view.text;
    status.classList.toggle('warn', view.state === 'reload' || view.state === 'broken');
    $('reason').textContent = view.reason || '';
    $('reason').hidden = !view.reason;
    $('presentation').hidden = !view.presentation;
    $('presentation-on').checked = view.presentation?.on === true;
    $('presentation-on').disabled = presentationBusy;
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
  // `onOk` runs when the tab said ok, before the menu closes.
  async function afterClickCommand(sent, tabId, onOk = null) {
    let res = null;
    try {
      res = (await sent) ?? null;
    } catch {
      res = null;
    }
    if (res?.ok) {
      if (onOk) await onOk();
      window.close();
    } else if (res?.reason === 'tracking') {
      refreshes++; // a refresh still in flight must not draw over this
      const same = view.tab?.id === tabId;
      draw(brokenView(same ? view.tab : { id: tabId }, view.on, same ? view.presentation : null));
    } else {
      await refresh(view.tab);
    }
    return res;
  }

  // The tab's stream id for the recording (tabCapture). Needs the click too: called in the click handler.
  // Resolves with {streamId} or {error}: never rejects.
  function takeStreamId(tabId) {
    let got;
    try {
      got = chrome.tabCapture.getMediaStreamId({ targetTabId: tabId }).then((streamId) => ({ streamId }));
    } catch (e) {
      got = Promise.reject(e);
    }
    return got.catch((e) => ({ error: String(e?.message || e || 'tabCapture failed') }));
  }

  // The microphone is needed by the call; without it the assistant hears only the Meet side (PRD 2).
  async function micGranted() {
    try {
      return (await BC.micPermission.state()) === 'granted';
    } catch {
      return false;
    }
  }

  // Turn on: session/turn-on and the stream id go out first thing in the click, with no await before them.
  // Then the stream id goes to the service worker; if the tab said ok, the microphone is checked and the menu closes.
  function turnOn(tabId) {
    const sent = chrome.tabs.sendMessage(tabId, BC.msg(BC.TO.PAGE, BC.MSG.SESSION_TURN_ON), { frameId: 0 });
    const streamSent = takeStreamId(tabId).then((sid) =>
      toSW(BC.MSG.AUDIO_STREAM_ID, { tabId, ...sid }).catch(() => null)
    );
    return afterClickCommand(sent, tabId, async () => {
      await streamSent;
      if (await micGranted()) return;
      await chrome.tabs
        .create({ url: chrome.runtime.getURL(`pages/mic.html?tab=${tabId}`) })
        .catch((e) => console.error('BC popup: could not open the microphone page', e));
    });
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

  // Presentation mode: the switch goes to the service worker with the call's id; the menu stays open.
  // The checkbox waits for the answer, then the menu shows the stored state.
  async function setPresentation(on, callId) {
    presentationBusy = true;
    $('presentation-on').disabled = true;
    try {
      // the router answers a refused command with {ok: false, error} instead of rejecting
      const res = await toSW(BC.MSG.SESSION_PRESENTATION, { on, callId });
      if (res?.ok === false) console.error('BC popup: presentation switch refused', res.error);
    } catch (e) {
      console.error('BC popup: presentation switch failed', e);
    } finally {
      presentationBusy = false;
    }
    try {
      await refresh(view.tab);
    } finally {
      $('presentation-on').disabled = false; // even if refresh failed: the switch must not stay greyed out
    }
  }

  async function reloadTab(tabId) {
    await chrome.tabs.reload(tabId).catch(() => {});
    window.close();
  }

  function openSettings() {
    chrome.runtime.openOptionsPage().then(() => window.close());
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
    $('live').hidden = false;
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
  $('presentation-on').addEventListener('change', (e) => {
    if (!view.presentation) return;
    setPresentation(e.target.checked, view.presentation.callId).catch((err) =>
      console.error('BC popup: refresh after the presentation switch failed', err)
    );
  });
  $('settings').addEventListener('click', openSettings);
  // Saved calls open only by this click, in a new tab (PRD "Сохранённые расшифровки звонков", "Приватность").
  $('saved').addEventListener('click', () => {
    chrome.tabs.create({ url: chrome.runtime.getURL('pages/saved-calls.html') }).then(() => window.close());
  });
  $('live').addEventListener('click', () => {
    chrome.tabs.create({ url: chrome.runtime.getURL('pages/live.html') }).then(() => window.close());
  });
  $('version').textContent = `v${chrome.runtime.getManifest().version}`;
  setTestEnabled(false);

  refresh().catch((e) => console.error('BC popup: refresh failed', e));
  loadTestHints().catch((e) => console.error('BC popup: test hints failed', e));
})();
