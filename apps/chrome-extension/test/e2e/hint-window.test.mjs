// Task 7: hint-window.js in the plugin's world of the fake Meet tab, with the real Document Picture-in-Picture.
// The test creates the window itself (the controller does it from task 9 on) and records every callback.
import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { launch } from './harness.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, timeoutMs, what) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > timeoutMs) throw new Error(`timeout: ${what}`);
    await sleep(50);
  }
}

const WIRE = `(() => {
  const ev = [];
  const w = BC.hintWindow.create({
    onCollapse: (id) => ev.push(['collapse', id]),
    onExpand: (id) => ev.push(['expand', id]),
    onShowAll: () => ev.push(['showAll']),
    onTipDismiss: () => ev.push(['tipDismiss']),
    onClosed: (e) => ev.push(['closed', e]),
  });
  window.__hw = { w, ev };
})()`;

const card = (id, label, title, body) => ({ id, label, title, body });
const EXPANDED = [
  card('mindbox.price', 'Mindbox · Price', 'Cheaper per contact', 'Line one of the body.\nLine two of the body.'),
  card('optimove.feature', 'Optimove · Feature', 'Predictive AI', 'Our models work out of the box.'),
];
const ROWS = [
  card('smartico.price', 'Smartico · Price', 'Row title 1', 'b'),
  card('smartico.integrations', 'Smartico · Integrations', 'Row title 2', 'b'),
  card('smartico.feature', 'Smartico · Feature', 'Row title 3', 'b'),
  card('mindbox.integrations', 'Mindbox · Integrations', 'Row title 4', 'b'),
  card('mindbox.feature', 'Mindbox · Feature', 'Row title 5', 'b'),
];
// 2 expanded and 6 collapsed: the list shows 5 rows and "1 more" (card-list does the slicing).
const MODEL = { mode: 'normal', tip: true, expanded: EXPANDED, rows: ROWS, moreCount: 1, newestId: 'optimove.feature' };

describe('hint window', () => {
  let b;
  let meet;
  const events = () => meet.evalIso('window.__hw.ev');
  const hw = (expr, opts) => meet.evalIso(`window.__hw.w.${expr}`, opts);
  const openWithClick = () => hw('open()', { userGesture: true });
  // The PiP window's DOM, read from the page world (the DOM is shared between worlds).
  const inPip = (fnBody) =>
    meet.evalMain(`(() => { const w = documentPictureInPicture.window; const doc = w && w.document; ${fnBody} })()`);
  const clickInPip = (css) => inPip(`doc.querySelector(${JSON.stringify(css)}).click(); return true;`);
  const waitClosedEvent = () => waitFor(async () => (await events()).find((e) => e[0] === 'closed'), 3000, 'onClosed');

  before(async () => {
    b = await launch();
    meet = await b.openMeet();
  });
  after(async () => {
    if (b) await b.close();
  });
  beforeEach(async () => {
    // Close whatever window a previous test left, then start from a fresh hint window object.
    await meet.evalMain(`documentPictureInPicture.window && documentPictureInPicture.window.close()`);
    await waitFor(async () => !(await meet.pip()).open, 2000, 'no PiP window');
    await meet.evalIso(WIRE);
  });

  test('open() without a click fails quietly; with a click opens our 400x460 window', async () => {
    // Spy on requestWindow in the plugin's world only (its own wrapper of documentPictureInPicture).
    await meet.evalIso(`(() => {
      const dpip = documentPictureInPicture;
      const original = dpip.requestWindow.bind(dpip);
      window.__requested = [];
      dpip.requestWindow = (options) => {
        window.__requested.push(options);
        return original(options);
      };
    })()`);
    assert.equal(await hw('open()'), false);
    await meet.evalIso('window.__requested.length = 0'); // the failed attempt without a click
    assert.equal(await hw('isOpen()'), false);
    assert.equal((await meet.pip()).open, false);

    assert.equal(await openWithClick(), true);
    assert.equal(await hw('isOpen()'), true);
    const p = await meet.pip();
    assert.equal(p.open, true);
    assert.equal(p.ours, true);
    // Before the first render() the window is blank.
    assert.equal(p.mode, 'blank');
    assert.equal(p.text.trim(), '');
    assert.equal(await inPip(`return doc.title;`), 'BC hints');
    // Headless Chrome makes every PiP window 640x480 whatever is asked (Meet's 300x200 too),
    // so the size is checked on the request.
    assert.deepEqual(await meet.evalIso('window.__requested'), [
      { width: 400, height: 460, disallowReturnToOpener: true, preferInitialWindowPlacement: true },
    ]);
    // open() while open: still true, no second request.
    assert.equal(await openWithClick(), true);
    assert.equal(await meet.evalIso('window.__requested.length'), 1);
    assert.deepEqual(await events(), []);
    await meet.evalIso('delete documentPictureInPicture.requestWindow'); // back to the real method
  });

  test('render: header, tip, 2 full cards, 5 rows, "1 more", the newest has the stripe', async () => {
    assert.equal(await openWithClick(), true);
    await hw(`render(${JSON.stringify(MODEL)})`);
    const dom = await inPip(`
      const text = (e) => e && e.textContent;
      return {
        mode: doc.body.dataset.mode,
        header: text(doc.querySelector('.hdr')),
        dot: getComputedStyle(doc.querySelector('.dot')).backgroundColor,
        tip: text(doc.querySelector('.tip-text')),
        tipButton: text(doc.querySelector('.tip-ok')),
        cards: [...doc.querySelectorAll('.card')].map((c) => ({
          id: c.dataset.cardId,
          label: text(c.querySelector('.label')),
          title: text(c.querySelector('.title')),
          body: text(c.querySelector('.body')),
          close: c.querySelector('button.x').title,
          newest: c.hasAttribute('data-newest'),
          stripe: getComputedStyle(c).borderLeftColor,
          bg: getComputedStyle(c).backgroundColor,
          labelUpper: getComputedStyle(c.querySelector('.label')).textTransform,
        })),
        rows: [...doc.querySelectorAll('.row')].map((r) => ({
          id: r.dataset.cardId,
          text: r.textContent,
          oneLine: getComputedStyle(r).whiteSpace === 'nowrap' && getComputedStyle(r).textOverflow === 'ellipsis',
        })),
        more: text(doc.querySelector('.more')),
        windowBg: getComputedStyle(doc.body).backgroundColor,
      };
    `);
    assert.equal(dom.mode, 'normal');
    assert.equal(dom.header, 'Assistant is on');
    assert.equal(dom.dot, 'rgb(52, 168, 83)');
    assert.equal(dom.tip, 'Share a tab, not a window or your entire screen — then only you see hints and the live transcript.');
    assert.equal(dom.tipButton, 'Got it');
    assert.equal(dom.windowBg, 'rgb(29, 33, 39)');
    assert.equal(dom.cards.length, 2);
    for (const [i, c] of dom.cards.entries()) {
      const want = EXPANDED[i];
      assert.equal(c.id, want.id);
      assert.equal(c.label, want.label);
      assert.equal(c.title, want.title);
      assert.equal(c.body, want.body);
      assert.equal(c.close, 'Close');
      assert.equal(c.bg, 'rgb(254, 247, 224)');
      assert.equal(c.labelUpper, 'uppercase');
    }
    assert.deepEqual(
      dom.cards.map((c) => c.newest),
      [false, true]
    );
    assert.equal(dom.cards[1].stripe, 'rgb(26, 115, 232)');
    assert.notEqual(dom.cards[0].stripe, 'rgb(26, 115, 232)');
    assert.deepEqual(
      dom.rows.map((r) => r.text),
      ROWS.map((r) => `▸ ${r.label} — ${r.title}`)
    );
    assert.ok(dom.rows.every((r) => r.oneLine));
    assert.equal(dom.more, '1 more');
  });

  test('a long card body wraps instead of being cut', async () => {
    assert.equal(await openWithClick(), true);
    const long = Array.from({ length: 5 }, (_, i) => `Line ${i + 1} of a rather long card body that will wrap in a narrow window.`).join('\n');
    await hw(`render(${JSON.stringify({ ...MODEL, tip: false, expanded: [card('a.b', 'A · Price', 'T', long)], rows: [], moreCount: 0, newestId: 'a.b' })})`);
    const r = await inPip(`
      const body = doc.querySelector('.card .body');
      return { text: body.textContent, clipped: body.scrollHeight > body.clientHeight + 1 };
    `);
    assert.equal(r.text, long);
    assert.equal(r.clipped, false);
  });

  test('data is text, never markup', async () => {
    assert.equal(await openWithClick(), true);
    const evil = '<img src=x onerror="window.__pwned=1"><b>bold</b>';
    await hw(`render(${JSON.stringify({ ...MODEL, expanded: [card('x.y', evil, evil, evil)], rows: [card('y.z', evil, evil, 'b')], newestId: 'x.y' })})`);
    const r = await inPip(`return {
      title: doc.querySelector('.card .title').textContent,
      row: doc.querySelector('.row').textContent,
      injected: doc.querySelectorAll('img, b').length,
    };`);
    assert.equal(r.title, evil);
    assert.equal(r.row, `▸ ${evil} — ${evil}`);
    assert.equal(r.injected, 0);
  });

  test('clicks: ×, row, "N more", Got it', async () => {
    assert.equal(await openWithClick(), true);
    await hw(`render(${JSON.stringify(MODEL)})`);
    await clickInPip('.card[data-card-id="mindbox.price"] button.x');
    await clickInPip('.row[data-card-id="smartico.feature"]');
    await clickInPip('.more');
    await clickInPip('.tip-ok');
    assert.deepEqual(await events(), [['collapse', 'mindbox.price'], ['expand', 'smartico.feature'], ['showAll'], ['tipDismiss']]);
  });

  test('blank: grey, no text, no buttons; normal again after it', async () => {
    assert.equal(await openWithClick(), true);
    await hw(`render(${JSON.stringify(MODEL)})`);
    await hw(`render({ mode: 'blank' })`);
    const p = await meet.pip();
    assert.equal(p.mode, 'blank');
    assert.equal(p.text.trim(), '');
    const r = await inPip(`return { nodes: doc.body.childNodes.length, bg: getComputedStyle(doc.body).backgroundColor };`);
    assert.equal(r.nodes, 0);
    assert.equal(r.bg, 'rgb(74, 79, 87)');
    // An unknown mode is drawn blank too.
    await hw(`render({ ...${JSON.stringify(MODEL)}, mode: 'whatever' })`);
    assert.equal((await meet.pip()).mode, 'blank');
    await hw(`render(${JSON.stringify(MODEL)})`);
    assert.equal((await meet.pip()).mode, 'normal');
  });

  test('render() while closed is drawn when the window opens', async () => {
    await hw(`render(${JSON.stringify(MODEL)})`);
    assert.equal(await openWithClick(), true);
    const p = await meet.pip();
    assert.equal(p.mode, 'normal');
    assert.match(p.text, /Predictive AI/);
  });

  test('close(reason) -> onClosed({byUs: true, reason})', async () => {
    assert.equal(await openWithClick(), true);
    assert.equal(await hw('waitClosed(100)'), false);
    // The gate relies on waitClosed: it answers after the window's pagehide (onClosed), not at close(),
    // when only the window's closed flag is set and the window is still there.
    // isShown() stays true until then: the gate must not answer "nothing to close" for a closing window.
    const r = await meet.evalIso(`(() => {
      const w = window.__hw.w;
      w.close('test');
      const atClose = { open: w.isOpen(), shown: w.isShown() };
      return w.waitClosed(450).then((closed) => ({ atClose, closed, reported: window.__hw.ev.length, shown: w.isShown() }));
    })()`);
    assert.deepEqual(r, { atClose: { open: false, shown: true }, closed: true, reported: 1, shown: false });
    assert.equal(await hw('isOpen()'), false);
    await waitClosedEvent();
    assert.deepEqual(await events(), [['closed', { byUs: true, reason: 'test' }]]);
    assert.equal((await meet.pip()).open, false);
  });

  test('closed from outside (the window itself) -> onClosed({byUs: false})', async () => {
    assert.equal(await openWithClick(), true);
    await meet.evalMain('documentPictureInPicture.window.close()');
    await waitClosedEvent();
    assert.deepEqual(await events(), [['closed', { byUs: false, reason: null }]]);
    assert.equal(await hw('isOpen()'), false);
  });

  test("Meet's own window replaces ours -> onClosed({byUs: false})", async () => {
    assert.equal(await openWithClick(), true);
    await meet.clickSelector('#meetpip');
    await waitClosedEvent();
    assert.deepEqual(await events(), [['closed', { byUs: false, reason: null }]]);
    const p = await waitFor(async () => {
      const x = await meet.pip();
      return x.open && x; // Meet's window
    }, 2000, "Meet's window");
    assert.equal(p.ours, false);
    assert.equal(await hw('isOpen()'), false);
  });

  test('close() while opening closes the window right after it opens', async () => {
    const r = await meet.evalIso(
      `(() => {
        const w = window.__hw.w;
        const opened = w.open();
        const openingNow = w.isOpen();
        w.close('share');
        return Promise.all([opened, w.waitClosed(450)]).then(([opened, closed]) => ({ openingNow, opened, closed, after: w.isOpen() }));
      })()`,
      { userGesture: true }
    );
    assert.deepEqual(r, { openingNow: true, opened: false, closed: true, after: false });
    await waitClosedEvent();
    assert.deepEqual(await events(), [['closed', { byUs: true, reason: 'share' }]]);
    assert.equal((await meet.pip()).open, false);
  });

  test('waitClosed() when nothing is open -> true at once; the window opens again after a close', async () => {
    assert.equal(await hw('waitClosed(0)'), true);
    assert.equal(await openWithClick(), true);
    await hw(`close('x')`);
    await waitClosedEvent();
    assert.equal(await openWithClick(), true);
    assert.equal((await meet.pip()).ours, true);
    assert.equal(await hw('isOpen()'), true);
  });

  test('closed and opened again at once: no onClosed for the replaced window', async () => {
    // Else the late pagehide of the old window would report "closed" while the new one is open.
    for (const closeOld of ['window.__hw.w.close("x")', 'documentPictureInPicture.window.close()']) {
      await meet.evalMain(`documentPictureInPicture.window && documentPictureInPicture.window.close()`);
      await waitFor(async () => !(await meet.pip()).open, 2000, 'no PiP window');
      await meet.evalIso(WIRE);
      assert.equal(await openWithClick(), true);
      const r =await meet.evalIso(`(() => { ${closeOld}; return window.__hw.w.open(); })()`, { userGesture: true });
      assert.equal(r, true, closeOld);
      await sleep(300);
      assert.deepEqual(await events(), [], closeOld);
      assert.equal(await hw('isOpen()'), true, closeOld);
      assert.equal((await meet.pip()).ours, true, closeOld);
    }
  });

  test('status problem: header "Not hearing the call", yellow dot; back to ok: "Assistant is on", green dot', async () => {
    // Task 9: the header reads the model's status; the dot colour comes from body[data-status] in the window's CSS.
    const header = () =>
      inPip(`return {
        text: doc.querySelector('.hdr-text').textContent,
        status: doc.body.dataset.status ?? null,
        dot: getComputedStyle(doc.querySelector('.dot')).backgroundColor,
      };`);
    assert.equal(await openWithClick(), true);
    await hw(`render(${JSON.stringify({ ...MODEL, status: 'problem' })})`);
    assert.deepEqual(await header(), {
      text: 'Not hearing the call. Reconnecting…',
      status: 'problem',
      dot: 'rgb(251, 188, 4)',
    });
    await hw(`render(${JSON.stringify({ ...MODEL, status: 'ok' })})`);
    assert.deepEqual(await header(), { text: 'Assistant is on', status: 'ok', dot: 'rgb(52, 168, 83)' });
    // Blank model: no status left on the body.
    await hw('render({ mode: "blank" })');
    assert.equal(await inPip(`return doc.body.dataset.mode + ' ' + (doc.body.dataset.status ?? 'none');`), 'blank none');
  });

  test('source: no focus(), no HTML insertion', async () => {
    const src = await readFile(new URL('../../extension/content/hint-window.js', import.meta.url), 'utf8');
    assert.doesNotMatch(src, /\.focus\s*\(|innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
  });

  test('no errors in plugin code', () => {
    assert.deepEqual(b.problems, []);
  });
});
