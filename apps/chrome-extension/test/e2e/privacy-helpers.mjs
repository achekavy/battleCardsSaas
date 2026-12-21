// Shared helpers of the privacy checks (privacy-*.test.mjs). PRD 2–5 rerun these checks: npm run test:privacy.
import assert from 'node:assert/strict';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The recorder in the page world hears a message a moment after the interception does.
export const OBSERVED_SLACK_MS = 15;

export async function waitFor(fn, timeoutMs, what) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > timeoutMs) throw new Error(`timeout: ${what}`);
    await sleep(50);
  }
}

// Timeline in Meet's page world, in the order things happened: {at, type, data}.
// - "main:<type>" / "page:<type>": __bcHints messages of the interception and of the content script;
// - "win:open" / "win:draw" / "win:closed": any Picture-in-Picture window (ours has ours: true), every redraw;
// - "panel": our panel on the page became visible or hidden.
// A redraw caused by a message may be recorded just before that message: the content script hears it first.
const TIMELINE = `(() => {
  if (window.__tl) return;
  const tl = (window.__tl = []);
  const push = (type, data) => tl.push({ at: Date.now(), type, data });
  addEventListener('message', (e) => {
    const d = e.data;
    if (d && d.__bcHints === 1) push(d.from + ':' + d.type, d.data);
  });
  const watch = (w) => {
    const doc = w.document;
    const state = () => ({
      ours: doc.documentElement.hasAttribute('data-bc-hints'),
      mode: (doc.body && doc.body.dataset.mode) || null,
      cards: doc.querySelectorAll('.card, .row').length,
      transcript: !!doc.querySelector('.transcript-frame'),
      text: doc.body ? doc.body.innerText.trim().length : 0,
    });
    push('win:open', state());
    new MutationObserver(() => push('win:draw', state())).observe(doc, { subtree: true, childList: true, attributes: true, characterData: true });
    w.addEventListener('pagehide', () => push('win:closed', {}));
  };
  documentPictureInPicture.addEventListener('enter', (e) => watch(e.window));
  if (documentPictureInPicture.window) watch(documentPictureInPicture.window);
  let host = null;
  let last = null;
  const panel = () => {
    const visible = !!host && host.isConnected && getComputedStyle(host).display !== 'none';
    if (visible !== last) push('panel', { visible });
    last = visible;
  };
  const findHost = () => {
    const h = document.getElementById('bc-assistant-panel');
    if (h && h !== host) {
      host = h;
      new MutationObserver(panel).observe(h, { attributes: true });
    }
    panel();
  };
  findHost();
  new MutationObserver(findHost).observe(document.documentElement, { childList: true, subtree: true });
})()`;

export const startTimeline = (meet) => meet.evalMain(TIMELINE);
export const timeline = (meet) => meet.evalMain('window.__tl');

// Our hint window as the page sees it, or null if it is not open.
export const win = (meet) =>
  meet.evalMain(`(() => {
    const w = documentPictureInPicture.window;
    if (!w || !w.document.documentElement.hasAttribute('data-bc-hints')) return null;
    const d = w.document;
    return {
      mode: d.body.dataset.mode ?? null,
      text: d.body.innerText,
      layout: d.querySelector('.workspace')?.dataset.layout ?? null,
      transcript: !!d.querySelector('.transcript-frame'),
      expanded: [...d.querySelectorAll('.card')].map((e) => e.dataset.cardId),
      rows: [...d.querySelectorAll('.row')].map((e) => e.dataset.cardId),
    };
  })()`);

export const waitWinMode = (meet, mode, timeoutMs = 3000) =>
  waitFor(async () => {
    const w = await win(meet);
    return w && w.mode === mode ? w : null;
  }, timeoutMs, `hint window ${mode}`);

export const waitNoWindow = (meet, timeoutMs = 3000) => waitFor(async () => !(await meet.pip()).open, timeoutMs, 'no picture-in-picture window');

export const waitPanel = (meet, kind, timeoutMs = 3000) =>
  waitFor(async () => {
    const p = await meet.panel();
    return p.visible && p.kind === kind ? p : null;
  }, timeoutMs, `panel ${kind}`);

// A message from a plugin page in its own window to the Meet tab, like the icon menu sends it.
// userGesture: true — as after a click in the menu. Returns the answer, or {error}.
export async function toTab(b, meet, type, payload = {}, { userGesture = false } = {}) {
  const tabId = await meet.tabId();
  const ext = await b.openExtPage('pages/popup.html', { newWindow: true });
  try {
    return await ext.eval(
      `chrome.tabs.sendMessage(${tabId}, ${JSON.stringify({ to: 'page', type, payload })}, { frameId: 0 })
        .then((r) => r ?? null, (e) => ({ error: String((e && e.message) || e) }))`,
      { userGesture }
    );
  } finally {
    await ext.close();
  }
}

export const showCards = (b, cardIds) => b.evalSW(`BC.testMenu.showCards({ cardIds: ${JSON.stringify(cardIds)}, delayMs: 0 })`);
export const session = (b) => b.evalSW('BC.session.get()');
export const bringToFront = async (b, meet) => b.evalSW(`chrome.tabs.update(${await meet.tabId()}, { active: true }).then(() => true)`);
export const presentedAt = (meet) => waitFor(() => meet.evalMain('window.__presentedAt'), 5000, 'Meet got the picture');

export const AFTER_SHARE = (hidden) => `While you were sharing your screen, ${hidden}. Share a tab instead — then only you see hints.`;

// Turns the assistant on (harness: by the menu's click) and waits for the normal window.
export async function turnOnWithWindow(b, meet) {
  await b.turnOn(meet);
  return waitWinMode(meet, 'normal');
}

export function noProblems(b) {
  assert.deepEqual(b.problems, []);
}
