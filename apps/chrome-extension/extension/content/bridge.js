// Link between main-world.js (Meet's page world, every frame) and the content script (top frame).
// Messages: docs/design/01-hint-display.md, "Перехват ↔ контент-скрипт". No chrome.* here.
// Trust rules:
// - only {__bcHints: 1, from: "main"} posted by a window whose origin is https://meet.google.com;
// - "top" is decided by event.source, not by the message: a nested frame cannot pass for the top one;
// - call/pc counts only from the top frame.
(() => {
  'use strict';
  const BC = (globalThis.BC = globalThis.BC || {});

  const TAG = '__bcHints';
  const MEET_ORIGIN = 'https://meet.google.com';

  function post(target, type, data) {
    try {
      target.postMessage({ [TAG]: 1, from: 'page', type, data }, MEET_ORIGIN);
    } catch (_) {
      /* frame gone */
    }
  }

  function call(fn, ...args) {
    if (typeof fn !== 'function') return;
    try {
      fn(...args);
    } catch (_) {
      /* a handler error must not stop the bridge */
    }
  }

  // handlers: onReady(frameKey, {frame, hooks}), onSnapshot(frameKey, data),
  // onGateRequest(frameKey, {id, surface}, reply), onHookLost(frameKey), onCallPc(data), onMicState(data).
  function create(handlers = {}) {
    let started = false;

    function onMessage(e) {
      const d = e.data;
      if (!d || typeof d !== 'object' || d[TAG] !== 1 || d.from !== 'main') return;
      if (e.origin !== MEET_ORIGIN || !e.source) return;
      if (typeof d.frameKey !== 'string' || !d.frameKey) return;
      const source = e.source;
      const isTop = source === window;
      const frameKey = d.frameKey;
      const data = d.data && typeof d.data === 'object' ? d.data : {};

      switch (d.type) {
        case 'main/ready':
          call(handlers.onReady, frameKey, { frame: isTop ? 'top' : 'sub', hooks: data.hooks && typeof data.hooks === 'object' ? data.hooks : {} });
          break;
        case 'share/snapshot':
          call(handlers.onSnapshot, frameKey, data);
          break;
        case 'gate/request': {
          const id = data.id;
          if (typeof id !== 'string' || !id) return;
          let replied = false;
          const reply = ({ closedWindow } = {}) => {
            if (replied) return;
            replied = true;
            // Only an explicit false lets the picture go without the pause after closing.
            post(source, 'gate/ack', { id, closedWindow: closedWindow !== false });
          };
          call(handlers.onGateRequest, frameKey, { id, surface: typeof data.surface === 'string' ? data.surface : 'unknown' }, reply);
          break;
        }
        case 'hook/lost':
          call(handlers.onHookLost, frameKey);
          break;
        case 'call/pc':
          if (isTop) call(handlers.onCallPc, data);
          break;
        case 'mic/state':
          if (isTop) call(handlers.onMicState, data);
          break;
        default:
          break;
      }
    }

    // Asks the top frame's interception to say main/ready again (it may have started before us).
    function ping() {
      post(window, 'main/ping', {});
    }

    function start() {
      if (started) return;
      started = true;
      window.addEventListener('message', onMessage);
      ping();
    }

    return { start, ping };
  }

  BC.bridge = { create };
})();
