// Transcript hub of the service worker (PRD 2, "Фоновая часть"): checks what the hidden page sends,
// passes it to subscribers (PRD 3) and, in test mode only, to the live-feed page.
// Text is never written to the log here: the hidden page writes final phrases itself.
(() => {
  'use strict';
  const BC = (globalThis.BC = globalThis.BC || {});

  const LIVE_PAGE = 'pages/live.html';
  const LIVE_PORT = 'live-feed';
  // Each type is named like its data agreement, so BC.contracts.check[type] checks it.
  const ACCEPTED = [BC.MSG.TRANSCRIPT_SEGMENT, BC.MSG.UTTERANCE_END, BC.MSG.TRANSCRIBER_STATUS];

  const subscribers = new Set();
  const ports = new Set();
  let queue = Promise.resolve();

  async function testMode() {
    return (await chrome.storage.local.get('testMode')).testMode === true;
  }

  function closeLiveFeed() {
    for (const port of ports) port.disconnect();
    ports.clear();
  }

  // Sends one accepted message to the live page, in order. Test mode is checked at delivery time,
  // so turning it off closes the feed at once.
  function sendToLiveFeed(message) {
    if (!ports.size) return;
    queue = queue
      .then(async () => {
        if (!(await testMode())) return closeLiveFeed();
        for (const port of [...ports]) {
          try {
            port.postMessage(message);
          } catch {
            ports.delete(port); // the page has closed
          }
        }
      })
      .catch((e) => console.error('BC transcript: live feed', e));
  }

  // Only the live page, only the live-feed port, only in test mode. Anything else is disconnected.
  function onLiveConnect(port) {
    const fromLivePage = (port.sender?.url || '').split(/[?#]/)[0] === chrome.runtime.getURL(LIVE_PAGE);
    if (port.name !== LIVE_PORT || !fromLivePage) return port.disconnect();
    port.onDisconnect.addListener(() => ports.delete(port));
    queue = queue
      .then(async () => {
        if (!(await testMode())) return port.disconnect();
        ports.add(port);
      })
      .catch((e) => console.error('BC transcript: live feed connect', e));
  }

  // Checks a message from the hidden page and passes it on. Returns the errors; [] means accepted.
  function accept(type, payload) {
    if (!ACCEPTED.includes(type)) return [`not a transcript message: ${JSON.stringify(type)}`];
    const errors = BC.contracts.check[type](payload);
    if (errors.length) return errors;
    for (const fn of [...subscribers]) {
      try {
        fn(type, structuredClone(payload)); // each subscriber gets its own copy
      } catch (e) {
        console.error('BC transcript: subscriber failed', e);
      }
    }
    sendToLiveFeed({ type, payload });
    return [];
  }

  // fn(type, payload) runs for every accepted message. Returns the unsubscribe function.
  function subscribe(fn) {
    subscribers.add(fn);
    return () => subscribers.delete(fn);
  }

  BC.transcript = { accept, subscribe, onLiveConnect };
})();
