// Hint window: the Document Picture-in-Picture window with the hints (task 7).
// Opens only from a click (Chrome needs a user activation), notices every close, draws a model.
// Text goes into the DOM only via textContent; nothing here calls focus().
(() => {
  'use strict';
  const BC = (globalThis.BC = globalThis.BC || {});

  const TITLE = 'BC hints';
  const HEADER_TEXT = 'Assistant is on';
  const HEADER_PROBLEM = 'Not hearing the call. Reconnecting…'; // transcription is down for longer than STATUS_GRACE_MS
  const TIP_TEXT = 'Share a tab, not a window or your entire screen — then only you see hints.';
  const MODE_TEXT = 'Presentation mode: everyone sees hints'; // PRD 5: the bar on top of the window

  const CSS = `
    :root { color-scheme: dark; }
    html, body { margin: 0; padding: 0; height: 100%; }
    body { background: #1d2127; color: #e8eaed; overflow-y: auto;
      font: 13px/1.35 -apple-system, BlinkMacSystemFont, system-ui, sans-serif; }
    body[data-mode="blank"] { background: #4a4f57; }
    .top { position: sticky; top: 0; background: #1d2127; }
    .mode { background: #d93025; color: #fff; font-weight: 700; padding: 6px 10px; }
    .hdr { display: flex; align-items: center; gap: 6px; padding: 6px 10px; font-size: 12px; color: #bdc1c6;
      border-bottom: 1px solid #2f343b; }
    .dot { width: 8px; height: 8px; border-radius: 50%; background: #34a853; flex: none; }
    body[data-status="problem"] .dot { background: #fbbc04; }
    .list { padding: 8px; display: flex; flex-direction: column; gap: 6px; }
    .tip { display: flex; align-items: flex-start; gap: 8px; background: #2b3038; border-radius: 6px; padding: 8px 10px; }
    .tip-text { flex: 1; }
    .tip-ok { flex: none; border: 0; border-radius: 4px; background: #8ab4f8; color: #202124; font: inherit;
      font-weight: 600; padding: 3px 8px; cursor: pointer; }
    .card { position: relative; background: #fef7e0; color: #202124; border-radius: 6px;
      border-left: 4px solid transparent; padding: 7px 28px 8px 8px; }
    .card[data-newest] { border-left-color: #1a73e8; }
    .label { font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: .04em; color: #5f6368; }
    .title { font-weight: 700; margin: 2px 0 3px; }
    .body { white-space: pre-line; overflow-wrap: anywhere; }
    .x { position: absolute; top: 3px; right: 4px; border: 0; background: transparent; color: #3c4043;
      font-size: 17px; line-height: 17px; padding: 2px 4px; cursor: pointer; }
    .row { background: #2b3038; color: #e8eaed; border-radius: 6px; padding: 5px 8px; cursor: pointer;
      white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .more { align-self: flex-start; border: 0; background: transparent; color: #8ab4f8; font: inherit;
      padding: 2px 4px; cursor: pointer; }
  `;

  // Until the first render() the window stays blank: when in doubt, show nothing.
  const BLANK = { mode: 'blank' };

  function el(doc, tag, cls, text) {
    const e = doc.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = String(text);
    return e;
  }

  function create({ onCollapse, onExpand, onShowAll, onTipDismiss, onClosed } = {}) {
    // One record per window: a late pagehide of an old window must not mix up who closed the new one.
    // { w: Window | null, opening: Promise<boolean> | null, closing: boolean, reason, hidden: boolean }
    let cur = null;
    let model = BLANK;
    const waiters = new Set();

    const call = (fn, ...args) => {
      if (typeof fn === 'function') fn(...args);
    };

    function isOpen() {
      return !!cur && (!!cur.opening || !!(cur.w && !cur.w.closed));
    }

    // From open() until the window's pagehide: unlike isOpen(), also true for a window that is
    // closing but still on screen. The gate asks this one.
    function isShown() {
      return !!cur;
    }

    // waitClosed() counts a window as closed only after its pagehide: w.closed turns true at close(),
    // while the window is still on screen. cur is cleared by pagehide or by a failed request.
    function settleWaiters() {
      if (cur) return;
      for (const done of [...waiters]) done(true);
    }

    // Call synchronously from a click handler: requestWindow() needs a user activation.
    function open() {
      if (cur && cur.opening) return cur.opening;
      if (isOpen()) return Promise.resolve(true);
      const dpip = globalThis.documentPictureInPicture;
      if (!dpip || typeof dpip.requestWindow !== 'function') return Promise.resolve(false);
      let request;
      try {
        request = dpip.requestWindow({
          width: BC.config.WINDOW_WIDTH,
          height: BC.config.WINDOW_HEIGHT,
          disallowReturnToOpener: true,
          preferInitialWindowPlacement: false,
        });
      } catch (_) {
        return Promise.resolve(false);
      }
      const rec = { w: null, opening: null, closing: false, reason: null, hidden: false };
      cur = rec;
      rec.opening = Promise.resolve(request)
        .then(
          (w) => adopt(rec, w),
          () => {
            if (cur === rec) cur = null;
            return false;
          }
        )
        .finally(() => {
          rec.opening = null;
          settleWaiters();
        });
      return rec.opening;
    }

    // Returns whether the window stays open.
    function adopt(rec, w) {
      rec.w = w;
      w.addEventListener('pagehide', () => onHide(rec));
      try {
        const doc = w.document;
        doc.documentElement.setAttribute('data-bc-hints', '');
        doc.title = TITLE;
        const style = doc.createElement('style');
        style.textContent = CSS;
        (doc.head || doc.documentElement).append(style);
      } catch (_) {
        // A window we can't set up is closed at once rather than left unmarked.
        if (!rec.closing) {
          rec.closing = true;
          rec.reason = 'setup_failed';
        }
      }
      // close() was called while the window was opening (e.g. a share started): close it now.
      if (rec.closing) {
        closeWindow(rec);
        return false;
      }
      draw(rec);
      return true;
    }

    function closeWindow(rec) {
      try {
        rec.w.close();
      } catch (_) {
        /* already closed */
      }
    }

    function onHide(rec) {
      if (rec.hidden) return;
      rec.hidden = true;
      // A newer open() has already replaced this window: the hint window is open, nothing to report.
      if (cur !== rec) return;
      cur = null;
      settleWaiters();
      call(onClosed, { byUs: rec.closing, reason: rec.closing ? rec.reason : null });
    }

    function close(reason) {
      if (!isOpen()) return;
      if (!cur.closing) {
        cur.closing = true;
        cur.reason = reason ?? null;
      }
      if (cur.w) closeWindow(cur);
    }

    function waitClosed(ms) {
      if (!cur) return Promise.resolve(true);
      return new Promise((resolve) => {
        const done = (closed) => {
          clearTimeout(timer);
          waiters.delete(done);
          resolve(closed);
        };
        const timer = setTimeout(() => done(!cur), ms);
        waiters.add(done);
      });
    }

    function render(next) {
      model = next || BLANK;
      if (cur && cur.w && !cur.w.closed && !cur.closing) draw(cur);
    }

    function draw(rec) {
      const doc = rec.w.document;
      const body = doc.body || doc.documentElement.appendChild(doc.createElement('body'));
      // Anything but an explicit 'normal' model is drawn blank.
      if (model.mode !== 'normal') {
        body.dataset.mode = 'blank';
        delete body.dataset.status;
        body.replaceChildren();
        return;
      }
      body.dataset.mode = 'normal';
      const problem = model.status === 'problem';
      body.dataset.status = problem ? 'problem' : 'ok';
      // The mode bar and the header stick to the top together.
      const top = el(doc, 'div', 'top');
      if (model.presentation) top.append(el(doc, 'div', 'mode', MODE_TEXT));
      const header = el(doc, 'div', 'hdr');
      header.append(el(doc, 'span', 'dot'), el(doc, 'span', 'hdr-text', problem ? HEADER_PROBLEM : HEADER_TEXT));
      top.append(header);
      const list = el(doc, 'div', 'list');
      if (model.tip) list.append(tipEl(doc));
      for (const card of model.expanded || []) list.append(cardEl(doc, card, card.id === model.newestId));
      for (const card of model.rows || []) list.append(rowEl(doc, card));
      if (model.moreCount > 0) {
        const more = el(doc, 'button', 'more', `${model.moreCount} more`);
        more.addEventListener('click', () => call(onShowAll));
        list.append(more);
      }
      body.replaceChildren(top, list);
    }

    function tipEl(doc) {
      const tip = el(doc, 'div', 'tip');
      const ok = el(doc, 'button', 'tip-ok', 'Got it');
      ok.addEventListener('click', () => call(onTipDismiss));
      tip.append(el(doc, 'div', 'tip-text', TIP_TEXT), ok);
      return tip;
    }

    function cardEl(doc, card, newest) {
      const box = el(doc, 'div', 'card');
      box.dataset.cardId = card.id;
      if (newest) box.dataset.newest = '';
      const x = el(doc, 'button', 'x', '×');
      x.title = 'Close';
      x.setAttribute('aria-label', 'Close');
      x.addEventListener('click', () => call(onCollapse, card.id));
      box.append(
        el(doc, 'div', 'label', card.label),
        el(doc, 'div', 'title', card.title),
        el(doc, 'div', 'body', card.body),
        x
      );
      return box;
    }

    function rowEl(doc, card) {
      const row = el(doc, 'div', 'row', `▸ ${card.label} — ${card.title}`);
      row.dataset.cardId = card.id;
      row.setAttribute('role', 'button');
      row.addEventListener('click', () => call(onExpand, card.id));
      return row;
    }

    return { open, close, isOpen, isShown, waitClosed, render };
  }

  BC.hintWindow = { create };
})();
