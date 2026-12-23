import assert from 'node:assert/strict';
import { test } from 'node:test';
import { launch } from './harness.mjs';
import { bringToFront, noProblems, presentedAt, session, showCards, startTimeline, timeline, waitFor, waitPanel } from './privacy-helpers.mjs';

const FRAME_PATH = '/pages/call-transcript.html';
const physicalResize = process.env.BC_PIP_RESIZE === '1';
const q = JSON.stringify;
const inPip = (meet, body) => meet.evalMain(`(() => {
  const w = documentPictureInPicture.window;
  const doc = w?.document;
  ${body}
})()`);

async function setup(t, options) {
  const b = await launch(options);
  t.after(() => b.close());
  const meet = await b.openMeet();
  await b.turnOn(meet);
  return { b, meet };
}

const targets = async (b) => (await b.send('Target.getTargets')).targetInfos;
const attach = async (b, targetId) => (await b.send('Target.attachToTarget', { targetId, flatten: true })).sessionId;
const frameTargets = async (b) => (await targets(b)).filter((t) =>
  t.type === 'iframe' && t.url === `chrome-extension://${b.extId}${FRAME_PATH}`
);
async function frame(b, except = []) {
  const target = await waitFor(async () => (await frameTargets(b)).find((t) => !except.includes(t.targetId)), 4000, 'transcript iframe');
  const id = await attach(b, target.targetId);
  return { targetId: target.targetId, eval: (expr) => b.evalIn(id, expr) };
}

async function segments(b, segments, override = {}) {
  const { tabId, callId, pageId } = await session(b);
  const now = Date.now();
  const messages = segments.map(({ track = 'lead', text, isFinal = true, startMs }, i) => ({
    to: 'page',
    type: 'transcript/segment',
    payload: {
      callId, pageId, ...override,
      segment: { track, text, isFinal, startMs: startMs ?? now + i, endMs: now + i + 100, receivedAt: now + i + 120, engine: 'assemblyai' },
    },
  }));
  await b.evalSW(`(async () => {
    for (const message of ${q(messages)}) await chrome.tabs.sendMessage(${tabId}, message, { frameId: 0 });
    return true;
  })()`);
}

const compact = (f) => f.eval("document.querySelector('#compact').textContent");
const waitCompact = (f, text) => waitFor(async () => (await compact(f)) === text, 4000, `compact text ${text}`);
const toggle = (meet) => inPip(meet, "doc.querySelector('.transcript-toggle').click(); return true;");

test('compact transcript uses the private iframe and Chrome ports', { skip: physicalResize }, async (t) => {
  const b = await launch();
  t.after(() => b.close());
  await b.evalSW(`globalThis.portSenders = [];
    chrome.runtime.onConnect.addListener(({ name, sender }) => {
      if (name.startsWith('call-transcript-')) portSenders.push({ name, sender });
    }); true`);
  // A missing card set does not prevent speech from being displayed.
  await b.evalSW("BC.cardset.load = async () => { throw new Error('missing test card set'); }; true");
  const meet = await b.openMeet();
  await b.turnOn(meet);
  const f = await frame(b);
  await waitCompact(f, 'Listening…').catch(async (error) => {
    throw new Error(`${error.message}; senders=${q(await b.evalSW('portSenders'))}; problems=${q(b.problems)}`);
  });
  const senders = await b.evalSW('portSenders');
  assert.deepEqual(senders.map((p) => p.name), ['call-transcript-publisher', 'call-transcript-view']);
  assert.equal(senders[0].sender.id, b.extId);
  assert.equal(senders[0].sender.origin, 'https://meet.google.com');
  assert.equal(senders[0].sender.frameId, 0);
  assert.equal(senders[0].sender.tab.id, await meet.tabId());
  assert.equal(senders[1].sender.id, b.extId);
  assert.equal(senders[1].sender.origin, `chrome-extension://${b.extId}`);
  assert.equal(senders[1].sender.url, `chrome-extension://${b.extId}${FRAME_PATH}`);

  await startTimeline(meet);
  await segments(b, [
    { track: 'rep', text: 'What?', isFinal: false },
    { text: 'A <b>literal</b> quote', isFinal: false },
    { track: 'rep', text: 'What changed?' },
    { text: 'A <b>literal</b> quote.' },
  ]);
  await waitCompact(f, 'You What changed? Lead A <b>literal</b> quote.');
  assert.equal(await f.eval("document.querySelector('#compact b') === null"), true);

  const main = await inPip(meet, `
    const iframe = doc.querySelector('.transcript-frame');
    const readable = !!iframe.contentDocument;
    iframe.contentWindow.postMessage({ type: 'transcript/upsert', row: { id: 99, text: 'Synthetic injection' } },
      ${q(`chrome-extension://${b.extId}`)});
    return { readable, html: doc.body.outerHTML, frame: iframe.getAttribute('src') };
  `);
  assert.equal(main.readable, false);
  assert.doesNotMatch(main.html, /literal|What changed|viewId/);
  assert.equal(main.frame, `chrome-extension://${b.extId}${FRAME_PATH}`);
  await segments(b, [{ text: 'After the page message' }]);
  await waitCompact(f, 'You What changed? Lead A <b>literal</b> quote. After the page message');
  assert.doesNotMatch(q(await timeline(meet)), /literal|What changed|After the page message/);
  noProblems(b);
});

const openPublisher = (evaluate, registration) => evaluate(`new Promise((resolve) => {
  const port = chrome.runtime.connect({ name: 'call-transcript-publisher' });
  port.onDisconnect.addListener(() => { void chrome.runtime.lastError; resolve('disconnected'); });
  port.onMessage.addListener(({ type }) => { resolve(type); port.disconnect(); });
  port.postMessage(${q({ type: 'transcript/register', viewId: 'unexpected', ...registration })});
})`);

test('a real extension page is rejected as a publisher', { skip: physicalResize }, async (t) => {
  const { b } = await setup(t);
  const popup = await b.openExtPage('pages/popup.html');
  const { callId, pageId } = await session(b);
  assert.equal(await openPublisher(popup.eval, { callId, pageId }), 'disconnected');
  noProblems(b);
});

test('another session is rejected in the correct Meet tab and in a second tab', { skip: physicalResize }, async (t) => {
  const { b, meet } = await setup(t);
  const { callId, pageId } = await session(b);
  assert.equal(await openPublisher(meet.evalIso, { callId: 'different', pageId }), 'disconnected');
  const second = await b.openMeet();
  assert.equal(await openPublisher(second.evalIso, { callId, pageId }), 'disconnected');
  const f = await frame(b);
  await segments(b, [{ text: 'Wrong call' }], { callId: 'different' });
  await segments(b, [{ text: 'Correct call' }]);
  await waitCompact(f, 'Lead Correct call');
  noProblems(b);
});

test('a separate transcript iframe gets no history', { skip: physicalResize }, async (t) => {
  const { b, meet } = await setup(t);
  const original = await frame(b);
  await segments(b, [{ text: 'Synthetic private line' }]);
  await waitCompact(original, 'Lead Synthetic private line');
  await inPip(meet, `
    const copy = doc.createElement('iframe');
    copy.src = doc.querySelector('.transcript-frame').src;
    copy.onload = () => copy.contentWindow.postMessage(
      { type: 'transcript/bind', viewId: 'not-registered' },
      ${q(`chrome-extension://${b.extId}`)}
    );
    doc.body.append(copy);
    return true;
  `);
  const separate = await frame(b, [original.targetId]);
  await segments(b, [{ text: 'Synthetic later line' }]);
  await waitCompact(original, 'Lead Synthetic private line Synthetic later line');
  assert.deepEqual(await separate.eval(`[document.body.innerText, document.querySelectorAll('.utterance').length]`), ['', 0]);
  noProblems(b);
});

function holdFirstHandshake(meet, phase) {
  return meet.evalIso(`(() => {
      const connect = chrome.runtime.connect;
      const state = globalThis.delayedView = { ids: [], sent: [], released: false };
      chrome.runtime.connect = function (options) {
        const port = connect.call(this, options);
        if (options.name !== 'call-transcript-publisher') return port;
        const add = port.onMessage.addListener.bind(port.onMessage);
        const post = port.postMessage.bind(port);
        let viewIndex;
        port.onMessage.addListener = (listener) => add((message) => {
          if (viewIndex === 0 && message.type === ${q('transcript/' + phase)}) {
            state.release = () => { state.released = true; listener(message); };
          } else listener(message);
        });
        port.postMessage = (message) => {
          if (message.type === 'transcript/register') viewIndex = state.ids.push(message.viewId) - 1;
          state.sent.push({ viewIndex, type: message.type });
          post(message);
        };
        return port;
      };
      return true;
  })()`);
}

test('a rejected bind does not block the current iframe from receiving its snapshot', { skip: physicalResize }, async (t) => {
  const b = await launch();
  t.after(() => b.close());
  const meet = await b.openMeet();
  await holdFirstHandshake(meet, 'registered');
  await b.turnOn(meet);
  await waitFor(() => meet.evalIso('!!delayedView.release'), 4000, 'held registered');
  const f = await frame(b);
  await waitFor(() => f.eval("document.readyState === 'complete'"), 3000, 'loaded iframe');
  // Observe the rejection at the receiving end before releasing the valid registration.
  await f.eval(`(() => {
    const connect = chrome.runtime.connect;
    chrome.runtime.connect = function (options) {
      const port = connect.call(this, options);
      port.onDisconnect.addListener(() => { void chrome.runtime.lastError; globalThis.bindRejected = true; });
      return port;
    };
  })()`);
  await inPip(meet, `
    doc.querySelector('iframe').contentWindow.postMessage(
      { type: 'transcript/bind', viewId: 'unregistered' }, ${q(`chrome-extension://${b.extId}`)});
  `);
  await waitFor(() => f.eval('globalThis.bindRejected === true'), 3000, 'invalid bind rejected');
  assert.equal(await compact(f), '');
  await meet.evalIso('delayedView.release()');
  await segments(b, [{ text: 'Current synthetic snapshot' }]);
  await waitCompact(f, 'Lead Current synthetic snapshot');
  noProblems(b);
});

for (const phase of ['registered', 'ready']) {
  test(`late ${phase} is ignored after the chooser hides the iframe`, { skip: physicalResize }, async (t) => {
    const b = await launch({ picker: 'tab' });
    t.after(() => b.close());
    const meet = await b.openMeet();
    await holdFirstHandshake(meet, phase);
    await b.turnOn(meet);
    await waitFor(() => meet.evalIso('!!delayedView.release'), 4000, `held ${phase}`);
    await inPip(meet, "w.previousFrame = doc.querySelector('.transcript-frame'); return true;");
    await meet.clickSelector('#presentScreen');
    await waitFor(() => inPip(meet, "return doc?.body.dataset.mode === 'blank';"), 4000, 'blank PiP');
    assert.deepEqual(await inPip(meet, 'return [doc.body.children.length, doc.body.innerText, w.previousFrame.isConnected];'), [0, '', false]);
    await segments(b, [{ text: 'Synthetic speech during chooser' }]);
    await meet.evalIso('delayedView.release()');
    assert.deepEqual(await inPip(meet, 'return [doc.body.children.length, doc.body.innerText];'), [0, '']);
    await b.openDemo();
    await presentedAt(meet);
    const f = await frame(b);
    await waitCompact(f, 'Lead Synthetic speech during chooser');
    const { ids, sent, released } = await meet.evalIso('delayedView');
    assert.equal(released, true);
    assert.equal(ids.length, 2);
    assert.notEqual(ids[0], ids[1]);
    assert.deepEqual(sent.filter((m) => m.viewIndex === 0).map((m) => m.type), ['transcript/register']);
    assert.equal(await inPip(meet, "return w.previousFrame !== doc.querySelector('iframe');"), true);
    noProblems(b);
  });
}

test('the visible window rebinds a fresh iframe and keeps history after a worker restart', { skip: physicalResize }, async (t) => {
  const { b, meet } = await setup(t);
  const old = await frame(b);
  await segments(b, [{ text: 'Invalid timestamp', startMs: 9e15 }, { text: 'Before restart' }]);
  assert.deepEqual(await meet.evalIso('BC.controller.transcript().map((row) => row.text)'), ['Before restart']);
  await waitCompact(old, 'Lead Before restart');
  await toggle(meet);
  await waitFor(() => old.eval("!document.querySelector('#history').hidden"), 3000, 'expanded transcript');
  await inPip(meet, "w.originalCards = doc.querySelector('.cards'); return true;");
  await b.stopWorker();
  const fresh = await frame(b, [old.targetId]);
  await waitFor(() => fresh.eval("document.querySelector('#history .speech')?.textContent === 'Before restart'"), 4000, 'restored expanded transcript');
  assert.equal(await inPip(meet, "return doc.querySelector('.cards') === w.originalCards;"), true);
  await segments(b, [{ track: 'rep', text: 'After restart' }]);
  await waitFor(() => fresh.eval("document.querySelector('#history .utterance:last-child .speech')?.textContent === 'After restart'"), 3000, 'new speech after restart');

  await inPip(meet, 'w.close(); return true;');
  await waitPanel(meet, 'offer-closed');
  await bringToFront(b, meet);
  await meet.clickPanelButton('Show hints');
  const reopened = await frame(b, [fresh.targetId]);
  await waitFor(() => reopened.eval("!document.querySelector('#history').hidden && document.querySelectorAll('.utterance').length === 2"), 3000, 'expanded history after reopen');
  noProblems(b);
});

test('the screen-share gate removes the expanded iframe before closing PiP', { skip: physicalResize }, async (t) => {
  const { b, meet } = await setup(t, { picker: 'screen' });
  const f = await frame(b);
  await segments(b, [{ text: 'Before sharing' }]);
  await waitCompact(f, 'Lead Before sharing');
  await toggle(meet);
  await waitFor(() => f.eval("!document.querySelector('#history').hidden"), 3000, 'expanded before sharing');
  await startTimeline(meet);
  await inPip(meet, `
    const post = window.postMessage;
    window.postMessage = function (message, ...args) {
      // Keep the iframe visible until the real gate request, regardless of the chooser snapshot.
      if (message?.__bcHints === 1 && message.type === 'share/snapshot' && message.data.pending > 0) return;
      if (message?.__bcHints === 1 && message.type === 'gate/request') {
        window.frameAtGateRequest = doc.querySelector('iframe')?.isConnected;
        window.postMessage = post;
      }
      return post.call(this, message, ...args);
    };
    w.addEventListener('pagehide', () => {
      window.shellAtClose = [doc.body.children.length, doc.body.innerText];
    }, { once: true });
    return true;
  `);
  await meet.evalIso(`(() => {
    const w = documentPictureInPicture.window;
    const body = w.document.body;
    const frame = body.querySelector('iframe');
    const close = w.close;
    w.close = function () {
      globalThis.shellBeforeClose = [body.children.length, body.innerText, frame.isConnected];
      return close.call(w);
    };
  })()`);
  await meet.clickSelector('#presentScreen');
  await presentedAt(meet);
  assert.equal(await meet.evalMain('frameAtGateRequest'), true);
  assert.deepEqual(await meet.evalIso('shellBeforeClose'), [0, '', false]);
  assert.deepEqual(await meet.evalMain('shellAtClose'), [0, '']);
  const events = await timeline(meet);
  const request = events.findIndex((e) => e.type === 'main:gate/request');
  const closed = events.findIndex((e) => e.type === 'win:closed');
  const ack = events.findIndex((e) => e.type === 'page:gate/ack' && e.data.id === events[request]?.data.id && e.data.closedWindow);
  assert.ok(request >= 0 && closed > request && ack > closed);
  await segments(b, [{ track: 'rep', text: 'During screen sharing' }]);
  assert.equal((await meet.pip()).open, false);
  assert.deepEqual(await frameTargets(b), []);
  await meet.evalMain('stopPresent()');
  await waitPanel(meet, 'offer-after-share');
  await meet.clickPanelButton('Show hints');
  const reopened = await frame(b, [f.targetId]);
  await waitFor(() => reopened.eval(`!document.querySelector('#history').hidden &&
    document.querySelector('.utterance:last-child .speech')?.textContent === 'During screen sharing'`),
  3000, 'visible expanded history after screen sharing');
  noProblems(b);
});

const isAtBottom = (f) => f.eval(`(() => {
  const list = document.querySelector('#history');
  return list.scrollHeight - list.clientHeight - list.scrollTop <= 2;
})()`);

test('expanded history follows the end and preserves an anchored row independently of cards', { skip: physicalResize }, async (t) => {
  const { b, meet } = await setup(t);
  const f = await frame(b);
  await waitCompact(f, 'Listening…');
  await segments(b, [
    { track: 'rep', text: 'Draft above the anchor', isFinal: false },
    ...Array.from({ length: 45 }, (_, i) => ({ text: `Synthetic line ${i + 1} ` + 'word '.repeat(12) })),
    { text: '😀' + 'x'.repeat(999) },
  ]);
  await waitCompact(f, 'Lead ' + 'x'.repeat(999));
  const compactLine = await f.eval(`(() => {
    const line = document.querySelector('#compact');
    const bounds = line.getBoundingClientRect();
    return {
      atEnd: line.scrollLeft > 0 && line.scrollWidth - line.clientWidth - line.scrollLeft <= 2,
      leftGap: bounds.left,
      rightGap: innerWidth - bounds.right,
    };
  })()`);
  assert.equal(compactLine.atEnd, true);
  assert.ok(compactLine.leftGap >= 10, 'the scrolling text stays away from the left edge');
  assert.ok(compactLine.rightGap >= 10, 'the scrolling text stays away from the right edge');

  const allIds = await b.evalSW('BC.cardset.load().then(({ cards }) => cards.map(({ id }) => id))');
  await showCards(b, allIds.slice(0, -1));
  await waitFor(() => inPip(meet, "return !!doc.querySelector('.more');"), 4000, 'collapsed card rows');
  await inPip(meet, "doc.querySelector('.more').click(); return true;");
  const cardIds = () => inPip(meet, `return [...doc.querySelectorAll('[data-card-id]')].map(node => node.dataset.cardId);`);
  const before = await cardIds();
  await inPip(meet, `
    w.listRef = doc.querySelector('.cards');
    w.frameRef = doc.querySelector('.transcript-frame');
    w.cardRef = doc.querySelector('.card');
    return true;
  `);
  await toggle(meet);
  await waitFor(() => f.eval("!document.querySelector('#history').hidden"), 3000, 'expanded view');
  await waitFor(() => isAtBottom(f), 3000, 'expanded history at the end');
  assert.deepEqual(await cardIds(), before);
  assert.equal(await inPip(meet, `
    const left = doc.querySelector('.transcript').getBoundingClientRect();
    const right = w.listRef.getBoundingClientRect();
    return w.listRef.scrollHeight > w.listRef.clientHeight && left.right === right.left && Math.abs(left.width - right.width) <= 1;
  `), true);
  assert.match(await f.eval("document.querySelector('time').textContent"), /^\d\d:\d\d:\d\d$/);

  // Change the iframe viewport after expansion, so the history rewraps after show() has run.
  await inPip(meet, "w.frameRef.style.width = '150px'; return true;");
  await waitFor(() => f.eval('innerWidth === 150'), 3000, 'narrower transcript viewport');
  await waitFor(() => isAtBottom(f), 3000, 'history stays at the end after rewrap');
  const frameWidth = await inPip(meet, "w.frameRef.style.width = ''; return w.frameRef.clientWidth;");
  await waitFor(() => f.eval(`innerWidth === ${frameWidth}`), 3000, 'restored transcript viewport');

  const offset = `anchor.getBoundingClientRect().top - document.querySelector('#history').getBoundingClientRect().top`;
  const position = await f.eval(`(() => {
    const list = document.querySelector('#history');
    globalThis.anchor = list.querySelector('[data-id="12"]');
    list.scrollTop += ${offset} + 5;
    return ${offset};
  })()`);
  assert.ok(Math.abs(position + 5) <= 1);
  await segments(b, [{ track: 'rep', text: 'Revised '.repeat(200), isFinal: false }]);
  await waitFor(() => f.eval("document.querySelector('[data-id=\"1\"] .speech')?.textContent.startsWith('Revised')"), 3000, 'edited draft');
  assert.ok(Math.abs(await f.eval(offset) - position) <= 1);
  assert.equal(await f.eval("anchor === document.querySelector('[data-id=\"12\"]')"), true);
  assert.equal(await inPip(meet, "return w.cardRef === doc.querySelector('.card');"), true);

  const cardsScroll = await inPip(meet, "w.listRef.scrollTop = 44; return w.listRef.scrollTop;");
  assert.ok(cardsScroll > 0);
  assert.ok(Math.abs(await f.eval(offset) - position) <= 1);
  await showCards(b, allIds.slice(-1));
  await waitFor(async () => (await cardIds()).includes(allIds.at(-1)), 3000, 'new card');
  assert.ok(Math.abs(await f.eval(offset) - position) <= 1);
  assert.equal(await inPip(meet, "return w.frameRef === doc.querySelector('iframe') && w.listRef.scrollTop === " + cardsScroll + ';'), true);

  await f.eval(`(() => {
    const list = document.querySelector('#history');
    globalThis.anchor = list.querySelector('[data-id="1"]');
    list.scrollTop = 40;
  })()`);
  const removedPosition = await f.eval(offset);
  await segments(b, [{ track: 'rep', text: '' }]);
  await waitFor(() => f.eval("!anchor.isConnected"), 3000, 'removed draft');
  const replacementPosition = await f.eval(`(() => {
    globalThis.anchor = document.querySelector('[data-id="2"]');
    const position = ${offset};
    const list = document.querySelector('#history');
    list.scrollTop = list.scrollHeight - list.clientHeight - 2;
    return position;
  })()`);
  assert.ok(Math.abs(removedPosition - replacementPosition) <= 1);
  await segments(b, [{ text: 'The next synthetic line' }]);
  await waitFor(() => f.eval("document.querySelector('.utterance:last-child .speech')?.textContent === 'The next synthetic line'"), 3000, 'new row');
  assert.equal(await isAtBottom(f), true);
  await toggle(meet);
  await waitFor(() => f.eval("!document.querySelector('#compact').hidden"), 3000, 'compact view again');
  await f.eval("document.querySelector('#history').scrollTop = 0");
  await toggle(meet);
  await waitFor(() => f.eval("!document.querySelector('#history').hidden"), 3000, 'expanded again');
  assert.equal(await isAtBottom(f), true);
  assert.equal(await f.eval("document.querySelectorAll('.utterance').length"), 47);
  noProblems(b);
});

test('trusted in-window clicks physically expand and restore PiP', { skip: !physicalResize }, async (t) => {
  const { b, meet } = await setup(t, { headless: false });
  const f = await frame(b);
  await waitCompact(f, 'Listening…');
  const pip = await waitFor(async () => (await targets(b)).find((x) => x.title === 'BC hints'), 4000, 'PiP CDP target');
  const pipSession = await attach(b, pip.targetId);
  const click = async (label, id = pipSession) => {
    const { x, y } = await b.evalIn(id, `(() => {
      const button = document.querySelector('[aria-label="${label}"]');
      button.addEventListener('click', (event) => {
        globalThis.lastResizeClick = { trusted: event.isTrusted, active: navigator.userActivation.isActive };
      }, { capture: true, once: true });
      const rect = button.getBoundingClientRect();
      return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
    })()`);
    await b.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 }, id);
    await b.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 }, id);
    assert.deepEqual(await b.evalIn(id, 'lastResizeClick'), { trusted: true, active: true });
  };
  const size = () => inPip(meet, 'return { width: w.innerWidth, height: w.innerHeight };');
  const initial = await size();
  assert.equal(initial.width, 400);
  assert.ok(initial.height > 0);
  await click('Expand transcript');
  const wide = await waitFor(async () => {
    const dims = await size();
    return dims.width > initial.width && dims;
  }, 4000, 'physical expansion');
  assert.equal(wide.width, initial.width + 300);
  assert.equal(wide.height, initial.height);
  await click('Collapse transcript');
  await waitFor(async () => (await size()).width === initial.width, 4000, 'physical restoration');
  assert.deepEqual(await size(), initial);
  t.diagnostic(`PiP viewport: ${initial.width}×${initial.height} → ${wide.width}×${wide.height} → ${initial.width}×${initial.height}`);

  await click('Expand transcript');
  await waitFor(async () => (await size()).width === wide.width, 4000, 'expand before close');
  await inPip(meet, 'w.close(); return true;');
  await waitPanel(meet, 'offer-closed');
  await bringToFront(b, meet);
  await meet.clickPanelButton('Show hints');
  const reopened = await frame(b, [f.targetId]);
  await waitFor(() => reopened.eval("!document.querySelector('#history').hidden"), 3000, 'expanded reopen');
  assert.deepEqual(await size(), wide);
  const reopenedPip = await waitFor(async () => (await targets(b)).find((x) =>
    x.title === 'BC hints' && x.targetId !== pip.targetId), 4000, 'reopened PiP CDP target');
  const reopenedSession = await attach(b, reopenedPip.targetId);
  await click('Collapse transcript', reopenedSession);
  await waitFor(async () => (await size()).width === initial.width, 4000, 'restoration after reopen');
  assert.deepEqual(await size(), initial);
  await click('Expand transcript', reopenedSession);
  await waitFor(async () => (await size()).width === wide.width, 4000, 'expand before new session');

  await b.evalSW("BC.session.stop('user')");
  await waitFor(async () => !(await meet.pip()).open, 3000, 'previous session window closed');
  await b.turnOn(meet);
  const fresh = await frame(b, [f.targetId, reopened.targetId]);
  await waitCompact(fresh, 'Listening…');
  assert.deepEqual(await size(), initial);
  noProblems(b);
});
