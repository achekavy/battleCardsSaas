// Welcome page: the microphone step of "Before your first call" (PRD 2, "Разрешение микрофона").
(() => {
  'use strict';
  const BC = (globalThis.BC = globalThis.BC || {});
  const $ = (id) => document.getElementById(id);

  async function refresh() {
    const granted = (await BC.micPermission.state()) === 'granted';
    $('mic-state').textContent = granted ? 'Allowed' : 'Not allowed';
    $('mic-allow').disabled = granted;
  }

  $('mic-allow').addEventListener('click', () => {
    BC.micPermission
      .request()
      .then(() => refresh())
      .catch((e) => console.error('BC welcome: microphone request failed', e));
  });
  refresh().catch((e) => console.error('BC welcome: refresh failed', e));
})();
