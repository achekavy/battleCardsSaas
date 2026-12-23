// Wires the parts together in the Meet tab: start, messages from the menu and the service worker,
// session, cards, manager actions, reminder, leaving the call (task 9); privacy (task 10): what happens
// on each ShareState, the gate, the hidden hints counter, offers after a share, the plugin going away;
// the microphone of the call (PRD 2, task 8: mic/state to the service worker, details to the journal);
// transcription status and the "assistant turned off" notice (PRD 2, task 9).
// Rules: docs/design/01-hint-display.md, "Сеанс", "Список карточек", "Плашка на странице Meet",
// "Что делает плагин при каждом ShareState", "Гейт"; docs/design/02-transcription.md, "Микрофон Meet (перехват)",
// "Статус расшифровки во вкладке Meet"; docs/design/05-presentation-mode.md, "Что меняется во вкладке Meet"
// (presentation mode, PRD 5 task 2: hints allowed at any ShareState, the gate answers at once).
// Privacy code never waits for the service worker: after a plugin update it is gone, the window is not.
(() => {
  'use strict';
  const BC = (globalThis.BC = globalThis.BC || {});
  if (BC.controller) return; // already running in this world

  const TEXT = {
    reminder: 'Turn on the assistant: click the BC icon in the Chrome toolbar.',
    closed: 'The hint window was closed.',
    failed: 'The hint window needs one more click.',
    card: 'New hint. The hint window is closed.',
    showHints: 'Show hints',
    // The assistant turned off by itself (PRD 2, "Тексты интерфейса").
    stoppedLimit: (ms) =>
      `The assistant turned off: ${BC.contracts.limitPassed(ms)}. Turn it on again if the call is still going.`,
    stoppedKey:
      'The assistant turned off: the AssemblyAI key is wrong. Enter a new key in BC Settings, then turn it on again.',
    stoppedFunds:
      'The assistant turned off: the AssemblyAI account is out of funds. Ask whoever gave you the key to top it up.',
    stoppedOther: 'The assistant turned off: speech recognition stopped working. Turn it on again.',
    afterShare(n) {
      const hidden = n === 0 ? 'hints were hidden' : n === 1 ? '1 hint was hidden' : `${n} hints were hidden`;
      return `While you were sharing your screen, ${hidden}. Share a tab instead — then only you see hints.`;
    },
  };
  // Panel kinds of the offers to bring the window back.
  const OFFER = { closed: 'offer-closed', failed: 'offer-failed', card: 'offer-card', afterShare: 'offer-after-share' };
  const OFFER_KINDS = new Set(Object.values(OFFER));
  const STOPPED_KIND = 'stopped'; // the notice of an assistant turned off by time limit or error

  const pageId = crypto.randomUUID();
  let session = { state: 'off' };
  let sessionVersion = 0;
  let tipDismissed = false;
  let cards = null; // Map cardId -> Card for the window, from the CardSet
  let cardsP = null;
  let turnOnsPending = 0; // session/start sent, no answer yet
  let reminderSkipped = false; // the call was joined while a turn-on waited for its answer
  let transcriber = null; // the last TranscriberStatus of the service worker: { state, error?, since }
  let notHearing = false; // The transcript shows a connection warning (see notHearingNow).
  let speaking = false;
  // Hidden period: from leaving none/tab until coming back. { since, cardIds: Set, offer: boolean }:
  // offer — window/screen/unknown was seen or the window was closed for privacy, so a click is needed after.
  let hidden = null;
  let dead = false; // the plugin was updated or turned off: this copy of the script stops for good
  const timers = [];

  // --- chrome.* wrappers: after a plugin update every call throws, so each one is guarded ---

  function send(type, payload) {
    try {
      return chrome.runtime.sendMessage(BC.msg(BC.TO.SW, type, payload)).catch((e) => {
        checkAlive();
        throw e;
      });
    } catch (e) {
      checkAlive();
      return Promise.reject(e);
    }
  }

  function log(type, data) {
    try {
      send(BC.MSG.LOG_APPEND, { entries: [{ t: Date.now(), type, data }] }).catch(() => {});
    } catch (_) {
      /* the plugin was updated: nothing to log to */
    }
  }

  // --- parts ---

  const tracker = BC.shareTracker.create();
  const callDetector = BC.callDetector.create();
  const cardList = BC.cardList.create();
  const liveTranscript = BC.liveTranscript.create();
  const pagePanel = BC.pagePanel.create();
  const hintWindow = BC.hintWindow.create({
    transcriptSource: (callId) => !dead && isOn() && hintsAllowed() && session.callId === callId
      ? { pageId, snapshot: liveTranscript.snapshot, speaking }
      : null,
    onCollapse: (cardId) => userAction(cardList.collapseByUser(cardId, Date.now())),
    onExpand: (cardId) => userAction(cardList.expandByUser(cardId, Date.now())),
    onShowAll() {
      cardList.showAllRows();
      render();
    },
    onTipDismiss() {
      tipDismissed = true;
      try {
        chrome.storage.local.set({ tipDismissed: true }).catch(checkAlive);
      } catch (_) {
        checkAlive(); // plugin updated?
      }
      render();
    },
    onClosed({ byUs, reason }) {
      if (dead) return;
      log('window/closed', { byUs, reason });
      // Closed by someone else (Meet's own window, the manager): offer to bring it back.
      // While the panel is suppressed the offer waits and shows up after the share.
      if (!byUs && isOn()) offer(OFFER.closed, TEXT.closed);
    },
  });
  // Once the plugin is gone the link to the interception stops: no handler runs, no gate answer
  // (the interception then holds the picture for its full timeout).
  const whileAlive =
    (fn) =>
    (...args) => {
      if (!dead) fn(...args);
    };
  const bridge = BC.bridge.create({
    onReady: whileAlive(tracker.onReady),
    onSnapshot: whileAlive(tracker.onSnapshot),
    onHookLost: whileAlive(tracker.onHookLost),
    onGateRequest: whileAlive(onGateRequest),
    onCallPc: whileAlive(callDetector.onPc),
    onMicState: whileAlive(onMicState),
  });

  const isOn = () => session.state === 'on';
  // Presentation mode (PRD 5): the manager shows the entire screen on purpose, hints are for everyone.
  const presenting = () => isOn() && session.presentation === true;
  // Hints may be on screen only when tracking works and nothing but a tab is shared, or in presentation mode.
  const hintsAllowed = () =>
    presenting() || (tracker.isReliable() && BC.contracts.hintsVisible(tracker.current().state));

  // --- the card set ---

  function loadCards() {
    if (!cardsP) {
      cardsP = send(BC.MSG.CARDSET_GET, {}).then((set) => {
        if (!set || !Array.isArray(set.cards) || !Array.isArray(set.competitors)) throw new Error('no card set');
        const names = new Map(set.competitors.map((c) => [c.id, c.name]));
        const map = new Map();
        for (const c of set.cards) {
          const label = `${names.get(c.competitorId) || c.competitorId} · ${BC.contracts.TOPIC_LABELS[c.topic] || c.topic}`;
          map.set(c.id, { id: c.id, label, title: c.title, body: c.body });
        }
        cards = map;
        return map;
      });
      cardsP.catch(() => {
        cardsP = null; // try again on the next card
      });
    }
    return cardsP;
  }

  // --- drawing the window ---

  function render() {
    if (!isOn() || !hintsAllowed()) {
      hintWindow.render({ mode: 'blank' });
      return;
    }
    const v = cardList.view();
    const toCards = (ids) => ids.map((id) => cards?.get(id)).filter(Boolean);
    hintWindow.render({
      mode: 'normal',
      status: notHearing ? 'problem' : 'ok',
      presentation: presenting(),
      tip: !tipDismissed && !presenting(), // the "share a tab" tip contradicts presentation mode
      expanded: toCards(v.expanded),
      rows: toCards(v.rows),
      moreCount: v.moreCount,
      newestId: v.newestId,
    });
  }

  // --- transcription status (PRD 2) ---

  // Connecting or reconnecting for longer than STATUS_GRACE_MS: the call is not being heard, the window says so.
  // `since` of reconnecting is the start of the outage, so a short retry does not count.
  function notHearingNow() {
    if (!isOn() || !transcriber) return false;
    const { state, since } = transcriber;
    return (state === 'connecting' || state === 'reconnecting') && Date.now() - since > BC.config.STATUS_GRACE_MS;
  }

  // Called every second and on every status. Redraws only when warning visibility changes:
  // a redraw in the middle of a click would lose it.
  function refreshNotHearing() {
    const now = notHearingNow();
    if (now === notHearing) return;
    notHearing = now;
    render();
  }

  function onTranscriberStatus(p) {
    // Everything the service worker sends here has the engine and passed the same check on the way in.
    if (BC.contracts.check.TranscriberStatus(p).length) return;
    transcriber = p;
    refreshNotHearing();
  }

  // The limit's text needs the settings (the test limit), read the same way as the service worker does.
  async function limitInForce() {
    try {
      return BC.contracts.sessionLimitMs(await chrome.storage.local.get(['testMode', 'testSessionLimitMs']));
    } catch (_) {
      checkAlive(); // plugin updated?
      return BC.config.SESSION_LIMIT_MS;
    }
  }

  async function stoppedText(stopReason) {
    if (stopReason === 'time_limit') return TEXT.stoppedLimit(await limitInForce());
    if (stopReason !== 'error') return null;
    // Text by the last error; no error, network or anything else: "other".
    const e = transcriber && transcriber.error;
    if (e === 'bad_key') return TEXT.stoppedKey;
    if (e === 'no_funds') return TEXT.stoppedFunds;
    return TEXT.stoppedOther;
  }

  // --- the panel ---

  function offer(kind, text) {
    pagePanel.showOffer({ kind, text, actionLabel: TEXT.showHints, onAction: () => openWindow('offer') });
  }

  function showReminder() {
    pagePanel.showReminder({ text: TEXT.reminder, timeoutMs: BC.config.REMINDER_MS });
  }

  function hideOffers() {
    if (OFFER_KINDS.has(pagePanel.current().kind)) pagePanel.hide();
  }

  // --- the window ---

  // The only way to hintWindow.open(). Synchronous: call it first thing in a click or menu handler,
  // or the user activation is gone.
  function openWindow(reason) {
    if (!isOn() && reason !== 'turn-on') return { ok: false, reason: 'off' };
    // Presentation mode: tracking and the share do not matter, the window opens (PRD 5).
    if (!presenting()) {
      if (!tracker.isReliable()) return { ok: false, reason: 'tracking' };
      if (!BC.contracts.hintsVisible(tracker.current().state)) {
        if (reason === 'turn-on') offer(OFFER.failed, TEXT.failed); // shows up after the share
        return { ok: false, reason: 'sharing' };
      }
    }
    if (hintWindow.isOpen()) {
      render();
      return { ok: true };
    }
    render(); // the model first: open() draws it into the new window
    hintWindow.open().then((opened) => {
      if (dead) return;
      // A share started, or presentation mode ended, while the window was opening: close it now
      // (the ShareState rule and the gate close it too).
      if (opened && !hintsAllowed() && closesWindow(tracker.current().state)) {
        hintWindow.close('privacy');
        markClosedForPrivacy();
        return;
      }
      if (opened) {
        log('window/open', { reason });
        hideOffers();
      } else if (isOn() || turnOnsPending > 0) {
        // Not after a failed turn-on: the assistant is off, Show hints would do nothing.
        offer(OFFER.failed, TEXT.failed);
      }
    });
    return { ok: true };
  }

  // --- session ---

  async function requestSession(type, payload) {
    const version = ++sessionVersion;
    const answer = await send(type, payload);
    // A newer request or a notification can supersede this reply while it is in flight.
    if (sessionVersion === version) applySession(answer);
    return answer;
  }

  function applySession(s) {
    if (dead || !s || BC.contracts.check.SessionState(s).length) return;
    sessionVersion++;
    const wasPresenting = presenting();
    if (s.state === 'on') {
      const isNew = !isOn() || s.callId !== session.callId;
      session = s;
      if (isNew) {
        // The state comes both as the session/start answer and as a message.
        cardList.reset();
        liveTranscript.reset();
        speaking = false;
        hintWindow.resetCall(s.callId);
        if (hidden) hidden.cardIds.clear(); // a new session: earlier hidden cards are not in its list
        transcriber = null; // the status of an earlier call must not say "not hearing" about this one
      }
      pagePanel.hide('reminder');
      pagePanel.hide(STOPPED_KIND);
      if (!cards) loadCards().then(render, () => {});
    } else {
      session = s;
      hintWindow.close('off');
      hintWindow.resetCall();
      cardList.reset();
      liveTranscript.reset();
      speaking = false;
      hideOffers();
      // The service worker sends stopReason only to the tab that was on: a page loaded later gets plain "off".
      stoppedText(s.stopReason).then((text) => {
        // The text waits for the settings: show it only if no newer session state came in meanwhile.
        if (text && session === s) pagePanel.showNotice({ kind: STOPPED_KIND, text });
      });
    }
    // The mode came or went: the switch in the menu, Turn off, a new call. Any of them during a share of a
    // window or the screen must hide the panel and start a hidden period again (PRD 5, "Переходы").
    if (presenting() !== wasPresenting) {
      log('presentation', { on: presenting() });
      const wasHidden = !!hidden;
      applyPrivacy();
      // Turned on during a hidden period with the window closed: offer to bring it back.
      if (wasHidden && presenting() && !hintWindow.isOpen()) offer(OFFER.closed, TEXT.closed);
    }
    render();
  }

  function turnOn(sendResponse) {
    if (!tracker.isReliable()) {
      sendResponse({ ok: false, reason: 'tracking' });
      return;
    }
    openWindow('turn-on'); // first: the menu click's user activation is still here
    log('session/turn-on', {});
    turnOnsPending++;
    requestSession(BC.MSG.SESSION_START, { pageId })
      .then(
        (s) => {
          turnOnsPending--;
          if (s?.state === 'on' && !dead && isOn() && s.callId === session.callId) return { ok: true };
          return { ok: false, error: (s && s.error) || 'the assistant did not turn on' };
        },
        (e) => {
          turnOnsPending--;
          return { ok: false, error: String((e && e.message) || e) };
        }
      )
      .then((res) => {
        // Failed: take back the window this turn-on opened. A repeated Turn on of a session
        // that is already on keeps its window.
        if (!res.ok && !isOn()) {
          hintWindow.close('off');
          hideOffers();
          // The call was joined while this turn-on waited: the reminder skipped then is due now.
          if (reminderSkipped && callDetector.inCall()) showReminder();
        }
        if (turnOnsPending === 0) reminderSkipped = false;
        sendResponse(res);
      });
  }

  // --- cards ---

  async function showCard(p) {
    const errors = BC.contracts.check.ShowCard(p);
    if (errors.length) return { ok: false, error: errors.join('; ') };
    const map = await loadCards();
    if (!map.has(p.cardId)) return { ok: false, error: `unknown card ${p.cardId}` };
    if (!isOn()) return { ok: false, error: 'the assistant is off' };
    cardList.show(p.cardId);
    if (hidden && !hintsAllowed()) hidden.cardIds.add(p.cardId);
    log('card', { cardId: p.cardId, source: p.source, delayMs: Date.now() - p.at });
    render();
    if (!hintWindow.isOpen() && hintsAllowed()) offer(OFFER.card, TEXT.card);
    return { ok: true };
  }

  function userAction({ events }) {
    for (const ev of events) {
      log(`card/${ev.action}`, { cardId: ev.cardId });
      send(BC.MSG.CARD_USER_EVENT, ev).catch(() => {});
    }
    render();
  }

  // --- messages from the menu and the service worker ---

  function pageStatus() {
    return {
      pageId,
      meeting: BC.config.MEETING_PATH.test(location.pathname),
      tracking: tracker.trackingStatus(),
      inCall: callDetector.inCall(),
      windowOpen: hintWindow.isOpen(),
      share: tracker.current(),
      sessionOn: isOn(),
    };
  }

  function currentTranscriptDelivery(p, sender) {
    return isOn() && p.pageId === pageId && p.callId === session.callId &&
      sender.id === chrome.runtime.id && !sender.tab && sender.url === chrome.runtime.getURL('background/sw.js');
  }

  function onMessage(m, sender, sendResponse) {
    if (!m || typeof m !== 'object' || m.to !== BC.TO.PAGE) return false;
    const p = m.payload && typeof m.payload === 'object' ? m.payload : {};
    switch (m.type) {
      case BC.MSG.SESSION_TURN_ON:
        turnOn(sendResponse);
        return true;
      case BC.MSG.WINDOW_OPEN:
        sendResponse(openWindow('menu'));
        return false;
      case BC.MSG.PAGE_STATUS:
        sendResponse(pageStatus());
        return false;
      case BC.MSG.SESSION_STATE:
        applySession(p);
        return false;
      case BC.MSG.TRANSCRIBER_STATUS:
        onTranscriberStatus(p);
        return false;
      case BC.MSG.LIVE_TRANSCRIPT_SEGMENT:
        if (currentTranscriptDelivery(p, sender) && !BC.contracts.check.LiveTranscriptSegment(p).length) {
          hintWindow.updateTranscript(liveTranscript.accept(p.segment));
        }
        return false;
      case BC.MSG.TRANSCRIPT_SPEECH:
        if (currentTranscriptDelivery(p, sender) && typeof p.speaking === 'boolean' && speaking !== p.speaking) {
          speaking = p.speaking;
          hintWindow.updateSpeech(speaking);
        }
        return false;
      case BC.MSG.SHOW_CARD:
        showCard(p).then(sendResponse, (e) => sendResponse({ ok: false, error: String((e && e.message) || e) }));
        return true;
      default:
        return false;
    }
  }

  // --- entering and leaving the call ---

  callDetector.subscribe({
    onJoined() {
      log('call/joined', {});
      if (isOn()) return;
      // Not while a turn-on waits for its answer: the reminder would replace "needs one more click".
      // If that turn-on fails, turnOn() shows the reminder then.
      if (turnOnsPending > 0) reminderSkipped = true;
      else showReminder();
    },
    onLeft() {
      log('call/left', {});
      reminderSkipped = false;
      pagePanel.hide('reminder');
      if (isOn()) requestSession(BC.MSG.SESSION_STOP, { reason: 'call_ended' }).catch(() => {});
    },
  });

  // --- privacy: ShareState, the gate ---

  // window, screen, unknown: the window is closed. choosing: it stays open, blank (render()).
  function closesWindow(state) {
    return state === 'window' || state === 'screen' || state === 'unknown';
  }

  function markClosedForPrivacy() {
    if (hidden) hidden.offer = true;
  }

  // The rules for the current ShareState and presentation mode. Called on a ShareState change and when the
  // mode changes; reads the state itself, so it works the same for both.
  function applyPrivacy() {
    const allowed = hintsAllowed();
    pagePanel.setSuppressed(!allowed);
    if (!allowed) {
      const { state } = tracker.current();
      if (!hidden) hidden = { since: Date.now(), cardIds: new Set(), offer: false };
      if (closesWindow(state)) {
        hidden.offer = true;
        hintWindow.close('privacy');
      }
      render(); // blank, if the window is still open (choosing)
      return;
    }
    render();
    if (!hidden) return;
    const period = hidden;
    hidden = null;
    const n = period.cardIds.size;
    log('share/hidden', { ms: Date.now() - period.since, hiddenCards: n, offer: period.offer });
    // Presentation mode ends the hidden period without a message: the hints are for everyone now (PRD 5).
    if (presenting()) return;
    if (!isOn() || hintWindow.isOpen()) return;
    // After a window or the screen a click is always needed: Meet's own window took the place meanwhile.
    if (period.offer) offer(OFFER.afterShare, TEXT.afterShare(n));
    // Only choosing, the window was already closed, cards came meanwhile: "a card, the window is closed".
    // An offer waiting from before the share already brings the window back: keep it.
    else if (n > 0 && !OFFER_KINDS.has(pagePanel.current().kind)) offer(OFFER.card, TEXT.card);
  }

  // A picture of a window or the screen waits for our answer: close our window first. Does not wait
  // for ShareState: the request and the snapshot may come in any order. A window that is already
  // closing (Turn off, another frame's unknown) is still on screen until its pagehide: wait for it too.
  function onGateRequest(frameKey, { id, surface }, reply) {
    if (presenting()) {
      // Presentation mode: our window stays, the picture is not held (PRD 5).
      reply({ closedWindow: false });
      log('gate', { id, surface, waitedMs: 0, closedWindow: false, presentation: true });
      return;
    }
    if (!hintWindow.isShown()) {
      reply({ closedWindow: false });
      log('gate', { id, surface, waitedMs: 0, closedWindow: false });
      return;
    }
    const t0 = performance.now();
    hintWindow.close('gate');
    markClosedForPrivacy();
    hintWindow.waitClosed(BC.config.WAIT_CLOSED_MS).then((closed) => {
      reply({ closedWindow: true });
      log('gate', { id, surface, waitedMs: Math.round(performance.now() - t0), closedWindow: true, closed });
    });
  }

  tracker.subscribe(
    whileAlive((s) => {
      log('share', { state: s.state });
      applyPrivacy();
    })
  );

  // --- microphone of the call: {sending, label} to the service worker, all details to the journal ---

  function onMicState(d) {
    if (typeof d.sending !== 'boolean') return;
    const label = typeof d.label === 'string' ? d.label : '';
    log('mic/state', { sending: d.sending, label, detail: d.detail });
    send(BC.MSG.MIC_STATE, { sending: d.sending, label }).catch(() => {});
  }

  // --- the plugin was updated or turned off ---

  function pluginAlive() {
    try {
      return !!(chrome.runtime && chrome.runtime.id);
    } catch (_) {
      return false;
    }
  }

  // Runs every 2 s and after any failed chrome.* call. Gone: close the window, clear the panel, stop.
  function checkAlive() {
    if (dead || pluginAlive()) return;
    dead = true;
    timers.forEach(clearInterval);
    liveTranscript.reset();
    speaking = false;
    hintWindow.close('plugin_gone');
    pagePanel.hide();
    pagePanel.setSuppressed(true);
    try {
      chrome.runtime.onMessage.removeListener(onMessage);
    } catch (_) {
      /* already gone */
    }
  }

  // --- start ---

  try {
    chrome.runtime.onMessage.addListener(onMessage);
  } catch (_) {
    checkAlive(); // plugin updated: this copy of the script may be orphaned
  }
  pagePanel.setSuppressed(!hintsAllowed()); // until tracking is ready: when in doubt, hide
  bridge.start();
  pagePanel.mount();
  timers.push(
    setInterval(() => {
      tracker.tick();
      callDetector.tick();
      refreshNotHearing();
    }, 1000),
    setInterval(checkAlive, BC.config.ALIVE_CHECK_MS)
  );
  requestSession(BC.MSG.PAGE_HELLO, { pageId }).catch(() => {});
  loadCards().then(render, () => {});
  try {
    chrome.storage.local
      .get('tipDismissed')
      .then((r) => {
        tipDismissed = tipDismissed || r.tipDismissed === true;
        render();
      })
      .catch(checkAlive);
  } catch (_) {
    checkAlive(); // plugin updated?
  }

  // Read-only views for checks in the isolated world.
  BC.controller = { pageId, cards: () => cardList.view(), transcript: liveTranscript.snapshot };
})();
