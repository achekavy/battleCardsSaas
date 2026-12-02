// Task 8: page-panel.js in the plugin's world of the fake Meet tab, with real mouse clicks.
// The test makes its own panel (hostId bc-test-panel); the controller makes the real one from task 9 on.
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

const HOST_ID = 'bc-test-panel';

// A fresh panel per test; every callback is recorded with the user activation seen inside it.
const WIRE = `(async () => {
  const old = document.getElementById('${HOST_ID}');
  if (old) old.remove();
  const ev = [];
  const p = BC.pagePanel.create({ hostId: '${HOST_ID}' });
  await p.mount();
  window.__pp = { p, ev };
  window.__act = () => navigator.userActivation.isActive;
  window.__onAction = (name) => () => ev.push([name, navigator.userActivation.isActive]);
  window.__onClose = (name) => () => ev.push([name]);
})()`;

describe('page panel', () => {
  let b;
  let meet;
  const pp = (expr) => meet.evalIso(`window.__pp.p.${expr}`);
  const events = () => meet.evalIso('window.__pp.ev');
  // What the panel looks like from the page: host style, kind, visible text, visible buttons with centres.
  const view = () =>
    meet.evalIso(`(() => {
      const host = document.getElementById('${HOST_ID}');
      if (!host) return null;
      const root = host.shadowRoot;
      const cs = getComputedStyle(host);
      const parts = [];
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        if (!n.parentElement.closest('style')) parts.push(n.nodeValue);
      }
      return {
        hasShadow: !!root,
        display: cs.display,
        position: cs.position,
        top: cs.top,
        left: cs.left,
        zIndex: cs.zIndex,
        kind: host.dataset.kind ?? null,
        shown: host.getClientRects().length > 0,
        text: parts.join(' ').replace(/\\s+/g, ' ').trim(),
        boxes: root.querySelectorAll('.box').length,
        children: root.querySelectorAll('.box *').length,
        buttons: [...root.querySelectorAll('button')].map((btn) => {
          const r = btn.getBoundingClientRect();
          return { label: btn.textContent, x: r.x + r.width / 2, y: r.y + r.height / 2 };
        }),
      };
    })()`);
  const clickButton = async (label) => {
    const v = await view();
    const btn = v.buttons.find((x) => x.label === label);
    assert.ok(btn, `no button ${label}; have ${v.buttons.map((x) => x.label)}`);
    await meet.click(btn);
  };

  before(async () => {
    b = await launch();
    meet = await b.openMeet();
  });
  after(async () => {
    if (b) await b.close();
  });
  beforeEach(async () => {
    await meet.evalIso(WIRE);
  });

  test('host: fixed, top left, the highest z-index, open shadow root; no message — hidden and no kind', async () => {
    const v = await view();
    assert.equal(v.hasShadow, true);
    assert.equal(v.position, 'fixed');
    assert.equal(v.top, '8px');
    assert.equal(v.left, '8px');
    assert.equal(v.zIndex, '2147483647');
    assert.equal(v.display, 'none');
    assert.equal(v.kind, null);
    assert.equal(v.boxes, 0);
    assert.deepEqual(await pp('current()'), { kind: null, text: null, visible: false });
  });

  test('mount() waits for document.body; messages shown before it appear after it', async () => {
    const r = await meet.evalIso(`(async () => {
      document.getElementById('${HOST_ID}').remove();
      const p = BC.pagePanel.create({ hostId: '${HOST_ID}' });
      const body = document.body;
      body.remove(); // document.body is null now
      let done = false;
      const mounted = p.mount().then(() => { done = true; });
      p.showOffer({ kind: 'closed', text: 'Early message', actionLabel: 'Go', onAction() {} });
      await new Promise((r) => setTimeout(r, 150));
      const before = { done, host: !!document.getElementById('${HOST_ID}') };
      document.documentElement.append(body);
      await mounted;
      const host = document.getElementById('${HOST_ID}');
      return { before, after: { done, inBody: host.parentElement === document.body, kind: host.dataset.kind,
        text: host.shadowRoot.querySelector('.text').textContent } };
    })()`);
    assert.deepEqual(r.before, { done: false, host: false });
    assert.deepEqual(r.after, { done: true, inBody: true, kind: 'closed', text: 'Early message' });
  });

  test('reminder: visible with its text and a cross, gone after timeoutMs (300), onClose not called', async () => {
    const t0 = Date.now();
    await pp(`showReminder({ text: 'Turn on the assistant.', timeoutMs: 300, onClose: window.__onClose('reminder-close') })`);
    const v = await view();
    assert.equal(v.shown, true);
    assert.equal(v.display, 'block');
    assert.equal(v.kind, 'reminder');
    assert.equal(v.text, 'Turn on the assistant. ×');
    assert.deepEqual(v.buttons.map((x) => x.label), ['×']);
    assert.deepEqual(await pp('current()'), { kind: 'reminder', text: 'Turn on the assistant.', visible: true });
    await waitFor(async () => !(await view()).shown, 2000, 'reminder disappears');
    const gone = Date.now() - t0;
    assert.ok(gone >= 250 && gone < 1000, `reminder gone after ${gone} ms, expected ~300`);
    const v2 = await view();
    assert.equal(v2.kind, null);
    assert.equal(v2.boxes, 0);
    assert.deepEqual(await pp('current()'), { kind: null, text: null, visible: false });
    assert.deepEqual(await events(), []); // the timeout is not the cross
  });

  test('a hidden reminder is not lost: its timeout runs only while it is on screen, in full after suppression', async () => {
    await pp(`showReminder({ text: 'Turn on', timeoutMs: 300 })`);
    await pp('setSuppressed(true)');
    await sleep(700); // well past the timeout while hidden
    assert.deepEqual(await pp('current()'), { kind: 'reminder', text: 'Turn on', visible: false });
    const t0 = Date.now();
    await pp('setSuppressed(false)');
    assert.equal((await view()).text, 'Turn on ×');
    await waitFor(async () => !(await view()).shown, 2000, 'reminder disappears after suppression');
    const gone = Date.now() - t0;
    assert.ok(gone >= 250 && gone < 1000, `reminder gone after ${gone} ms, expected ~300`);
    assert.deepEqual(await pp('current()'), { kind: null, text: null, visible: false });
  });

  test('setSuppressed with the same value does not rebuild the panel: a click in progress is not lost', async () => {
    await pp(`showOffer({ kind: 'closed', text: 'Offer', actionLabel: 'Show hints', onAction() {} })`);
    const same = await meet.evalIso(`(() => {
      const root = document.getElementById('${HOST_ID}').shadowRoot;
      const btn = root.querySelector('.action');
      window.__pp.p.setSuppressed(false);
      return root.querySelector('.action') === btn;
    })()`);
    assert.equal(same, true);
    await pp('hide()');
  });

  test('reminder stays up before the timeout', async () => {
    await pp(`showReminder({ text: 'Still here', timeoutMs: 1500 })`);
    await sleep(500);
    assert.equal((await view()).shown, true);
    await pp('hide()');
  });

  test('the cross hides the reminder and calls onClose once; a real click', async () => {
    await pp(`showReminder({ text: 'Close me', timeoutMs: 60000, onClose: window.__onClose('closed') })`);
    await clickButton('×');
    const v = await view();
    assert.equal(v.shown, false);
    assert.equal(v.kind, null);
    assert.deepEqual(await events(), [['closed']]);
    // The timer died with the message: a new reminder is not cut short by it.
    await pp(`showReminder({ text: 'Next', timeoutMs: 60000 })`);
    assert.equal((await view()).shown, true);
  });

  test('offer: the action button is a real click with a live user activation; the cross hides without onAction', async () => {
    await pp(`showOffer({ kind: 'after_share', text: 'The hint window was closed.', actionLabel: 'Show hints', onAction: window.__onAction('action') })`);
    const v = await view();
    assert.equal(v.kind, 'after_share');
    assert.equal(v.text, 'The hint window was closed. Show hints ×');
    assert.deepEqual(v.buttons.map((x) => x.label), ['Show hints', '×']);
    assert.deepEqual(await events(), []);
    await clickButton('Show hints');
    assert.deepEqual(await events(), [['action', true]]);
    // The panel does not hide itself on the action: the controller does it when the window opens.
    assert.equal((await view()).shown, true);
    await clickButton('×');
    assert.equal((await view()).shown, false);
    assert.deepEqual(await events(), [['action', true]]);
  });

  test('notice: only the cross, no timeout, no action; the cross hides it and calls no callback', async () => {
    await pp(`showNotice({ kind: 'stopped', text: 'The assistant turned off.' })`);
    const v = await view();
    assert.equal(v.kind, 'stopped');
    assert.equal(v.text, 'The assistant turned off. ×');
    assert.deepEqual(v.buttons.map((x) => x.label), ['×']);
    await sleep(1500); // no timer: still on screen
    assert.equal((await view()).shown, true);
    await clickButton('×');
    assert.equal((await view()).shown, false);
    assert.deepEqual(await events(), []);
  });

  test('the panel code never calls focus() and never sets HTML', async () => {
    const src = await readFile(new URL('../../extension/content/page-panel.js', import.meta.url), 'utf8');
    assert.equal(/\.focus\s*\(/.test(src), false);
    assert.equal(/innerHTML|outerHTML|insertAdjacentHTML/.test(src), false);
  });

  test('setSuppressed(true) hides, false brings back the same message; a new message stays hidden while suppressed', async () => {
    await pp(`showOffer({ kind: 'closed', text: 'First', actionLabel: 'Show hints', onAction() {} })`);
    assert.equal((await view()).shown, true);

    await pp('setSuppressed(true)');
    let v = await view();
    assert.equal(v.shown, false);
    assert.equal(v.display, 'none');
    assert.equal(v.text, ''); // not even in the page's DOM
    assert.equal(v.kind, 'closed'); // the message itself is kept
    assert.deepEqual(await pp('current()'), { kind: 'closed', text: 'First', visible: false });

    await pp(`showOffer({ kind: 'card', text: 'Second', actionLabel: 'Show hints', onAction() {} })`);
    v = await view();
    assert.equal(v.shown, false);
    assert.equal(v.text, '');
    assert.equal(v.kind, 'card');

    await pp('setSuppressed(false)');
    v = await view();
    assert.equal(v.shown, true);
    assert.equal(v.text, 'Second Show hints ×');
    assert.equal(v.kind, 'card');
    assert.deepEqual(await pp('current()'), { kind: 'card', text: 'Second', visible: true });
  });

  test('suppression with no message shows nothing; a reminder shown while suppressed appears after it', async () => {
    await pp('setSuppressed(true)');
    await pp(`showReminder({ text: 'Quiet', timeoutMs: 60000 })`);
    assert.equal((await view()).shown, false);
    await pp('setSuppressed(false)');
    assert.equal((await view()).text, 'Quiet ×');
    await pp('hide()');
  });

  test('a new message replaces the old one: one box, new kind, the old timer does not hide the new one', async () => {
    await pp(`showReminder({ text: 'Old reminder', timeoutMs: 300 })`);
    await pp(`showOffer({ kind: 'closed', text: 'New offer', actionLabel: 'Show hints', onAction() {} })`);
    let v = await view();
    assert.equal(v.boxes, 1);
    assert.equal(v.kind, 'closed');
    assert.equal(v.text, 'New offer Show hints ×');
    await sleep(700); // past the old reminder's timeout
    v = await view();
    assert.equal(v.shown, true);
    assert.equal(v.text, 'New offer Show hints ×');
    // and the other way round
    await pp(`showReminder({ text: 'Reminder again', timeoutMs: 60000 })`);
    v = await view();
    assert.equal(v.boxes, 1);
    assert.equal(v.kind, 'reminder');
    assert.equal(v.buttons.length, 1);
  });

  test('hide(kind): only a message of that kind; hide() — any; nothing to hide is fine', async () => {
    await pp('hide()');
    await pp(`showOffer({ kind: 'closed', text: 'Offer', actionLabel: 'Show hints', onAction() {} })`);
    await pp(`hide('card')`);
    assert.equal((await view()).shown, true);
    await pp(`hide('closed')`);
    assert.equal((await view()).shown, false);
    assert.equal((await view()).kind, null);
    await pp('hide()');
    await pp(`showReminder({ text: 'R', timeoutMs: 60000 })`);
    await pp(`hide('reminder')`);
    assert.equal((await view()).shown, false);
  });

  test('text goes in as text: markup in it is shown as is and makes no elements', async () => {
    await pp(`showOffer({ kind: 'closed', text: '<b>bold</b> <img src=x onerror="window.__pwned=1">', actionLabel: '<i>Go</i>', onAction() {} })`);
    const v = await view();
    assert.equal(v.text, '<b>bold</b> <img src=x onerror="window.__pwned=1"> <i>Go</i> ×');
    const extra = await meet.evalIso(`(() => {
      const root = document.getElementById('${HOST_ID}').shadowRoot;
      return { tags: [...root.querySelectorAll('.box *')].map((e) => e.tagName.toLowerCase()), pwned: !!window.__pwned };
    })()`);
    assert.equal(extra.pwned, false);
    assert.deepEqual([...new Set(extra.tags)].sort(), ['button', 'div']);
    await pp('hide()');
  });

  test('the panel adds only its own host to the page', async () => {
    const r = await meet.evalIso(`(async () => {
      document.getElementById('${HOST_ID}').remove();
      const html = document.documentElement.outerHTML;
      const bodyKids = document.body.childElementCount;
      const headKids = document.head.childElementCount;
      const p = BC.pagePanel.create({ hostId: '${HOST_ID}' });
      await p.mount();
      p.showOffer({ kind: 'closed', text: 'x', actionLabel: 'y', onAction() {} });
      return {
        body: document.body.childElementCount - bodyKids,
        head: document.head.childElementCount - headKids,
        onlyHost: document.documentElement.outerHTML.replace(document.getElementById('${HOST_ID}').outerHTML, '') === html,
      };
    })()`);
    assert.deepEqual(r, { body: 1, head: 0, onlyHost: true });
  });

  test('call detector with the default selector sees Meet\'s leave button and notices it gone after confirmLeftMs', async () => {
    await meet.evalIso(`(() => {
      window.__cd = BC.callDetector.create({ confirmLeftMs: 400 });
      window.__cdEv = [];
      window.__cd.subscribe({ onJoined: () => window.__cdEv.push('joined'), onLeft: () => window.__cdEv.push('left') });
      window.__cd.tick();
    })()`);
    assert.equal(await meet.evalIso('window.__cd.inCall()'), true);
    assert.deepEqual(await meet.evalIso('window.__cdEv'), ['joined']);
    await meet.evalMain('leaveCall()'); // removes the button
    assert.equal(await meet.evalIso('(window.__cd.tick(), window.__cd.inCall())'), true); // not yet
    const t0 = Date.now();
    await waitFor(async () => !(await meet.evalIso('(window.__cd.tick(), window.__cd.inCall())')), 3000, 'left the call');
    assert.ok(Date.now() - t0 >= 350, `left too early: ${Date.now() - t0} ms`);
    assert.deepEqual(await meet.evalIso('window.__cdEv'), ['joined', 'left']);
  });
});
