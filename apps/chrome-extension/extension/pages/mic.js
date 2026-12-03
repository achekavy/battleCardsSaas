// Microphone page (PRD 2, "Разрешение микрофона"): opened by the BC menu when the microphone is not allowed yet.
// It asks at once, because Chrome shows its question only on a visible page of the plugin.
(() => {
  'use strict';
  const BC = (globalThis.BC = globalThis.BC || {});
  const $ = (id) => document.getElementById(id);
  const tabId = Number(new URLSearchParams(location.search).get('tab'));

  const DONE_DELAY_MS = 1500;

  // Back to the Meet tab the menu came from, then this page closes.
  async function backToCall() {
    try {
      if (Number.isInteger(tabId) && tabId > 0) {
        const tab = await chrome.tabs.update(tabId, { active: true });
        await chrome.windows.update(tab.windowId, { focused: true });
      }
    } catch (e) {
      console.error('BC mic: could not go back to the call', e);
    }
    window.close();
  }

  async function ask() {
    const state = await BC.micPermission.request();
    $('allow').hidden = state === 'granted' || state === 'denied';
    if (state === 'granted') {
      $('status').textContent = 'Done. You can go back to your call.';
      setTimeout(backToCall, DONE_DELAY_MS);
    } else if (state === 'denied') {
      $('status').textContent =
        'The microphone is blocked for BC assistant. Click the icon on the left of the address bar, allow Microphone, then reload this page.';
    }
  }

  $('allow').addEventListener('click', () => {
    ask().catch((e) => console.error('BC mic: request failed', e));
  });
  ask().catch((e) => {
    $('allow').hidden = false;
    console.error('BC mic: request failed', e);
  });
})();
