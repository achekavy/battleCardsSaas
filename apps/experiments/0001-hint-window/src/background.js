// BC spike 0001 — service worker: message routing, tab-capture checks (experiment Q5),
// offscreen audio, test cards and the event log in chrome.storage.local.
// Throwaway experiment code, not product code.

const DEFAULT_SETTINGS = {
  meetAutoPip: 'leave',
  hintsInMeetPip: false,
  shareStart: 'blank',
  windowShare: 'hide',
  gateMs: 250,
  preferInitialPlacement: false,
  pipWidth: 360,
  pipHeight: 260,
};
const MEET_PATTERN = 'https://meet.google.com/*';
const LOG_LIMIT = 5000;

// ---------------------------------------------------------------------------
// Event log
// ---------------------------------------------------------------------------
let queue = [];
let flushTimer = null;
let writeChain = Promise.resolve();

function addEntry(entry) {
  queue.push(entry);
  if (!flushTimer) flushTimer = setTimeout(flush, 250);
}

function flush() {
  flushTimer = null;
  const batch = queue;
  queue = [];
  writeChain = writeChain
    .then(async () => {
      const { log = [] } = await chrome.storage.local.get('log');
      const next = log.concat(batch);
      await chrome.storage.local.set({ log: next.length > LOG_LIMIT ? next.slice(-LOG_LIMIT) : next });
    })
    .catch((e) => console.warn('BC spike: log write failed', e));
}

function swLog(type, data) {
  addEntry({ t: Date.now(), ctx: 'sw', type, data: data || {} });
}

const errorText = (e) => String((e && e.message) || e);

// ---------------------------------------------------------------------------
// Install
// ---------------------------------------------------------------------------
chrome.runtime.onInstalled.addListener(async (details) => {
  const { settings } = await chrome.storage.local.get('settings');
  if (!settings) await chrome.storage.local.set({ settings: DEFAULT_SETTINGS });
  await chrome.contextMenus.removeAll();
  chrome.contextMenus.create({
    id: 'bc-enable',
    title: 'BC spike: enable assistant',
    contexts: ['all'],
    documentUrlPatterns: [MEET_PATTERN],
  });
  swLog('installed', { reason: details.reason, version: chrome.runtime.getManifest().version });
  if (details.reason === 'install') chrome.tabs.create({ url: chrome.runtime.getURL('src/checklist.html') });
});

// ---------------------------------------------------------------------------
// Test cards
// ---------------------------------------------------------------------------
let cardsCache = null;

async function loadCards() {
  if (!cardsCache) {
    const response = await fetch(chrome.runtime.getURL('data/cards.json'));
    cardsCache = await response.json();
  }
  return cardsCache;
}

async function cardPayload(cardId) {
  const data = await loadCards();
  const card = data.cards.find((c) => c.id === cardId);
  if (!card) return null;
  const competitor = data.competitors.find((x) => x.id === card.competitor);
  return {
    id: card.id,
    competitor: competitor ? competitor.name : card.competitor,
    type: data.types[card.type] || card.type,
    title: card.title,
    body: card.body,
  };
}

function meetTabs() {
  return chrome.tabs.query({ url: MEET_PATTERN });
}

async function sendCards(ids, delayMs, source) {
  const payloads = (await Promise.all(ids.map(cardPayload))).filter(Boolean);
  const deliver = async () => {
    const tabs = await meetTabs();
    const sentAt = Date.now();
    swLog('cards-sent', { ids: payloads.map((p) => p.id), meetTabs: tabs.length, delayMs, source });
    for (const tab of tabs) {
      for (const card of payloads) {
        chrome.tabs
          .sendMessage(tab.id, { kind: 'show-card', card, sentAt, source }, { frameId: 0 })
          .catch((e) => swLog('card-send-failed', { tab: tab.id, error: errorText(e) }));
      }
    }
  };
  if (delayMs > 0) setTimeout(deliver, delayMs);
  else await deliver();
  return { ok: true, count: payloads.length, delayMs };
}

// ---------------------------------------------------------------------------
// Tab audio (experiment Q5): can the same single action also start audio capture?
// ---------------------------------------------------------------------------
let offscreenCreating = null;

async function ensureOffscreen() {
  const contexts = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
  if (contexts.length) return;
  if (!offscreenCreating) {
    offscreenCreating = chrome.offscreen
      .createDocument({
        url: 'src/offscreen.html',
        reasons: ['USER_MEDIA', 'AUDIO_PLAYBACK'],
        justification: 'Spike: check that tab audio can be captured while the call stays audible',
      })
      .finally(() => {
        offscreenCreating = null;
      });
  }
  await offscreenCreating;
}

async function startAudio(streamId, source) {
  try {
    await ensureOffscreen();
    const result = await chrome.runtime.sendMessage({ target: 'offscreen', type: 'start', streamId, source });
    swLog('audio-start', Object.assign({ source }, result));
    return result;
  } catch (e) {
    const result = { ok: false, error: errorText(e) };
    swLog('audio-start', Object.assign({ source }, result));
    return result;
  }
}

async function stopAudio(source) {
  const contexts = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
  if (!contexts.length) return { ok: true, wasRunning: false };
  try {
    await chrome.runtime.sendMessage({ target: 'offscreen', type: 'stop' });
  } catch (_) {
    /* ignore */
  }
  try {
    await chrome.offscreen.closeDocument();
  } catch (_) {
    /* ignore */
  }
  swLog('audio-stop', { source });
  return { ok: true, wasRunning: true };
}

// Call synchronously at the start of an event handler: the tab-capture permission
// comes from the user's action on the extension (toolbar, shortcut, context menu).
async function tryTabCapture(source, tabId) {
  const t0 = Date.now();
  let streamId;
  try {
    streamId = await chrome.tabCapture.getMediaStreamId(tabId ? { targetTabId: tabId } : {});
  } catch (e) {
    const result = { ok: false, source, error: errorText(e), ms: Date.now() - t0 };
    swLog('tabcapture', result);
    return result;
  }
  swLog('tabcapture', { ok: true, source, ms: Date.now() - t0 });
  const audio = await startAudio(streamId, source);
  return { ok: true, source, audio };
}

function isMeetTab(tab) {
  return !!(tab && tab.url && tab.url.startsWith('https://meet.google.com/'));
}

function sendEnable(tabId, source) {
  return chrome.tabs
    .sendMessage(tabId, { kind: 'enable', source }, { frameId: 0 })
    .then((r) => {
      swLog('enable-delivered', Object.assign({ source }, r || {}));
      return r;
    })
    .catch((e) => {
      swLog('enable-send-failed', { source, error: errorText(e) });
      return { ok: false, error: errorText(e) };
    });
}

chrome.commands.onCommand.addListener((command, tab) => {
  if (command !== 'enable-assistant') return;
  const onMeet = isMeetTab(tab);
  swLog('shortcut', { command, onMeet });
  if (!onMeet) return;
  tryTabCapture('shortcut', tab.id);
  sendEnable(tab.id, 'shortcut');
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId !== 'bc-enable' || !tab) return;
  swLog('context-menu', { frameId: info.frameId });
  tryTabCapture('context-menu', tab.id);
  sendEnable(tab.id, 'context-menu');
});

async function handlePopupEnable(msg) {
  swLog(
    'tabcapture',
    msg.streamId
      ? { ok: true, source: 'toolbar', ms: msg.ms }
      : { ok: false, source: 'toolbar', error: msg.error, ms: msg.ms }
  );
  const audio = msg.streamId ? await startAudio(msg.streamId, 'toolbar') : null;
  const enable = await sendEnable(msg.tabId, 'toolbar');
  return { tabCapture: !!msg.streamId, error: msg.error || null, audio, enable };
}

async function handleDisable(source) {
  const tabs = await meetTabs();
  for (const tab of tabs) {
    chrome.tabs.sendMessage(tab.id, { kind: 'disable', source }, { frameId: 0 }).catch(() => {});
  }
  return stopAudio(source);
}

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.target === 'offscreen' || !msg.kind) return undefined;
  switch (msg.kind) {
    case 'log':
      addEntry(Object.assign({}, msg.entry, { tab: sender.tab ? sender.tab.id : undefined }));
      return undefined;
    case 'try-tabcapture':
      tryTabCapture(msg.source, sender.tab && sender.tab.id).then(sendResponse);
      return true;
    case 'popup-enable':
      handlePopupEnable(msg).then(sendResponse);
      return true;
    case 'popup-disable':
      handleDisable('popup').then(sendResponse);
      return true;
    case 'stop-audio':
      stopAudio(msg.source || 'content').then(sendResponse);
      return true;
    case 'show-cards':
      sendCards(msg.ids || [], msg.delayMs || 0, msg.source || 'popup').then(sendResponse);
      return true;
    case 'audio-level':
      addEntry({ t: Date.now(), ctx: 'offscreen', type: 'audio-level', data: msg.data || {} });
      return undefined;
    case 'audio-ended':
      addEntry({ t: Date.now(), ctx: 'offscreen', type: 'audio-ended', data: msg.data || {} });
      return undefined;
    case 'checklist-window':
      chrome.windows
        .create({ url: chrome.runtime.getURL('src/checklist.html'), type: 'popup', width: 480, height: 860 })
        .then(() => sendResponse({ ok: true }))
        .catch((e) => sendResponse({ ok: false, error: errorText(e) }));
      return true;
    default:
      return undefined;
  }
});
