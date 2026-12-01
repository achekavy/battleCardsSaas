// Detects entering and leaving a call (task 8).
// In a call: a connected peer connection, or Meet's "Leave call" button is visible.
// Left: both signs are gone and did not come back for confirmLeftMs. The controller calls tick() every second.
(() => {
  'use strict';
  const BC = (globalThis.BC = globalThis.BC || {});

  // Meet's own markup: the selectors come from the 0001 experiment, so they are not ours to tidy.
  const LEAVE_SELECTOR = [
    '[aria-label*="Leave call" i]',
    '[aria-label*="Покинуть" i]',
    '[aria-label*="Выйти из звонка" i]',
    '[data-tooltip*="Leave call" i]',
  ].join(',');

  function defaultQueryLeaveButton() {
    return !!document.querySelector(LEAVE_SELECTOR);
  }

  function create({ queryLeaveButton, now, confirmLeftMs } = {}) {
    const query = typeof queryLeaveButton === 'function' ? queryLeaveButton : defaultQueryLeaveButton;
    const clock = typeof now === 'function' ? now : () => performance.now(); // monotonic: the wall clock can jump
    const confirmMs = typeof confirmLeftMs === 'number' ? confirmLeftMs : BC.config.LEFT_CONFIRM_MS;

    let connected = 0;
    let leaveButton = false;
    let inCall = false;
    let missingSince = null; // when both signs were first missing; null — not missing
    const subscribers = new Set();

    function emit(name) {
      for (const sub of [...subscribers]) {
        try {
          if (typeof sub[name] === 'function') sub[name]();
        } catch (_) {
          /* one subscriber must not stop the others */
        }
      }
    }

    function update() {
      const sign = connected > 0 || leaveButton;
      if (sign) {
        missingSince = null;
        if (!inCall) {
          inCall = true;
          emit('onJoined');
        }
      } else if (inCall) {
        const t = clock();
        if (missingSince === null) missingSince = t;
        if (t - missingSince >= confirmMs) {
          inCall = false;
          missingSince = null;
          emit('onLeft');
        }
      }
    }

    return {
      onPc(counts) {
        const n = counts && counts.connected;
        connected = typeof n === 'number' && n > 0 ? n : 0;
        update();
      },
      tick() {
        try {
          leaveButton = !!query();
        } catch (_) {
          leaveButton = false;
        }
        update();
      },
      inCall: () => inCall,
      subscribe(handlers) {
        const sub = handlers || {};
        subscribers.add(sub);
        return () => subscribers.delete(sub);
      },
    };
  }

  BC.callDetector = { create, LEAVE_SELECTOR };
})();
