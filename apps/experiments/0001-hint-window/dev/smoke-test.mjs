// Smoke test of the spike extension against a fake Meet page, in headless Chrome for Testing.
// It catches broken wiring before a real test call; it does NOT replace the call
// (no real Meet, no real screens, no phone).
//
// Usage: node dev/smoke-test.mjs "/path/to/Google Chrome for Testing"
// Branded Google Chrome ignores --load-extension, so use Chrome for Testing or Chromium.
// All outgoing network is blocked; page requests are answered with local files:
//   https://meet.google.com/*    -> dev/fake-meet.html
//   https://demo.bc-spike.test/* -> dev/demo-tab.html
// Two browser runs: one where the share picker auto-selects the entire screen,
// one where it auto-selects the demo tab.

import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const EXT = path.resolve(here, '..');
const CHROME = process.argv[2] || process.env.CHROME_PATH;
if (!CHROME) {
  console.error('Pass the Chrome for Testing binary path as the first argument.');
  process.exit(2);
}
const PAGES = {
  'https://meet.google.com/': readFileSync(path.join(here, 'fake-meet.html'), 'utf8'),
  'https://demo.bc-spike.test/': readFileSync(path.join(here, 'demo-tab.html'), 'utf8'),
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${String(detail).slice(0, 260)}` : ''}`);
}
function info(name, detail = '') {
  console.log(`INFO  ${name}${detail ? `  — ${String(detail).slice(0, 260)}` : ''}`);
}

// ---------------------------------------------------------------------------
// Browser + CDP plumbing
// ---------------------------------------------------------------------------
async function launch(pickerFlags) {
  const profile = mkdtempSync(path.join(tmpdir(), 'bc-spike-profile-'));
  const chrome = spawn(
    CHROME,
    [
      '--headless=new',
      '--no-first-run',
      '--no-default-browser-check',
      '--use-mock-keychain',
      '--password-store=basic',
      `--user-data-dir=${profile}`,
      '--remote-debugging-port=0',
      `--disable-extensions-except=${EXT}`,
      `--load-extension=${EXT}`,
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-sync',
      '--no-pings',
      '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE localhost',
      '--use-fake-device-for-media-stream',
      ...pickerFlags,
      '--window-size=1400,900',
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] }
  );
  let stderrTail = '';
  chrome.stderr.on('data', (d) => {
    stderrTail = (stderrTail + d).slice(-4000);
  });
  chrome.on('exit', (code, signal) => {
    if (!closing) console.log(`      [chrome exited: code=${code} signal=${signal}]\n${stderrTail.split('\n').slice(-15).join('\n')}`);
  });
  let closing = false;
  const wsUrl = await new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => {
      chrome.kill('SIGKILL');
      reject(new Error(`Chrome did not start:\n${buf.slice(-3000)}`));
    }, 25000);
    chrome.stderr.on('data', (d) => {
      buf += d;
      const m = buf.match(/DevTools listening on (ws:\/\/\S+)/);
      if (m) {
        clearTimeout(timer);
        resolve(m[1]);
      }
    });
  });

  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  let nextId = 0;
  const pending = new Map();
  const listeners = [];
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
      for (const fn of listeners) fn(msg);
    }
  };
  const send = (method, params = {}, sessionId) => {
    const id = ++nextId;
    ws.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }));
    return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
  };

  const problems = [];
  listeners.push((msg) => {
    if (msg.method === 'Runtime.exceptionThrown') {
      const d = msg.params.exceptionDetails;
      problems.push(`exception: ${d.text} ${d.exception?.description || ''}`.trim());
    }
    if (msg.method === 'Runtime.consoleAPICalled' && (msg.params.type === 'error' || msg.params.type === 'warning')) {
      problems.push(`console.${msg.params.type}: ${msg.params.args.map((a) => a.value ?? a.description ?? '').join(' ')}`);
    }
  });

  await send('Target.setDiscoverTargets', { discover: true });
  let sw = null;
  for (let i = 0; i < 60 && !sw; i++) {
    const { targetInfos } = await send('Target.getTargets');
    sw = targetInfos.find((t) => t.type === 'service_worker' && t.url.endsWith('/src/background.js'));
    if (!sw) await sleep(250);
  }
  if (!sw) throw new Error('extension service worker not found');
  const { sessionId: swS } = await send('Target.attachToTarget', { targetId: sw.targetId, flatten: true });
  await send('Runtime.enable', {}, swS);

  const evalIn = async (sessionId, expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
    if (r.exceptionDetails) throw new Error(`evaluate failed: ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}`);
    return r.result.value;
  };

  // Opens a page whose requests are answered from PAGES.
  async function openPage(url) {
    const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    listeners.push(async (msg) => {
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
    await send('Runtime.enable', {}, sessionId);
    await send('Page.enable', {}, sessionId);
    await send('Page.navigate', { url }, sessionId);
    return { targetId, sessionId };
  }

  async function close() {
    closing = true;
    try {
      ws.close();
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

  return { send, sw, swS, evalIn, openPage, close, problems, extId: new URL(sw.url).host };
}

// Helpers bound to one fake Meet page.
function meetHelpers(b, pS) {
  const evalPage = (expr) => b.evalIn(pS, expr);
  const evalSW = (expr) => b.evalIn(b.swS, expr);
  const getLog = () => evalSW(`chrome.storage.local.get('log').then((r) => r.log || [])`);
  const has = (log, type, pred = () => true) => log.some((e) => e.type === type && pred(e.data || {}));
  async function waitFor(types, timeoutMs = 6000, since = 0) {
    const t0 = Date.now();
    let log = await getLog();
    while (Date.now() - t0 < timeoutMs && !log.some((e) => types.includes(e.type) && e.t >= since)) {
      await sleep(250);
      log = await getLog();
    }
    return log;
  }
  const last = (log, type) => [...log].reverse().find((e) => e.type === type);
  async function clickAt(x, y) {
    await b.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y }, pS);
    await b.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 }, pS);
    await b.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 }, pS);
  }
  async function clickChip(label) {
    const pos = await evalPage(`(() => {
      const root = document.getElementById('bc-spike-0001-host')?.shadowRoot;
      if (!root) return null;
      const btn = [...root.querySelectorAll('button')].find((x) => x.textContent === ${JSON.stringify(label)} && x.getClientRects().length);
      if (!btn) return null;
      const r = btn.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    })()`);
    if (!pos) return false;
    await clickAt(pos.x, pos.y);
    return true;
  }
  async function clickPage(id) {
    const pos = await evalPage(`(() => {
      const r = document.getElementById(${JSON.stringify(id)}).getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    })()`);
    await clickAt(pos.x, pos.y);
  }
  const pipText = () =>
    evalPage(`(() => { const w = documentPictureInPicture.window; return w ? (w.document.body.className + '|' + w.document.body.innerText) : null; })()`);
  const pipIsOurs = () =>
    evalPage(`(() => { const w = documentPictureInPicture.window; return w ? w.document.documentElement.hasAttribute('data-bc-spike') : null; })()`);
  const setSettings = (patch) =>
    evalSW(`chrome.storage.local.get('settings').then(({settings}) => chrome.storage.local.set({ settings: { ...settings, ...${JSON.stringify(patch)} } }))`);
  return { evalPage, evalSW, getLog, has, last, waitFor, clickChip, clickPage, pipText, pipIsOurs, setSettings };
}

// ---------------------------------------------------------------------------
// Run 1: entire-screen share and everything else
// ---------------------------------------------------------------------------
async function runScreen() {
  console.log('\n=== Run 1: picker auto-selects the entire screen ===');
  const b = await launch(['--use-fake-ui-for-media-stream', '--auto-select-desktop-capture-source=Entire screen']);
  try {
    await sleep(800);
    const { targetInfos } = await b.send('Target.getTargets');
    check('checklist opens after install', targetInfos.some((t) => t.url.endsWith('/src/checklist.html')));

    const { sessionId: pS } = await b.openPage('https://meet.google.com/abc-defg-hij');
    await b.send('Page.bringToFront', {}, pS);
    await sleep(3500);
    const h = meetHelpers(b, pS);

    let log = await h.getLog();
    for (let i = 0; i < 20 && !h.has(log, 'main:pc-state', (d) => d.connected > 0); i++) {
      await sleep(300);
      log = await h.getLog();
    }
    check(
      'MAIN-world hooks ready (top frame)',
      h.has(log, 'main:main-ready', (d) => d.frame === 'top' && d.hooks?.gdm && d.hooks?.autopip && d.hooks?.dpp && d.hooks?.pc),
      JSON.stringify(h.last(log, 'main:main-ready')?.data)
    );
    check('Meet auto-PiP handler intercepted', h.has(log, 'main:meet-autopip-handler', (d) => d.registered));
    check('peer connections seen', h.has(log, 'main:pc-state', (d) => d.connected > 0), JSON.stringify(h.last(log, 'main:pc-state')?.data));
    check('in-call detected', h.has(log, 'in-call'));
    check('enable prompt shown on joining', h.has(log, 'prompt-shown'));
    const chipStatus = await h.evalPage(`document.getElementById('bc-spike-0001-host')?.shadowRoot.querySelector('.status')?.textContent`);
    check('chip says tracking ok', /tracking: ok/.test(chipStatus || ''), chipStatus);

    // Enable from the in-page prompt -> our window opens
    check('prompt has an Enable button', await h.clickChip('Enable'));
    await sleep(1500);
    log = await h.getLog();
    check('hint window opened from in-page click', h.last(log, 'pip-opened'), JSON.stringify(h.last(log, 'pip-opened')?.data || h.last(log, 'pip-open-failed')?.data));
    const tc = h.last(log, 'tabcapture-from-page')?.data;
    check('tab capture from in-page click is refused (expected)', tc && tc.ok === false, tc?.error);

    // Cards
    await h.evalSW(`sendCards(['optimove-price'], 0, 'smoke')`);
    await sleep(800);
    let text = await h.pipText();
    check('card rendered in hint window', /Optimove/.test(text || ''), (text || '').replace(/\n/g, ' ').slice(0, 120));
    await h.evalSW(`sendCards(['mindbox-price', 'smartico-feature'], 0, 'smoke')`);
    await sleep(800);
    const expanded = await h.evalPage(`documentPictureInPicture.window?.document.querySelectorAll('.card').length`);
    const rows = await h.evalPage(`documentPictureInPicture.window?.document.querySelectorAll('.row').length`);
    check('max two cards expanded, the oldest collapsed', expanded === 2 && rows === 1, `expanded=${expanded} rows=${rows}`);
    await h.evalSW(`sendCards(['optimove-price'], 0, 'smoke')`);
    await sleep(600);
    const total = await h.evalPage(`documentPictureInPicture.window?.document.querySelectorAll('.card, .row').length`);
    check('duplicate card is not added twice', total === 3, `cards+rows=${total}`);
    log = await h.getLog();
    check('card latency logged', h.has(log, 'card-shown', (d) => typeof d.latencyMs === 'number'), JSON.stringify(h.last(log, 'card-shown')?.data));

    // Entire-screen share
    let t0 = Date.now();
    await h.clickPage('presentScreen');
    log = await h.waitFor(['main:gdm-resolved', 'main:gdm-rejected'], 8000, t0);
    await sleep(1200);
    log = await h.getLog();
    const res = h.last(log, 'main:gdm-resolved');
    check('getDisplayMedia intercepted, surface known', res && res.data.surface, JSON.stringify(res?.data || h.last(log, 'main:gdm-rejected')?.data));
    check('window blanked while choosing', h.has(log, 'privacy-mode', (d) => d.from === 'normal' && d.to === 'blank'));
    if (res && res.data.surface === 'monitor') {
      check('screen share: window closed by privacy rule', h.has(log, 'pip-closed', (d) => String(d.byPlugin).startsWith('privacy')));
      const released = h.last(log, 'main:gdm-released');
      check('screen share: stream held until our window is closed', released && released.data.acked === true, JSON.stringify(released?.data));
      const chipHidden = await h.evalPage(`document.getElementById('bc-spike-0001-host').style.display`);
      check('screen share: in-page controls hidden too', chipHidden === 'none', `display=${chipHidden}`);
      await h.evalSW(`sendCards(['smartico-price'], 0, 'smoke')`);
      await sleep(500);
      check('card during screen share: window stays closed', (await h.pipText()) === null);
      check('opening the window during screen share is refused', !(await h.clickChip('Open hint window')) || (await h.pipText()) === null);
      await h.evalPage('stopPresent()');
      await sleep(1500);
      log = await h.getLog();
      const offer = h.last(log, 'restore-offered')?.data;
      check('after screen share: restore offered with hidden count', offer && offer.unsafe && offer.hidden >= 1, JSON.stringify(offer));
      check('restore button present', await h.clickChip('Show hint window'));
      await sleep(1200);
      text = await h.pipText();
      check('restore shows the window with the hidden card', /Smartico/.test(text || ''), (text || '').replace(/\n/g, ' ').slice(0, 100));
    } else {
      info('entire-screen share could not be emulated', JSON.stringify(res?.data || {}));
      await h.evalPage('stopPresent()');
      await sleep(800);
    }

    // Meet opens its own window manually -> ours is replaced; then restore
    if (!(await h.pipIsOurs())) {
      await h.clickChip('Open hint window');
      await sleep(1000);
    }
    await h.clickPage('meetpip');
    await sleep(1500);
    log = await h.getLog();
    check('Meet manual PiP call logged', h.has(log, 'main:meet-pip-request'));
    check('our window closed when Meet opened its own', (await h.pipIsOurs()) === false, `now: ${await h.pipText()}`);
    check('Meet window detected', h.has(log, 'meet-pip-enter'));
    check('restore offered after replacement', await h.clickChip('Open hint window'));
    await sleep(1200);
    check('our window back, Meet window replaced', (await h.pipIsOurs()) === true);

    // Variant D: hint inside Meet's window
    await h.setSettings({ hintsInMeetPip: true });
    await sleep(400);
    await h.clickPage('meetpip');
    await sleep(1500);
    const panel = await h.evalPage(
      `(() => { const w = documentPictureInPicture.window; const host = w && w.document.getElementById('bc-spike-panel'); return host ? host.shadowRoot.textContent : null; })()`
    );
    check('variant D: hint panel inside Meet window', panel && panel.length > 10, (panel || '').slice(0, 80));
    await h.setSettings({ hintsInMeetPip: false });
    await sleep(300);
    await h.clickChip('Open hint window');
    await sleep(1000);

    // Variant B: block Meet auto-PiP registration
    await h.setSettings({ meetAutoPip: 'block' });
    await sleep(600);
    log = await h.getLog();
    check('variant B unregisters Meet auto-PiP', h.has(log, 'main:autopip-registration', (d) => d.mode === 'block' && !d.registered));
    await h.setSettings({ meetAutoPip: 'ours' });
    await sleep(600);
    log = await h.getLog();
    check('variant C registers our auto-PiP handler', h.has(log, 'main:autopip-registration', (d) => d.mode === 'ours' && d.registered));
    await h.setSettings({ meetAutoPip: 'leave' });
    await sleep(400);

    // Resize on click inside our window (user gesture in PiP)
    const pipTarget = (await b.send('Target.getTargets')).targetInfos.find((t) => t.type === 'page' && t.url === 'about:blank' && t.title === '');
    info('PiP target visible to CDP', pipTarget ? 'yes' : 'no');

    // Leaving the call turns the assistant off
    t0 = Date.now();
    await h.evalPage('leaveCall()');
    log = await h.waitFor(['left-call'], 12000, t0);
    await sleep(500);
    log = await h.getLog();
    info('leave detected after', `${(h.last(log, 'left-call')?.t || Date.now()) - t0} ms`);
    check('left call detected', h.has(log, 'left-call'));
    check('assistant turned off after leaving', h.has(log, 'assistant', (d) => d.on === false && d.source === 'left-call'));
    check('hint window closed after leaving', (await h.pipText()) === null);

    // Extension pages
    for (const page of ['src/popup.html', 'src/checklist.html']) {
      const { targetId } = await b.send('Target.createTarget', { url: `chrome-extension://${b.extId}/${page}` });
      const { sessionId } = await b.send('Target.attachToTarget', { targetId, flatten: true });
      await b.send('Runtime.enable', {}, sessionId);
      await sleep(1200);
      check(`${page} renders`, await b.evalIn(sessionId, `document.body && document.body.innerText.length > 50`));
      if (page.endsWith('checklist.html')) {
        const report = await b.evalIn(sessionId, 'buildReport()');
        check('report can be built', typeof report === 'string' && report.includes('## Журнал событий'), `${(report || '').length} chars`);
      }
    }
    if (process.env.DUMP_LOG) {
      for (const e of await h.getLog()) console.log(`  ${e.ctx} ${e.type} ${JSON.stringify(e.data).slice(0, 220)}`);
    }
  } finally {
    const relevant = b.problems.filter((p) => !/favicon|ERR_NAME_NOT_RESOLVED|Failed to load resource/.test(p));
    info(`console errors/exceptions in run 1: ${relevant.length}`);
    for (const p of relevant.slice(0, 20)) console.log(`      ${p}`);
    await b.close();
  }
}

// ---------------------------------------------------------------------------
// Run 2: tab share (the picker auto-selects the demo tab)
// ---------------------------------------------------------------------------
async function runTab() {
  console.log('\n=== Run 2: picker auto-selects the demo tab ===');
  const b = await launch(['--auto-select-tab-capture-source-by-title=BC Demo Tab']);
    await b.send('Browser.grantPermissions', { origin: 'https://meet.google.com', permissions: ['audioCapture', 'videoCapture'] });
  try {
    const demo = await b.openPage('https://demo.bc-spike.test/');
    const { sessionId: pS } = await b.openPage('https://meet.google.com/abc-defg-hij');
    await b.send('Page.bringToFront', {}, pS);
    await sleep(3500);
    const h = meetHelpers(b, pS);
    await h.clickChip('Enable');
    await sleep(1500);
    await h.evalSW(`sendCards(['optimove-price'], 0, 'smoke')`);
    await sleep(600);

    const t0 = Date.now();
    await h.clickPage('presentScreen');
    let log = await h.waitFor(['main:gdm-resolved', 'main:gdm-rejected'], 10000, t0);
    await sleep(800);
    log = await h.getLog();
    const res = h.last(log, 'main:gdm-resolved');
    if (res && res.data.surface === 'browser') {
      check('tab share: surface is "browser"', true, res.data.label);
      check('tab share: window blanked while choosing, then normal', h.has(log, 'privacy-mode', (d) => d.from === 'blank' && d.to === 'normal'));
      const text = await h.pipText();
      check('tab share: hint window stays open with its card', /Optimove/.test(text || '') && !String(text).startsWith('blank'), (text || '').replace(/\n/g, ' ').slice(0, 80));
      check('tab share: stream not held', h.last(log, 'main:gdm-released')?.data?.heldMs === 0);
      await h.evalSW(`sendCards(['mindbox-integrations'], 0, 'smoke')`);
      await sleep(600);
      check('tab share: new card shows during the share', /Mindbox/.test((await h.pipText()) || ''));
      await h.evalPage('stopPresent()');
      await sleep(800);
    } else {
      info('tab share could not be emulated', JSON.stringify(res?.data || h.last(log, 'main:gdm-rejected')?.data || {}));
    }

    // Variant C, informational: switch to the demo tab with our window closed
    await h.setSettings({ meetAutoPip: 'ours' });
    await h.clickChip('Close hint window');
    await sleep(800);
    await b.send('Target.activateTarget', { targetId: demo.targetId });
    await sleep(2500);
    log = await h.getLog();
    info(
      'auto-PiP on tab switch (headless may not emulate it)',
      JSON.stringify({
        visibility: h.last(log, 'meet-visibility')?.data,
        fired: h.last(log, 'main:autopip-fired')?.data,
        opened: h.last(log, 'main:ours-opened')?.data,
      })
    );
    if (process.env.DUMP_LOG) {
      for (const e of await h.getLog()) console.log(`  ${e.ctx} ${e.type} ${JSON.stringify(e.data).slice(0, 220)}`);
    }
  } finally {
    const relevant = b.problems.filter((p) => !/favicon|ERR_NAME_NOT_RESOLVED|Failed to load resource/.test(p));
    info(`console errors/exceptions in run 2: ${relevant.length}`);
    for (const p of relevant.slice(0, 20)) console.log(`      ${p}`);
    await b.close();
  }
}

try {
  await runScreen();
  await runTab();
} catch (e) {
  console.error('Smoke test crashed:', e);
  results.push({ name: 'crash', ok: false });
}
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
