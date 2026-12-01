// Wires the parts together in the Meet tab (task 9): start, messages from the menu and the service
// worker, session, cards, manager actions, reminder, leaving the call.
// Privacy rules (what happens on each ShareState, the gate, the hidden counter) are task 10.
// Rules: docs/design/01-hint-display.md, "Сеанс", "Список карточек", "Плашка на странице Meet".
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
  };
  // Panel kinds of the offers to bring the window back. Task 10 adds the one after a share.
  const OFFER = { closed: 'offer-closed', failed: 'offer-failed', card: 'offer-card' };
  const OFFER_KINDS = new Set(Object.values(OFFER));
  // A Meet call page, as in the 0001 experiment: /abc-defg-hij.
  const MEETING_PATH = /^\/[a-z]{3,4}-[a-z]{3,4}-[a-z]{3,4}/;

  const pageId = crypto.randomUUID();
  let session = { state: 'off' };
  let tipDismissed = false;
  let cards = null; // Map cardId -> Card for the window, from the CardSet
  let cardsP = null;
  let turnOnsPending = 0; // session/start sent, no answer yet

  // --- chrome.* wrappers: after a plugin update every call throws, so each one is guarded ---

  function send(type, payload) {
    try {
      return chrome.runtime.sendMessage(BC.msg(BC.TO.SW, type, payload));
    } catch (e) {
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
  const pagePanel = BC.pagePanel.create();
  const hintWindow = BC.hintWindow.create({
    onCollapse: (cardId) => userAction(cardList.collapseByUser(cardId, Date.now())),
    onExpand: (cardId) => userAction(cardList.expandByUser(cardId, Date.now())),
    onShowAll() {
      cardList.showAllRows();
      render();
    },
    onTipDismiss() {
      tipDismissed = true;
      try {
        chrome.storage.local.set({ tipDismissed: true }).catch(() => {});
      } catch (_) {
        /* plugin updated */
      }
      render();
    },
    onClosed({ byUs, reason }) {
      log('window/closed', { byUs, reason });
      // Closed by someone else (Meet's own window, the manager): offer to bring it back.
      if (!byUs && isOn()) offer(OFFER.closed, TEXT.closed);
    },
  });
  const bridge = BC.bridge.create({
    onReady: tracker.onReady,
    onSnapshot: tracker.onSnapshot,
    onHookLost: tracker.onHookLost,
    onCallPc: callDetector.onPc,
  });

  const isOn = () => session.state === 'on';
  // Hints may be on screen only when tracking works and nothing but a tab is shared.
  const hintsAllowed = () => tracker.isReliable() && BC.contracts.hintsVisible(tracker.current().state);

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
    if (!isOn() || !hintsAllowed() || !cards) {
      hintWindow.render({ mode: 'blank' });
      return;
    }
    const v = cardList.view();
    const toCards = (ids) => ids.map((id) => cards.get(id)).filter(Boolean);
    hintWindow.render({
      mode: 'normal',
      tip: !tipDismissed,
      expanded: toCards(v.expanded),
      rows: toCards(v.rows),
      moreCount: v.moreCount,
      newestId: v.newestId,
    });
  }

  // --- the panel ---

  function offer(kind, text) {
    pagePanel.showOffer({ kind, text, actionLabel: TEXT.showHints, onAction: () => openWindow('offer') });
  }

  function hideOffers() {
    if (OFFER_KINDS.has(pagePanel.current().kind)) pagePanel.hide();
  }

  // --- the window ---

  // The only way to hintWindow.open(). Synchronous: call it first thing in a click or menu handler,
  // or the user activation is gone.
  function openWindow(reason) {
    if (!isOn() && reason !== 'turn-on') return { ok: false, reason: 'off' };
    if (!tracker.isReliable()) return { ok: false, reason: 'tracking' };
    if (!BC.contracts.hintsVisible(tracker.current().state)) {
      if (reason === 'turn-on') offer(OFFER.failed, TEXT.failed); // shows up after the share
      return { ok: false, reason: 'sharing' };
    }
    if (hintWindow.isOpen()) {
      render();
      return { ok: true };
    }
    render(); // the model first: open() draws it into the new window
    hintWindow.open().then((opened) => {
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

  function applySession(s) {
    if (!s || BC.contracts.check.SessionState(s).length) return;
    if (s.state === 'on') {
      const isNew = !isOn() || s.callId !== session.callId;
      session = s;
      if (isNew) cardList.reset(); // the state comes both as the session/start answer and as a message
      pagePanel.hide('reminder');
      if (!cards) loadCards().then(render, () => {}); // the load at start failed: without it the window stays blank
    } else {
      session = s;
      hintWindow.close('off');
      cardList.reset();
      hideOffers();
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
    send(BC.MSG.SESSION_START, { pageId })
      .then(
        (s) => {
          turnOnsPending--;
          applySession(s);
          if (s && s.state === 'on') return { ok: true };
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
        }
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
      meeting: MEETING_PATH.test(location.pathname),
      tracking: tracker.trackingStatus(),
      inCall: callDetector.inCall(),
      windowOpen: hintWindow.isOpen(),
      share: tracker.current(),
      sessionOn: isOn(),
    };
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
      if (!isOn()) pagePanel.showReminder({ text: TEXT.reminder, timeoutMs: BC.config.REMINDER_MS });
    },
    onLeft() {
      log('call/left', {});
      pagePanel.hide('reminder');
      if (isOn()) send(BC.MSG.SESSION_STOP, { reason: 'call_ended' }).then(applySession, () => {});
    },
  });

  // Privacy rules on each ShareState: task 10. Until then the window only goes blank when hints are not allowed.
  tracker.subscribe(() => render());

  // --- start ---

  try {
    chrome.runtime.onMessage.addListener(onMessage);
  } catch (_) {
    /* plugin updated: this copy of the script is orphaned */
  }
  bridge.start();
  pagePanel.mount();
  setInterval(() => {
    tracker.tick();
    callDetector.tick();
  }, 1000);
  send(BC.MSG.PAGE_HELLO, { pageId }).then(applySession, () => {});
  loadCards().then(render, () => {});
  try {
    chrome.storage.local
      .get('tipDismissed')
      .then((r) => {
        tipDismissed = tipDismissed || r.tipDismissed === true;
        render();
      })
      .catch(() => {});
  } catch (_) {
    /* plugin updated */
  }

  // Read-only view of the card list, for checks.
  BC.controller = { pageId, cards: () => cardList.view() };
})();
