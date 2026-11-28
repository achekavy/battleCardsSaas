// BC spike 0001 — toolbar menu: status, enable/disable, test cards, experiment settings.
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
const SETTING_IDS = ['meetAutoPip', 'hintsInMeetPip', 'shareStart', 'windowShare', 'gateMs', 'preferInitialPlacement'];

const $ = (id) => document.getElementById(id);
let activeTab = null;

const isMeet = (tab) => !!(tab && tab.url && tab.url.startsWith('https://meet.google.com/'));

async function findMeetTab() {
  if (isMeet(activeTab)) return activeTab;
  const tabs = await chrome.tabs.query({ url: 'https://meet.google.com/*' });
  return tabs[0] || null;
}

const SHARE_RU = { none: 'нет', choosing: 'выбор, что показать', browser: 'вкладка', window: 'окно', monitor: 'весь экран' };

async function refreshStatus() {
  const box = $('status');
  const tab = await findMeetTab();
  if (!tab) {
    box.textContent = 'Вкладка Meet не найдена. Откройте звонок в Meet.';
    box.className = 'status bad';
    return;
  }
  let s = null;
  try {
    s = await chrome.tabs.sendMessage(tab.id, { kind: 'get-status' }, { frameId: 0 });
  } catch (_) {
    s = null;
  }
  if (!s) {
    box.textContent = 'Плагин не загружен во вкладке Meet. Обновите вкладку Meet и войдите в звонок заново.';
    box.className = 'status bad';
    return;
  }
  const share = s.shareLabel
    .split('+')
    .map((x) => SHARE_RU[x] || x)
    .join(' + ');
  box.className = s.trackingReliable ? 'status' : 'status bad';
  box.textContent = [
    `Помощник: ${s.assistantOn ? `включён (${s.enabledBy})` : 'выключен'}`,
    `Окно подсказок: ${s.pipOpen ? 'открыто' : 'закрыто'} · окно Meet: ${s.meetPipOpen ? 'открыто' : 'нет'}`,
    `Показ экрана: ${share}`,
    `Слежение за показом: ${s.trackingReliable ? 'работает' : 'НЕ работает — обновите вкладку Meet'}`,
    `В звонке: ${s.inCall ? 'да' : 'нет'} · карточек: ${s.cards}`,
  ].join('\n');
}

// ---------- enable / disable ----------
$('enable').addEventListener('click', () => {
  const tab = activeTab;
  if (!isMeet(tab)) {
    showResult('Сначала откройте вкладку Meet, затем нажмите значок плагина уже там.');
    return;
  }
  const t0 = Date.now();
  // Called right inside the click: tab capture relies on this toolbar action.
  chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id }, (streamId) => {
    const err = chrome.runtime.lastError;
    chrome.runtime
      .sendMessage({
        kind: 'popup-enable',
        tabId: tab.id,
        streamId: err ? null : streamId,
        error: err ? err.message : null,
        ms: Date.now() - t0,
      })
      .then((r) => {
        const lines = [
          `Захват звука вкладки: ${r.tabCapture ? 'получилось' : `нет (${r.error})`}`,
          r.audio ? `Звук: ${r.audio.ok ? 'идёт, вы должны слышать собеседника как обычно' : `ошибка (${r.audio.error})`}` : '',
          r.enable && r.enable.ok ? 'Помощник включён. Если окно не открылось — в плашке на странице Meet будет кнопка.' : '',
        ].filter(Boolean);
        showResult(lines.join('\n'));
        refreshStatus();
      })
      .catch((e) => showResult(`Ошибка: ${String((e && e.message) || e)}`));
  });
});

$('disable').addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ kind: 'popup-disable' });
  showResult('Помощник выключен.');
  refreshStatus();
});

function showResult(text) {
  const r = $('result');
  r.textContent = text;
  r.hidden = false;
}

// ---------- test cards ----------
async function renderCards() {
  const data = await (await fetch(chrome.runtime.getURL('data/cards.json'))).json();
  const box = $('cards');
  for (const card of data.cards) {
    const competitor = data.competitors.find((c) => c.id === card.competitor);
    const label = document.createElement('span');
    label.textContent = `${competitor ? competitor.name : card.competitor} · ${data.types[card.type]}`;
    const now = document.createElement('button');
    now.textContent = 'Показать';
    now.addEventListener('click', () => sendCards([card.id], 0));
    const later = document.createElement('button');
    later.textContent = 'Через 5 с';
    later.addEventListener('click', () => sendCards([card.id], 5000));
    box.append(label, now, later);
  }
  $('two').addEventListener('click', () => sendCards(['optimove-price', 'smartico-integrations'], 0));
  $('two5').addEventListener('click', () => sendCards(['mindbox-feature', 'optimove-integrations'], 5000));
}

async function sendCards(ids, delayMs) {
  const r = await chrome.runtime.sendMessage({ kind: 'show-cards', ids, delayMs, source: 'popup' });
  showResult(delayMs ? `Карточка придёт через ${delayMs / 1000} с. Можно переключиться на вкладку демо.` : `Отправлено карточек: ${r.count}`);
}

// ---------- settings ----------
async function loadSettings() {
  const { settings } = await chrome.storage.local.get('settings');
  const s = Object.assign({}, DEFAULT_SETTINGS, settings || {});
  for (const id of SETTING_IDS) {
    const input = $(id);
    if (input.type === 'checkbox') input.checked = !!s[id];
    else input.value = s[id];
  }
}

async function saveSetting(id) {
  const input = $(id);
  const { settings } = await chrome.storage.local.get('settings');
  const s = Object.assign({}, DEFAULT_SETTINGS, settings || {});
  if (input.type === 'checkbox') s[id] = input.checked;
  else if (input.type === 'number') s[id] = Math.max(0, Math.min(700, Number(input.value) || 0));
  else s[id] = input.value;
  await chrome.storage.local.set({ settings: s });
}

for (const id of SETTING_IDS) $(id).addEventListener('change', () => saveSetting(id));

$('reset').addEventListener('click', async () => {
  await chrome.storage.local.set({ settings: DEFAULT_SETTINGS });
  await loadSettings();
  showResult('Настройки сброшены.');
});

$('checklist').addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ kind: 'checklist-window' });
  window.close();
});

// ---------- start ----------
chrome.tabs.query({ active: true, currentWindow: true }).then(([tab]) => {
  activeTab = tab || null;
  refreshStatus();
});
renderCards();
loadSettings();
setInterval(refreshStatus, 1000);
