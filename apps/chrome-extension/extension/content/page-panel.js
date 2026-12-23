// Notice panel on the Meet page (task 8): one message at a time, top left, above Meet.
// Two kinds of message: a reminder (disappears by timeout) and an offer with an action button.
// Text goes into the DOM only via textContent; the only DOM of Meet touched is our own host element.
(() => {
  'use strict';
  const BC = (globalThis.BC = globalThis.BC || {});

  const CSS = `
    :host { all: initial; }
    .box { display: flex; align-items: flex-start; gap: 8px; max-width: 340px; box-sizing: border-box;
      padding: 8px 8px 8px 12px; border-radius: 8px; background: #303134; color: #e8eaed;
      box-shadow: 0 2px 10px rgba(0, 0, 0, .4);
      font: 13px/1.4 -apple-system, BlinkMacSystemFont, system-ui, sans-serif; }
    .main { flex: 1; min-width: 0; }
    .text { overflow-wrap: anywhere; white-space: pre-line; }
    .actions { margin-top: 6px; }
    button { font: inherit; border: 0; border-radius: 4px; cursor: pointer; }
    .action { background: #8ab4f8; color: #202124; font-weight: 600; padding: 4px 10px; }
    .x { flex: none; background: transparent; color: #bdc1c6; font-size: 18px; line-height: 18px; padding: 0 4px; }
  `;

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = String(text);
    return e;
  }

  // Resolves when document.body exists (the content script starts at document_start).
  function whenBody() {
    if (document.body) return Promise.resolve();
    return new Promise((resolve) => {
      const check = () => {
        if (!document.body) return;
        observer.disconnect();
        document.removeEventListener('DOMContentLoaded', check);
        resolve();
      };
      const observer = new MutationObserver(check);
      observer.observe(document.documentElement || document, { childList: true });
      document.addEventListener('DOMContentLoaded', check);
    });
  }

  function create({ hostId = 'bc-assistant-panel' } = {}) {
    let host = null;
    let root = null;
    let mounting = null;
    let msg = null; // { kind, text, timeoutMs?, actionLabel?, onAction?, onClose? }
    let suppressed = false;
    let timer = null;

    const isVisible = () => !!msg && !suppressed;

    function render() {
      if (!host) return;
      if (msg) host.dataset.kind = msg.kind;
      else delete host.dataset.kind;
      host.style.setProperty('display', isVisible() ? 'block' : 'none', 'important');

      const old = root.querySelector('.box');
      if (old) old.remove();
      if (!isVisible()) return; // a hidden message is not even in the DOM tree of the page

      const box = el('div', 'box');
      const main = el('div', 'main');
      main.append(el('div', 'text', msg.text));
      if (msg.actionLabel) {
        const actions = el('div', 'actions');
        const action = el('button', 'action', msg.actionLabel);
        // Called synchronously from the click: the action needs the click's user activation.
        action.addEventListener('click', () => {
          if (typeof msg.onAction === 'function') msg.onAction();
        });
        actions.append(action);
        main.append(actions);
      }
      const x = el('button', 'x', '×');
      x.title = 'Close';
      x.setAttribute('aria-label', 'Close');
      x.addEventListener('click', () => {
        const closing = msg;
        clear();
        if (closing && typeof closing.onClose === 'function') closing.onClose();
      });
      box.append(main, x);
      root.append(box);
    }

    function stopTimer() {
      clearTimeout(timer);
      timer = null;
    }

    // The reminder's timeout runs only while it is on screen: a hidden message is not lost
    // and gets its full time after the share ends.
    function syncTimer() {
      if (!isVisible() || !msg.timeoutMs) return stopTimer();
      if (timer) return;
      const mine = msg;
      timer = setTimeout(() => {
        timer = null;
        if (msg === mine) clear();
      }, msg.timeoutMs);
    }

    function set(next) {
      stopTimer();
      msg = next;
      render();
      syncTimer();
    }

    function clear() {
      set(null);
    }

    return {
      // Creates the host once document.body exists. Messages shown earlier appear after it.
      mount() {
        if (mounting) return mounting;
        mounting = whenBody().then(() => {
          const stale = document.getElementById(hostId); // an orphaned panel of an old plugin version
          if (stale) stale.remove();
          host = document.createElement('div');
          host.id = hostId;
          host.style.cssText = 'position: fixed !important; top: 8px !important; left: 8px !important; z-index: 2147483647 !important;';
          root = host.attachShadow({ mode: 'open' });
          const style = document.createElement('style');
          style.textContent = CSS;
          root.append(style);
          render();
          document.body.append(host);
        });
        return mounting;
      },
      // onClose is called only for the cross, not for the timeout.
      showReminder({ text, timeoutMs, onClose } = {}) {
        set({ kind: 'reminder', text, onClose, timeoutMs: typeof timeoutMs === 'number' && timeoutMs > 0 ? timeoutMs : 0 });
      },
      showOffer({ kind, text, actionLabel, onAction } = {}) {
        set({ kind, text, actionLabel, onAction });
      },
      // Only the cross: no button, no timeout (the assistant turned off, PRD 2).
      showNotice({ kind, text } = {}) {
        set({ kind, text });
      },
      // Without a kind: hides whatever is shown. With a kind: only a message of that kind.
      hide(kind) {
        if (!msg) return;
        if (kind !== undefined && msg.kind !== kind) return;
        clear();
      },
      // A suppressed panel shows nothing, not even a new message: it appears when suppression ends.
      // The same value again changes nothing: rebuilding the buttons would lose a click in progress.
      setSuppressed(value) {
        if (suppressed === !!value) return;
        suppressed = !!value;
        render();
        syncTimer();
      },
      current: () => ({ kind: msg ? msg.kind : null, text: msg ? msg.text : null, visible: isVisible() }),
    };
  }

  BC.pagePanel = { create };
})();
