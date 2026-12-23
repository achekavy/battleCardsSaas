// E2E harness: Chrome for Testing with the plugin loaded, fake Meet and demo pages, helpers.
// Modeled on apps/experiments/0001-hint-window/dev/smoke-test.mjs. API: see "Task 2" in
// docs/design/01-hint-display.md and the README. Plain Node, no dependencies.
//
// Branded Google Chrome ignores --load-extension, so only Chrome for Testing works.
// By default outgoing network is blocked; page requests are answered from local files:
//   https://meet.google.com/*       -> fake-meet.html
//   https://demo.bc-hints.test/*    -> demo-tab.html

import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(here, '../..');
const EXT = path.join(ROOT, 'extension');
const CHROME_DIR = 'Google Chrome for Testing';
const MANIFEST = JSON.parse(readFileSync(path.join(EXT, 'manifest.json'), 'utf8'));

const PAGES = {
  'https://meet.google.com/': readFileSync(path.join(here, 'fake-meet.html'), 'utf8'),
  'https://demo.bc-hints.test/': readFileSync(path.join(here, 'demo-tab.html'), 'utf8'),
};

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// Finding Chrome
// ---------------------------------------------------------------------------
function findInCache(dir, depth = 0, found = []) {
  if (depth > 8 || !existsSync(dir)) return found;
  for (const name of readdirSync(dir)) {
    const p = path.join(dir, name);
    const st = statSync(p);
    if (st.isFile() && name === CHROME_DIR) found.push(p);
    else if (st.isDirectory()) findInCache(p, depth + 1, found);
  }
  return found;
}

// Version from a cache path like .../mac_arm-158.0.8127.88/..., as numbers; [] if none.
const versionOf = (p) => (p.match(/(\d+)\.(\d+)\.(\d+)\.(\d+)/) || []).slice(1).map(Number);
const newerFirst = (a, b) => {
  const [va, vb] = [versionOf(a), versionOf(b)];
  for (let i = 0; i < 4; i++) if ((vb[i] ?? -1) !== (va[i] ?? -1)) return (vb[i] ?? -1) - (va[i] ?? -1);
  return 0;
};

// CHROME_PATH if set (must exist), otherwise the newest Chrome for Testing in .cache/chrome.
export function findChrome() {
  const fromEnv = process.env.CHROME_PATH;
  if (fromEnv) {
    if (!existsSync(fromEnv)) throw new Error(`CHROME_PATH does not exist: ${fromEnv}. Unset it to use .cache/chrome, or run npm run setup:chrome`);
    return fromEnv;
  }
  const found = findInCache(path.join(ROOT, '.cache', 'chrome')).sort(newerFirst);
  if (!found.length) throw new Error('Chrome for Testing not found: run npm run setup:chrome (or set CHROME_PATH)');
  return found[0];
}

// ---------------------------------------------------------------------------
// Browser + CDP plumbing. Also used by tools/make-icons.mjs (with loadExtension: false).
// ---------------------------------------------------------------------------
export async function startBrowser({ loadExtension = true, extensionPath = EXT, headless = true, offline = true, flags = [] } = {}) {
  const chromePath = findChrome();
  const profile = mkdtempSync(path.join(tmpdir(), 'bc-hints-profile-'));
  const chrome = spawn(
    chromePath,
    [
      ...(headless ? ['--headless=new'] : []),
      '--no-first-run',
      '--no-default-browser-check',
      '--use-mock-keychain',
      '--password-store=basic',
      `--user-data-dir=${profile}`,
      '--remote-debugging-port=0',
      ...(loadExtension ? [`--disable-extensions-except=${extensionPath}`, `--load-extension=${extensionPath}`] : []),
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-sync',
      '--no-pings',
      ...(offline ? ['--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE localhost'] : []),
      '--use-fake-device-for-media-stream',
      ...flags,
      ...(headless ? ['--window-size=1400,900'] : []),
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] }
  );
  let closing = false;
  let stderrTail = '';
  chrome.stderr.on('data', (d) => {
    stderrTail = (stderrTail + d).slice(-4000);
  });
  chrome.on('exit', (code, signal) => {
    if (!closing) console.error(`[chrome exited: code=${code} signal=${signal}]\n${stderrTail.split('\n').slice(-15).join('\n')}`);
  });
  let ws = null;
  async function close() {
    closing = true;
    try {
      ws?.close();
    } catch (_) {
      /* ignore */
    }
    chrome.kill('SIGTERM');
    await sleep(600);
    chrome.kill('SIGKILL');
    try {
      rmSync(profile, { recursive: true, force: true });
    } catch (_) {
      /* ignore */
    }
  }

  try {
    const wsUrl = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Chrome did not start (is the agent sandbox blocking it?):\n${stderrTail.slice(-3000)}`)), 25000);
      chrome.once('error', (e) => {
        clearTimeout(timer);
        reject(new Error(`cannot start Chrome (${chromePath}): ${e.message}`));
      });
      chrome.once('exit', () => {
        clearTimeout(timer);
        reject(new Error(`Chrome exited at start:\n${stderrTail.slice(-3000)}`));
      });
      chrome.stderr.on('data', () => {
        const m = stderrTail.match(/DevTools listening on (ws:\/\/\S+)/);
        if (m) {
          clearTimeout(timer);
          resolve(m[1]);
        }
      });
    });
    ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      ws.onopen = resolve;
      ws.onerror = () => reject(new Error(`cannot connect to Chrome DevTools at ${wsUrl}`));
    });
  } catch (e) {
    await close();
    throw e;
  }
  let nextId = 0;
  const pending = new Map();
  const listeners = new Set();
  ws.onclose = () => {
    for (const { reject } of pending.values()) reject(new Error('CDP connection closed'));
    pending.clear();
  };
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(JSON.stringify(msg.error)));
      else resolve(msg.result);
    } else {
      for (const fn of [...listeners]) fn(msg);
    }
  };
  const send = (method, params = {}, sessionId) => {
    // A closed socket drops data silently: fail at once instead of waiting forever.
    if (ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error(`CDP connection closed (${method})`));
    const id = ++nextId;
    const p = new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
    ws.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }));
    return p;
  };
  const onEvent = (fn) => {
    listeners.add(fn);
    return () => listeners.delete(fn);
  };
  // Resolves with the params of the next event `method` in `sessionId`; register before the action.
  const once = (sessionId, method, timeoutMs = 10000) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        off();
        reject(new Error(`timeout waiting for ${method}`));
      }, timeoutMs);
      const off = onEvent((m) => {
        if (m.method === method && m.sessionId === sessionId) {
          clearTimeout(timer);
          off();
          resolve(m.params);
        }
      });
    });
  const evalIn = async (sessionId, expression, { contextId, userGesture } = {}) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: !!userGesture, ...(contextId ? { contextId } : {}) }, sessionId);
    if (r.exceptionDetails) throw new Error(`evaluate failed: ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}`);
    return r.result.value;
  };

  return { send, onEvent, once, evalIn, close };
}

// ---------------------------------------------------------------------------
// launch(): browser with the plugin, plus the helpers the next tasks use.
// ---------------------------------------------------------------------------
const PICKER_FLAGS = {
  screen: ['--use-fake-ui-for-media-stream', '--auto-select-desktop-capture-source=Entire screen'],
  tab: ['--auto-select-tab-capture-source-by-title=BC Demo Tab'],
};

// fakeMediaUi: microphone and camera allowed without a prompt, for pages that open a microphone (the hidden page).
// audio: recording on (PRD 2): Chrome's fake microphone stands in for the sound; without it the recording stays off.
export async function launch({ picker = null, fakeMediaUi = false, audio = false } = {}) {
  const flags = [
    ...(PICKER_FLAGS[picker] || []),
    ...(fakeMediaUi || audio ? ['--use-fake-ui-for-media-stream'] : []),
    ...(audio ? ['--use-fake-device-for-media-stream'] : []),
  ];
  const br = await startBrowser({ flags });
  try {
    return await withPlugin(br, { audio });
  } catch (e) {
    await br.close(); // otherwise Chrome keeps running and node --test never exits
    throw e;
  }
}

async function withPlugin(br, { audio }) {
  const { send, evalIn } = br;

  // Errors and exceptions in plugin contexts (service worker, plugin pages, isolated and page-world plugin code).
  const problems = [];
  const sessions = new Map(); // sessionId -> { kind: 'plugin' | 'page', iso: Map<contextId, frameId> }
  let extId = null;
  const fromPlugin = (stack) => !!extId && (stack?.callFrames || []).some((f) => String(f.url).startsWith(`chrome-extension://${extId}/`));
  br.onEvent((msg) => {
    const s = sessions.get(msg.sessionId);
    if (!s) return;
    const p = msg.params || {};
    if (msg.method === 'Runtime.executionContextCreated') {
      const c = p.context;
      if (c.auxData?.type === 'isolated' && c.name === MANIFEST.name) s.iso.set(c.id, c.auxData.frameId);
    } else if (msg.method === 'Runtime.executionContextDestroyed') {
      s.iso.delete(p.executionContextId);
    } else if (msg.method === 'Runtime.executionContextsCleared') {
      s.iso.clear();
    } else if (msg.method === 'Runtime.exceptionThrown') {
      const d = p.exceptionDetails;
      const mine = s.kind === 'plugin' || s.iso.has(d.executionContextId) || String(d.url).startsWith(`chrome-extension://${extId}/`) || fromPlugin(d.stackTrace);
      if (mine) problems.push(`exception: ${d.text} ${d.exception?.description || ''}`.trim());
    } else if (msg.method === 'Runtime.consoleAPICalled' && (p.type === 'error' || p.type === 'warning')) {
      const mine = s.kind === 'plugin' || s.iso.has(p.executionContextId) || fromPlugin(p.stackTrace);
      if (mine) problems.push(`console.${p.type}: ${p.args.map((a) => a.value ?? a.description ?? '').join(' ')}`);
    }
  });
  const attached = new Set(); // targetIds with a session of ours
  const targetSessions = new Map(); // targetId -> Promise<sessionId>: the listener and evalSW may attach at once
  const attach = (targetId, kind) => {
    attached.add(targetId);
    const p = (async () => {
      const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
      sessions.set(sessionId, { kind, iso: new Map() });
      await send('Runtime.enable', {}, sessionId);
      return sessionId;
    })();
    targetSessions.set(targetId, p);
    p.catch(() => targetSessions.delete(targetId));
    return p;
  };
  // Also watch targets the harness did not open: plugin pages the plugin opens itself (e.g. the
  // welcome tab), a restarted service worker, and out-of-process frames of Meet (main-world.js runs there).
  br.onEvent((msg) => {
    if ((msg.method === 'Target.targetCreated' || msg.method === 'Target.targetInfoChanged') && !msg.sessionId) {
      const t = msg.params.targetInfo;
      if (extId && t.url.startsWith(`chrome-extension://${extId}/`) && !attached.has(t.targetId)) attach(t.targetId, 'plugin').catch(() => {});
    } else if (msg.method === 'Target.attachedToTarget' && sessions.get(msg.sessionId)?.kind === 'page') {
      const child = msg.params.sessionId;
      sessions.set(child, { kind: 'page', iso: new Map() });
      send('Runtime.enable', {}, child).catch(() => {});
    }
  });

  // Like a manager in a real call: camera and microphone allowed for Meet. Without it the fake call
  // gets no media, Chrome hides local addresses, and the loopback connection never connects.
  await send('Browser.grantPermissions', { origin: 'https://meet.google.com', permissions: ['audioCapture', 'videoCapture'] });
  await send('Target.setDiscoverTargets', { discover: true });
  let sw = null;
  for (let i = 0; i < 60 && !sw; i++) {
    const { targetInfos } = await send('Target.getTargets');
    sw = targetInfos.find((t) => t.type === 'service_worker' && t.url.endsWith('/background/sw.js'));
    if (!sw) await sleep(250);
  }
  if (!sw) throw new Error('extension service worker not found (the plugin did not load: check manifest.json)');
  extId = new URL(sw.url).host;
  await attach(sw.targetId, 'plugin');
  // Plugin pages that were already open before extId was known (e.g. opened on install).
  for (const t of (await send('Target.getTargets')).targetInfos) {
    if (t.url.startsWith(`chrome-extension://${extId}/`) && !attached.has(t.targetId)) await attach(t.targetId, 'plugin').catch(() => {});
  }

  // The running service worker. After stopServiceWorker() the old session is dead: Chrome starts a new
  // worker (a new target) on the next event for the plugin, e.g. a message from the hidden page.
  async function serviceWorkerTarget() {
    for (let i = 0; i < 100; i++) {
      const { targetInfos } = await send('Target.getTargets');
      const target = targetInfos.find((t) => t.type === 'service_worker' && t.url.endsWith('/background/sw.js'));
      if (target) return { target, sessionId: await (targetSessions.get(target.targetId) ?? attach(target.targetId, 'plugin')) };
      await sleep(100);
    }
    throw new Error('extension service worker is not running (nothing woke it up after stopServiceWorker?)');
  }
  const evalSW = async (expr) => evalIn((await serviceWorkerTarget()).sessionId, expr);
  // Stops the plugin's service worker like Chrome does when it idles (CDP ServiceWorker.stopAllWorkers;
  // chrome.runtime.reload() would also reset the session). Resolves once the old worker target is gone;
  // a new one may already be starting if the plugin got an event meanwhile.
  const stopServiceWorker = async () => {
    const { target: old } = await serviceWorkerTarget();
    let stopped = false;
    for (const [sessionId, info] of [...sessions].reverse()) {
      if (info.kind !== 'page') continue;
      try {
        await send('ServiceWorker.enable', {}, sessionId);
        await send('ServiceWorker.stopAllWorkers', {}, sessionId);
        stopped = true;
        break;
      } catch {
        // a page that is already closed: try another one
      }
    }
    if (!stopped) throw new Error('no open page to stop the service worker from');
    for (let i = 0; i < 80; i++) {
      const { targetInfos } = await send('Target.getTargets');
      if (!targetInfos.some((t) => t.targetId === old.targetId)) return;
      await sleep(100);
    }
    throw new Error('extension service worker did not stop');
  };
  // Recording stays off unless the test asked for it: PRD 1 checks turn on without a key and without sound.
  await evalSW(`chrome.storage.local.set({ devAudioOff: ${audio ? 'false' : 'true'} })`);

  // Opens a page whose requests are answered from PAGES; resolves after the load event.
  async function openPage(url, kind) {
    const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
    const sessionId = await attach(targetId, kind);
    br.onEvent(async (msg) => {
      if (msg.method !== 'Fetch.requestPaused' || msg.sessionId !== sessionId) return;
      const key = Object.keys(PAGES).find((k) => msg.params.request.url.startsWith(k));
      if (key) {
        await send(
          'Fetch.fulfillRequest',
          {
            requestId: msg.params.requestId,
            responseCode: 200,
            responseHeaders: [{ name: 'Content-Type', value: 'text/html; charset=utf-8' }],
            body: Buffer.from(PAGES[key]).toString('base64'),
          },
          sessionId
        ).catch(() => {});
      } else {
        await send('Fetch.failRequest', { requestId: msg.params.requestId, errorReason: 'NameNotResolved' }, sessionId).catch(() => {});
      }
    });
    await send('Fetch.enable', { patterns: [{ urlPattern: 'https://*/*', requestStage: 'Request' }] }, sessionId);
    await send('Page.enable', {}, sessionId);
    // Out-of-process frames become child sessions (handled above): their plugin errors count too.
    await send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, sessionId);
    const loaded = br.once(sessionId, 'Page.loadEventFired', 15000);
    await send('Page.navigate', { url }, sessionId);
    await loaded;
    await send('Page.bringToFront', {}, sessionId);
    return { targetId, sessionId };
  }

  let meetCounter = 0;
  async function openMeet() {
    const n = ++meetCounter;
    const { targetId, sessionId } = await openPage(`https://meet.google.com/abc-defg-hij#t=${n}`, 'page');
    return makeMeet(targetId, sessionId, n);
  }

  async function openDemo() {
    const { targetId, sessionId } = await openPage('https://demo.bc-hints.test/', 'page');
    return {
      targetId,
      sessionId,
      eval: (expr) => evalIn(sessionId, expr),
    };
  }

  async function openExtPage(page, { newWindow = false } = {}) {
    const { targetId } = await send('Target.createTarget', { url: 'about:blank', newWindow });
    const sessionId = await attach(targetId, 'plugin');
    await send('Page.enable', {}, sessionId);
    const loaded = br.once(sessionId, 'Page.loadEventFired', 15000);
    await send('Page.navigate', { url: `chrome-extension://${extId}/${page}` }, sessionId);
    await loaded;
    return {
      targetId,
      sessionId,
      eval: (expr, { userGesture = false } = {}) => evalIn(sessionId, expr, { userGesture }),
      close: () => send('Target.closeTarget', { targetId }).catch(() => {}),
    };
  }

  // Helpers bound to one fake Meet tab.
  function makeMeet(targetId, sessionId, n) {
    const s = sessions.get(sessionId);
    async function isoContext(timeoutMs = 5000) {
      const t0 = Date.now();
      for (;;) {
        const { frameTree } = await send('Page.getFrameTree', {}, sessionId);
        for (const [id, frameId] of s.iso) if (frameId === frameTree.frame.id) return id;
        if (Date.now() - t0 > timeoutMs) throw new Error(`plugin world "${MANIFEST.name}" not found in the Meet tab (content scripts did not run)`);
        await sleep(100);
      }
    }
    const evalMain = (expr) => evalIn(sessionId, expr);
    const evalIso = async (expr, { userGesture = false } = {}) => evalIn(sessionId, expr, { contextId: await isoContext(), userGesture });
    const tabId = async () => {
      const id = await evalSW(`chrome.tabs.query({}).then((tabs) => tabs.find((t) => (t.url || '').endsWith('#t=${n}'))?.id ?? null)`);
      if (id == null) throw new Error(`tab #t=${n} not found`);
      return id;
    };
    async function click({ x, y }) {
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y }, sessionId);
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 }, sessionId);
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 }, sessionId);
    }
    // Centre of a visible element of the Meet page (by CSS selector), scrolled into view.
    // Throws if the element is absent or something else (e.g. our panel) covers its centre.
    async function centerOf(selector) {
      const pos = await evalMain(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el || !el.getClientRects().length) return { error: 'not visible' };
        el.scrollIntoView({ block: 'center', inline: 'center' });
        const r = el.getBoundingClientRect();
        const x = r.x + r.width / 2, y = r.y + r.height / 2;
        const hit = document.elementFromPoint(x, y);
        if (!hit || !el.contains(hit)) return { error: 'covered by ' + (hit ? hit.tagName.toLowerCase() + (hit.id ? '#' + hit.id : '') : 'nothing') };
        return { x, y };
      })()`);
      if (pos.error) throw new Error(`element ${pos.error}: ${selector}`);
      return pos;
    }
    const clickSelector = async (selector) => click(await centerOf(selector));

    // Runs in the plugin world: the panel's shadow root may be open or closed.
    const PANEL_JS = `(() => {
      const host = document.getElementById('bc-assistant-panel');
      if (!host) return null;
      const root = (chrome.dom && chrome.dom.openOrClosedShadowRoot(host)) || host.shadowRoot || host;
      const shown = getComputedStyle(host).display !== 'none' && host.getClientRects().length > 0;
      const squash = (s) => s.replace(/\\s+/g, ' ').trim();
      // Text nodes only, without <style>/<script>/<template> contents.
      const parts = [];
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        if (!n.parentElement?.closest('style, script, template')) parts.push(n.nodeValue);
      }
      const buttons = [...root.querySelectorAll('button')].filter((b) => b.getClientRects().length).map((b) => {
        const r = b.getBoundingClientRect();
        return { label: squash(b.textContent), x: r.x + r.width / 2, y: r.y + r.height / 2 };
      });
      return { visible: shown, kind: host.dataset.kind ?? null, text: squash(parts.join(' ')), buttons };
    })()`;
    async function panelRaw() {
      return evalIso(PANEL_JS);
    }
    async function panel() {
      const p = await panelRaw();
      if (!p) return { visible: false, kind: null, text: '', buttons: [] };
      return { visible: p.visible, kind: p.kind, text: p.text, buttons: p.buttons.map((b) => b.label) };
    }
    async function clickPanelButton(label) {
      const p = await panelRaw();
      const btn = p?.buttons.find((b) => b.label === label);
      if (!btn) throw new Error(`panel button not found: ${label} (have: ${(p?.buttons || []).map((b) => b.label).join(', ') || 'no panel'})`);
      await click(btn);
    }
    // The Document Picture-in-Picture window of this tab (ours or Meet's).
    async function pip() {
      return evalMain(`(() => {
        const w = documentPictureInPicture.window;
        if (!w) return { open: false, ours: false, mode: null, text: null };
        return { open: true, ours: w.document.documentElement.hasAttribute('data-bc-hints'), mode: w.document.body.dataset.mode ?? null, text: w.document.body.innerText };
      })()`);
    }
    async function reload() {
      const loaded = br.once(sessionId, 'Page.loadEventFired', 15000);
      await send('Page.reload', {}, sessionId);
      await loaded;
      await isoContext();
    }
    return { targetId, sessionId, evalMain, evalIso, tabId, click, clickSelector, clickPanelButton, pip, panel, reload };
  }

  // Same as the icon menu: from a plugin page in a separate window, with a user gesture, send session/turn-on.
  // Throws if the message fails or the tab refuses ({ok: false}); then waits for OUR window (not Meet's).
  async function turnOn(meet) {
    const tabId = await meet.tabId();
    const ext = await openExtPage('pages/popup.html', { newWindow: true });
    let res;
    try {
      res = await ext.eval(
        `chrome.tabs.sendMessage(${tabId}, { to: 'page', type: 'session/turn-on', payload: {} }, { frameId: 0 })
          .then((response) => ({ response: response ?? null }), (e) => ({ error: String(e && e.message || e) }))`,
        { userGesture: true }
      );
    } finally {
      await ext.close();
    }
    if (res.error) throw new Error(`session/turn-on failed: ${res.error}`);
    if (!res.response?.ok) throw new Error(`session/turn-on refused: ${JSON.stringify(res.response)}`);
    for (let i = 0; i < 10; i++) {
      const p = await meet.pip();
      if (p.open && p.ours) return 'gesture';
      await sleep(100);
    }
    await meet.clickPanelButton('Show hints');
    return 'offer-click';
  }

  return {
    extId,
    problems,
    cdp: br.send, // raw CDP: browser-level commands such as Browser.setDownloadBehavior
    evalSW,
    stopServiceWorker,
    openMeet,
    openDemo,
    openExtPage,
    turnOn,
    setTestMode: (on) => evalSW(`chrome.storage.local.set({ testMode: ${on ? 'true' : 'false'} })`),
    diagLog: () => evalSW(`chrome.storage.local.get('diagLog').then((r) => r.diagLog || [])`),
    close: br.close,
  };
}
