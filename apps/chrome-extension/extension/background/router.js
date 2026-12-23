// Message routing in the service worker. Envelope and catalog: docs/design/01-hint-display.md,
// "Конверт" and "Каталог сообщений PRD 1". Handles only messages with `to: "sw"`.
(() => {
  'use strict';
  const BC = (globalThis.BC = globalThis.BC || {});

  const MEET_ORIGIN = 'https://meet.google.com';
  const PAGE_STOP_REASONS = ['user', 'call_ended'];

  const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  const isStr = (v) => typeof v === 'string' && v.length > 0;

  function originOf(url) {
    try {
      return new URL(url).origin;
    } catch {
      return null;
    }
  }

  // The main frame of a Meet tab, as Chrome reports a content script sender.
  function meetTabId(sender) {
    const ok =
      typeof sender?.tab?.id === 'number' && sender.frameId === 0 && originOf(sender.url) === MEET_ORIGIN;
    return ok ? sender.tab.id : null;
  }

  // The settings page opens in a tab (options_page), so it is told apart by its address, not by sender.tab.
  const isOptionsPage = (sender) => (sender?.url || '').split(/[?#]/)[0] === chrome.runtime.getURL('pages/options.html');
  const isSavedCallsPage = (sender) => (sender?.url || '').split(/[?#]/)[0] === chrome.runtime.getURL('pages/saved-calls.html');

  // The hidden page (offscreen document) has no tab, so its own address is the only mark.
  const isOffscreenPage = (sender) =>
    sender?.tab === undefined && (sender?.url || '').split(/[?#]/)[0] === chrome.runtime.getURL('offscreen/offscreen.html');

  // Pages of the plugin: no tab (the menu) or a tab with the plugin's own address. Meet tabs are neither.
  const isPluginSender = (sender) => sender?.tab === undefined || (sender.url || '').startsWith(chrome.runtime.getURL(''));

  // The menu page (pages/popup.html) has no tab.
  const isPopupSender = (sender) =>
    sender?.tab === undefined && (sender?.url || '').split(/[?#]/)[0] === chrome.runtime.getURL('pages/popup.html');

  function logContext(sender) {
    if (isOptionsPage(sender)) return 'options';
    if (isOffscreenPage(sender)) return 'offscreen';
    return sender?.tab ? 'page' : 'popup';
  }

  function log(type, data) {
    BC.diagLog.append([{ t: Date.now(), type, data }], 'sw');
  }

  function onlyFromOffscreen(sender, type) {
    if (!isOffscreenPage(sender)) throw new Error(`${type} is accepted only from the hidden page`);
  }

  function onlyFromSavedCalls(sender, type) {
    if (!isSavedCallsPage(sender)) throw new Error(`${type} is accepted only from the Saved calls page`);
  }
  // BC.callStore gives false after a database error (it logged it): not "no calls" and not "not found".
  const storageError = () => ({ ok: false, error: 'storage_error' });

  function callIdOf(p) {
    if (!isStr(p.callId)) throw new Error('callId must be a non-empty string');
    return p.callId;
  }

  // Not awaited: the hidden page's answer, the hub and recognition never wait for or depend on the call store.
  function savePhrase(callId, segment) {
    try {
      Promise.resolve(BC.callStore.addPhrase(callId, segment)).catch(() => {});
    } catch {
      // the store logs its own errors
    }
  }

  // Checks a transcript message and passes it on; errors become the answer's error.
  function accepted(type, payload) {
    const errors = BC.transcript.accept(type, payload);
    if (errors.length) throw new Error(errors.join('; '));
    return { ok: true };
  }

  // Sends a ShowCard to the session tab. The same call is used by recognition in PRD 3.
  // callId: send only if the session on is this call (recognition passes the call the phrase was said in).
  // Returns true if the tab got it; false if the session is off or another call, the command is invalid
  // or the tab did not answer ok.
  async function deliverShowCard(showCard, { callId } = {}) {
    const errors = BC.contracts.check.ShowCard(showCard);
    if (errors.length) {
      log('ShowCard/invalid', { errors });
      return false;
    }
    const s = await BC.session.get();
    if (s.state !== 'on') {
      log('ShowCard/dropped', { cardId: showCard.cardId, source: showCard.source, why: 'session off' });
      return false;
    }
    if (callId !== undefined && s.callId !== callId) {
      log('ShowCard/dropped', { cardId: showCard.cardId, source: showCard.source, why: 'another call' });
      return false;
    }
    try {
      const answer = await chrome.tabs.sendMessage(s.tabId, BC.msg(BC.TO.PAGE, BC.MSG.SHOW_CARD, showCard), {
        frameId: 0,
      });
      const ok = answer?.ok === true;
      log('ShowCard/sent', { cardId: showCard.cardId, source: showCard.source, ok });
      return ok;
    } catch (e) {
      log('ShowCard/failed', { cardId: showCard.cardId, error: String(e?.message || e) });
      return false;
    }
  }

  const handlers = {
    async [BC.MSG.PAGE_HELLO](p, sender) {
      const tabId = meetTabId(sender);
      if (tabId === null) throw new Error('page/hello is accepted only from a Meet tab');
      if (!isStr(p.pageId)) throw new Error('pageId must be a non-empty string');
      return BC.session.onPageHello({ tabId, pageId: p.pageId });
    },
    async [BC.MSG.SESSION_START](p, sender) {
      const tabId = meetTabId(sender);
      if (tabId === null) throw new Error('session/start is accepted only from a Meet tab');
      if (!isStr(p.pageId)) throw new Error('pageId must be a non-empty string');
      return BC.session.start({ tabId, pageId: p.pageId });
    },
    async [BC.MSG.SESSION_STOP](p, sender) {
      if (!PAGE_STOP_REASONS.includes(p.reason)) throw new Error(`reason must be one of ${PAGE_STOP_REASONS.join(' | ')}`);
      // A Meet tab may stop only its own session: leaving a call in another tab must not end this one.
      // A plugin page (the menu) stops it always, even when opened in a tab.
      const fromMeet = typeof sender?.tab?.id === 'number' && originOf(sender.url) === MEET_ORIGIN;
      return BC.session.stop(p.reason, fromMeet ? { tabId: sender.tab.id } : {});
    },
    // The key itself never leaves the storage: the menu only needs to know that it is there.
    async [BC.MSG.SESSION_GET]() {
      const s = await BC.session.get();
      const { transcriber } = await chrome.storage.session.get('transcriber');
      const { assemblyaiKey } = await chrome.storage.local.get('assemblyaiKey');
      return {
        session: BC.session.publicState(),
        tabId: s.state === 'on' ? s.tabId : null,
        transcriber: transcriber ?? null,
        hasKey: typeof assemblyaiKey === 'string' && assemblyaiKey.length > 0,
      };
    },
    async [BC.MSG.SESSION_PRESENTATION](p, sender) {
      if (!isPopupSender(sender)) throw new Error(`${BC.MSG.SESSION_PRESENTATION} is accepted only from the menu`);
      if (typeof p.on !== 'boolean') throw new Error('on must be a boolean');
      if (!isStr(p.callId)) throw new Error('callId must be a non-empty string');
      return BC.session.setPresentation({ on: p.on, callId: p.callId });
    },
    async [BC.MSG.CARDSET_GET]() {
      return BC.cardset.load();
    },
    async [BC.MSG.CARD_USER_EVENT](p) {
      const errors = BC.contracts.check.CardUserEvent(p);
      if (errors.length) throw new Error(errors.join('; '));
      log('CardUserEvent', p);
      BC.trigger.onCardUserEvent(p);
      return { ok: true };
    },
    async [BC.MSG.TEST_SHOW_CARDS](p) {
      await BC.testMenu.showCards({ cardIds: p.cardIds, delayMs: p.delayMs });
      return { ok: true };
    },
    // From the hidden page only (PRD 2, "Каталог сообщений"). Text goes to subscribers and the test-mode feed, never to the log.
    async [BC.MSG.TRANSCRIPT_SEGMENT](p, sender) {
      onlyFromOffscreen(sender, BC.MSG.TRANSCRIPT_SEGMENT);
      const { callId, ...segment } = p;
      const answer = accepted(BC.MSG.TRANSCRIPT_SEGMENT, segment);
      if (isStr(callId)) savePhrase(callId, segment);
      return answer;
    },
    // Saved calls: only from the Saved calls page. Answers: "Сообщения" in docs/design/saved-transcripts.md.
    async [BC.MSG.CALLS_LIST](_p, sender) {
      onlyFromSavedCalls(sender, BC.MSG.CALLS_LIST);
      const calls = await BC.callStore.list();
      if (calls === false) return storageError();
      return { ok: true, calls, totalBytes: calls.reduce((sum, c) => sum + c.bytes, 0) };
    },
    async [BC.MSG.CALLS_GET](p, sender) {
      onlyFromSavedCalls(sender, BC.MSG.CALLS_GET);
      const found = await BC.callStore.get(callIdOf(p));
      if (found === false) return storageError();
      return found ? { ok: true, call: found.call, phrases: found.phrases } : { ok: false, error: 'not_found' };
    },
    async [BC.MSG.CALLS_DELETE](p, sender) {
      onlyFromSavedCalls(sender, BC.MSG.CALLS_DELETE);
      const result = await BC.callStore.remove(callIdOf(p));
      if (result === 'in_progress') return { ok: false, error: 'in_progress' };
      return result === true ? { ok: true } : storageError();
    },
    async [BC.MSG.CALLS_DELETE_ALL](_p, sender) {
      onlyFromSavedCalls(sender, BC.MSG.CALLS_DELETE_ALL);
      const deleted = await BC.callStore.removeAll();
      return deleted === false ? storageError() : { ok: true, deleted };
    },
    async [BC.MSG.UTTERANCE_END](p, sender) {
      onlyFromOffscreen(sender, BC.MSG.UTTERANCE_END);
      return accepted(BC.MSG.UTTERANCE_END, p);
    },
    async [BC.MSG.USAGE_RECORD](p, sender) {
      onlyFromOffscreen(sender, BC.MSG.USAGE_RECORD);
      if (!(await BC.usage.apply(p))) log('UsageRecord/other-call', p);
      return { ok: true };
    },
    // Status of the hidden page: checked, given to the session, and only if it belongs to the call that is on,
    // passed on to subscribers (PRD 2, "Фоновая часть"): they must not see a status the Meet tab never got.
    async [BC.MSG.TRANSCRIBER_STATUS](p, sender) {
      onlyFromOffscreen(sender, BC.MSG.TRANSCRIBER_STATUS);
      const errors = BC.contracts.check.TranscriberStatus(p);
      if (errors.length) throw new Error(errors.join('; '));
      if (await BC.audioControl.onTranscriberStatus(p)) accepted(BC.MSG.TRANSCRIBER_STATUS, p);
      return { ok: true };
    },
    async [BC.MSG.AUDIO_ENDED](p, sender) {
      onlyFromOffscreen(sender, BC.MSG.AUDIO_ENDED);
      await BC.audioControl.onAudioEnded(p);
      return { ok: true };
    },
    // The stream id of a Meet tab, sent by the menu before its session/start (PRD 2, "Каталог сообщений").
    async [BC.MSG.AUDIO_STREAM_ID](p, sender) {
      if (!isPluginSender(sender)) throw new Error('audio/stream-id is accepted only from plugin pages');
      await BC.audioControl.onStreamId(p);
      return { ok: true };
    },
    // The microphone of a Meet tab: its main frame only, any Meet tab (see audio-control.js).
    async [BC.MSG.MIC_STATE](p, sender) {
      const tabId = meetTabId(sender);
      if (tabId === null) throw new Error('mic/state is accepted only from the main frame of a Meet tab');
      await BC.audioControl.onMicState(tabId, p);
      return { ok: true };
    },
    async [BC.MSG.MIC_PERMISSION](p, sender) {
      if (!isPluginSender(sender)) throw new Error('mic/permission is accepted only from plugin pages');
      await BC.audioControl.onMicPermission(p.state);
      return { ok: true };
    },
    async [BC.MSG.LOG_APPEND](p, sender) {
      BC.diagLog.append(p.entries, logContext(sender));
      return { ok: true };
    },
    // Through the log's own queue: a direct storage write would race a batch being written.
    async [BC.MSG.LOG_CLEAR](p, sender) {
      if (!isOptionsPage(sender)) throw new Error('log/clear is accepted only from the settings page');
      await BC.diagLog.clear();
      return { ok: true };
    },
  };

  async function handle(message, sender) {
    await BC.session.init(); // retries if an earlier init failed
    const handler = Object.hasOwn(handlers, message.type) ? handlers[message.type] : null;
    if (!handler) return { ok: false, error: `unknown type ${JSON.stringify(message.type)}` };
    return handler(isObj(message.payload) ? message.payload : {}, sender);
  }

  function onMessage(message, sender, sendResponse) {
    if (!isObj(message) || message.to !== BC.TO.SW) return false; // someone else's message: no answer
    handle(message, sender).then(sendResponse, (e) => sendResponse({ ok: false, error: String(e?.message || e) }));
    return true;
  }

  function onTabRemoved(tabId) {
    BC.session.onTabRemoved(tabId).catch((e) => console.error('BC router: tab removed', e));
  }

  // A tab loaded a page that is not Meet. Chrome hides the address of sites outside host_permissions,
  // so no address means "not Meet" too. A new Meet page in the tab is handled by its page/hello.
  function onTabUpdated(tabId, changeInfo, tab) {
    if (!changeInfo?.status && !changeInfo?.url) return;
    if (originOf(tab?.url ?? changeInfo.url) === MEET_ORIGIN) return;
    BC.session.onTabLeftMeet(tabId).catch((e) => console.error('BC router: tab left Meet', e));
  }

  // The welcome page opens right after the first install only, not after an update or a Chrome update.
  function onInstalled(details) {
    if (details?.reason !== 'install') return;
    chrome.tabs
      .create({ url: chrome.runtime.getURL('pages/welcome.html') })
      .catch((e) => console.error('BC router: could not open the welcome page', e));
  }

  // Listeners go first and synchronously: Chrome wakes the service worker only for listeners
  // registered in its first run.
  function start() {
    chrome.runtime.onMessage.addListener(onMessage);
    chrome.runtime.onConnect.addListener((port) => BC.transcript.onLiveConnect(port)); // the live feed port (PRD 2)
    chrome.tabs.onRemoved.addListener(onTabRemoved);
    chrome.tabs.onUpdated.addListener(onTabUpdated);
    chrome.runtime.onInstalled.addListener(onInstalled);
    chrome.alarms.onAlarm.addListener((alarm) => BC.audioControl.onAlarm(alarm).catch((e) => console.error('BC router: alarm', e)));
    BC.session.init().catch((e) => console.error('BC router: session init failed', e));
    BC.callStore?.init();
    BC.audioControl.init(); // after the session's init call: its listener must exist before any session change
    BC.trigger.start(); // PRD 3: subscribes to the transcript and the session
  }

  BC.router = { start, deliverShowCard };
})();
