// Microphone permission of the plugin's own pages (PRD 2, "Разрешение микрофона"). The menu, the settings
// page and mic.html use it. The permission belongs to the plugin's address, not to a Meet tab.
(() => {
  'use strict';
  const BC = (globalThis.BC = globalThis.BC || {});

  // 'granted', 'denied' or 'prompt'.
  async function state() {
    const status = await navigator.permissions.query({ name: 'microphone' });
    return status.state;
  }

  // Asks Chrome for the microphone. The tracks are closed at once: only the permission is wanted.
  // Reports the result to the service worker and resolves with it.
  async function request() {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      for (const track of stream.getTracks()) track.stop();
    } catch {
      // refused or no device: the state below tells what Chrome now has
    }
    const granted = await state();
    await chrome.runtime.sendMessage(BC.msg(BC.TO.SW, BC.MSG.MIC_PERMISSION, { state: granted }));
    return granted;
  }

  BC.micPermission = { state, request };
})();
