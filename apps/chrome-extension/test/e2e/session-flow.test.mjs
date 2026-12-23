// Task 9: controller.js in the fake Meet tab — session, cards, manager actions, reminder, leaving the call.
// Steps run in order on one browser: each one starts from the state the previous one left.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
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

const REMINDER = 'Turn on the assistant: click the BC icon in the Chrome toolbar.';
const SAVED_LINE = 'Transcript of this call will be saved on this computer.';

// The text of the reminder as it is in the panel (line breaks kept) and how the panel treats them.
const reminderRaw = (meet) =>
  meet.evalIso(`(() => {
    const host = document.getElementById('bc-assistant-panel');
    if (!host || host.dataset.kind !== 'reminder') return null;
    const root = chrome.dom.openOrClosedShadowRoot(host);
    const t = root.querySelector('.text');
    return { text: t.textContent, whiteSpace: getComputedStyle(t).whiteSpace };
  })()`);

describe('session flow', () => {
  let b;
  let meet;

  // Our hint window as the page sees it, or null if it is not open.
  const win = () =>
    meet.evalMain(`(() => {
      const w = documentPictureInPicture.window;
      if (!w || !w.document.documentElement.hasAttribute('data-bc-hints')) return null;
      const d = w.document;
      return {
        mode: d.body.dataset.mode ?? null,
        text: d.body.innerText,
        tip: !!d.querySelector('.tip'),
        expanded: [...d.querySelectorAll('.card')].map((e) => e.dataset.cardId),
        labels: [...d.querySelectorAll('.card .label')].map((e) => e.textContent),
        rows: [...d.querySelectorAll('.row')].map((e) => e.dataset.cardId),
        newest: d.querySelector('.card[data-newest]')?.dataset.cardId ?? null,
      };
    })()`);
  const clickInWin = (selector) =>
    meet.evalMain(`documentPictureInPicture.window.document.querySelector(${JSON.stringify(selector)}).click()`);
  const session = () => b.evalSW('BC.session.get()');
  const showCards = (cardIds) => b.evalSW(`BC.testMenu.showCards({ cardIds: ${JSON.stringify(cardIds)}, delayMs: 0 })`);
  const turnOff = () => b.evalSW(`BC.session.stop('user')`);
  const log = () => b.evalSW('BC.diagLog.read()');
  const winClosed = () => waitFor(async () => !(await meet.pip()).open, 3000, 'hint window closed');
  // Waits until the window shows exactly these expanded cards (in this order).
  const waitExpanded = (ids) =>
    waitFor(async () => {
      const w = await win();
      return w && JSON.stringify(w.expanded) === JSON.stringify(ids) ? w : null;
    }, 3000, `expanded ${ids}`);

  async function turnOn() {
    const how = await b.turnOn(meet);
    console.log(`# turnOn opened the window by: ${how}`);
    return how;
  }

  before(async () => {
    b = await launch();
    await b.setTestMode(true);
    meet = await b.openMeet();
  });

  after(async () => {
    await b?.close();
  });

  test('in a call: the reminder shows and is gone after 15 s', async () => {
    await waitFor(async () => (await meet.panel()).kind === 'reminder', 5000, 'reminder');
    const seenAt = Date.now();
    const p = await meet.panel();
    assert.equal(p.visible, true);
    // Task 7 of saved transcripts (a deliberate product change): the reminder got a second line.
    const raw = await reminderRaw(meet);
    assert.equal(raw.text, `${REMINDER}\n${SAVED_LINE}`);
    assert.equal(raw.whiteSpace, 'pre-line');
    await sleep(13000);
    assert.equal((await meet.panel()).kind, 'reminder', 'still there at 13 s');
    await waitFor(async () => !(await meet.panel()).visible, 16500 - (Date.now() - seenAt), 'reminder gone');
    assert.ok(Date.now() - seenAt <= 16500);
  });

  test('turn on: window open, Assistant is on, tip shown; the session is on for this tab', async () => {
    await turnOn();
    const w = await waitFor(async () => {
      const x = await win();
      return x && x.mode === 'normal' ? x : null;
    }, 3000, 'normal window');
    assert.match(w.text, /Assistant is on/);
    assert.equal(w.tip, true);
    assert.deepEqual(w.expanded, []);

    const ext = await b.openExtPage('pages/popup.html');
    const got = await ext.eval(`chrome.runtime.sendMessage({ to: 'sw', type: 'session/get', payload: {} })`);
    await ext.close();
    assert.equal(got.session.state, 'on');
    assert.equal(got.tabId, await meet.tabId());
    assert.equal(typeof got.session.callId, 'string');

    const status = await meet.evalIso('BC.controller.pageId');
    assert.equal((await session()).pageId, status);
    assert.equal((await meet.panel()).visible, false, 'no reminder, no offer');
  });

  test('Got it: no tip, also after turning on again', async () => {
    await clickInWin('.tip-ok');
    await waitFor(async () => (await win())?.tip === false, 2000, 'tip gone');
    assert.equal(await meet.evalIso(`chrome.storage.local.get('tipDismissed').then((r) => r.tipDismissed)`), true);

    await turnOff();
    await winClosed();
    await turnOn();
    const w = await waitFor(async () => {
      const x = await win();
      return x && x.mode === 'normal' ? x : null;
    }, 3000, 'normal window');
    assert.equal(w.tip, false);
  });

  test('cards: one, two, a third; a repeat does not duplicate', async () => {
    await showCards(['optimove.price']);
    let w = await waitExpanded(['optimove.price']);
    assert.deepEqual(w.labels, ['Optimove · Price']);
    assert.equal(w.newest, 'optimove.price');

    await showCards(['mindbox.integrations']);
    w = await waitExpanded(['optimove.price', 'mindbox.integrations']);
    assert.equal(w.newest, 'mindbox.integrations');
    assert.deepEqual(w.labels, ['Optimove · Price', 'Mindbox · Integrations']);

    // The third collapses the one with the oldest last activity; the other moves up.
    await showCards(['smartico.feature']);
    w = await waitExpanded(['mindbox.integrations', 'smartico.feature']);
    assert.deepEqual(w.rows, ['optimove.price']);
    assert.equal(w.newest, 'smartico.feature');

    // An expanded card again: same place, no duplicate, it becomes the newest.
    await showCards(['mindbox.integrations']);
    w = await waitFor(async () => {
      const x = await win();
      return x?.newest === 'mindbox.integrations' ? x : null;
    }, 3000, 'mindbox newest');
    assert.deepEqual(w.expanded, ['mindbox.integrations', 'smartico.feature']);
    assert.deepEqual(w.rows, ['optimove.price']);

    // A collapsed card again: expanded at the bottom; smartico has the oldest activity now.
    await showCards(['optimove.price']);
    w = await waitExpanded(['mindbox.integrations', 'optimove.price']);
    assert.deepEqual(w.rows, ['smartico.feature']);

    const entry = (await log()).find((e) => e.ctx === 'page' && e.type === 'card' && e.data.cardId === 'smartico.feature');
    assert.ok(entry, 'card shown is in the log');
    assert.equal(typeof entry.data.delayMs, 'number');
    assert.ok(entry.data.delayMs >= 0 && entry.data.delayMs < 2000, `delay ${entry.data.delayMs}`);
  });

  test('test mode: × in the window -> CardUserEvent collapsed in the log from the service worker', async () => {
    await clickInWin('.card[data-card-id="optimove.price"] .x');
    await waitExpanded(['mindbox.integrations']);
    const ev = await waitFor(async () => {
      const entries = await log();
      return entries.find((e) => e.ctx === 'sw' && e.type === 'CardUserEvent' && e.data.cardId === 'optimove.price');
    }, 3000, 'CardUserEvent in the log');
    assert.equal(ev.data.action, 'collapsed');
    assert.equal(typeof ev.data.at, 'number');

    // A click on a row expands the card again -> expanded.
    await clickInWin('.row[data-card-id="smartico.feature"]');
    await waitExpanded(['mindbox.integrations', 'smartico.feature']);
    await waitFor(async () => {
      const entries = await log();
      return entries.some((e) => e.ctx === 'sw' && e.type === 'CardUserEvent' && e.data.cardId === 'smartico.feature' && e.data.action === 'expanded');
    }, 3000, 'CardUserEvent expanded');
  });

  test('the window closed by someone else -> offer; a card meanwhile -> offer; Show hints brings it back', async () => {
    await meet.evalMain('documentPictureInPicture.window.close()');
    await waitFor(async () => (await meet.panel()).kind === 'offer-closed', 3000, 'offer: window closed');
    assert.equal((await meet.panel()).text.startsWith('The hint window was closed.'), true);

    await showCards(['smartico.price']);
    await waitFor(async () => (await meet.panel()).kind === 'offer-card', 3000, 'offer: new hint');
    assert.equal((await meet.panel()).text.startsWith('New hint. The hint window is closed.'), true);

    await meet.clickPanelButton('Show hints');
    const w = await waitFor(win, 3000, 'window back');
    assert.deepEqual(w.expanded, ['smartico.feature', 'smartico.price']);
    await waitFor(async () => !(await meet.panel()).visible, 2000, 'offer gone');
  });

  test('leaving the call turns the assistant off within 5 s and closes the window', async () => {
    const t0 = Date.now();
    await meet.evalMain('leaveCall()');
    await waitFor(async () => (await session()).state === 'off', 5000, 'session off');
    console.log(`# session off ${Date.now() - t0} ms after leaveCall()`);
    assert.equal((await session()).stopReason, 'call_ended');
    await winClosed();
    const entries = await log();
    assert.ok(entries.some((e) => e.ctx === 'page' && e.type === 'call/left'));
  });

  test('turn on again, reload the Meet tab -> the session is off (call_ended)', async () => {
    await turnOn();
    assert.equal((await session()).state, 'on');
    await meet.reload();
    await waitFor(async () => (await session()).state === 'off', 5000, 'session off after reload');
    assert.equal((await session()).stopReason, 'call_ended');
  });

  test('Turn off from the service worker -> window closed, card list empty', async () => {
    await turnOn();
    await showCards(['mindbox.price', 'optimove.feature']);
    await waitExpanded(['mindbox.price', 'optimove.feature']);
    await turnOff();
    await winClosed();
    const v = await meet.evalIso('BC.controller.cards()');
    assert.deepEqual(v.expanded, []);
    assert.deepEqual(v.rows, []);
    assert.equal((await meet.panel()).visible, false);

    // Off: the tab itself skips a card (sent straight to the tab, past the service worker's own check).
    const tabId = await meet.tabId();
    const res = await b.evalSW(
      `chrome.tabs.sendMessage(${tabId}, { to: 'page', type: 'ShowCard', payload: BC.contracts.makeShowCard({ cardId: 'mindbox.price', source: 'test' }) }, { frameId: 0 })`
    );
    assert.equal(res.ok, false);
    assert.deepEqual((await meet.evalIso('BC.controller.cards()')).expanded, []);
  });

  // The service worker refuses session/start; restore() puts the real one back.
  const breakStart = () =>
    b.evalSW(`(globalThis.__realStart ??= BC.session.start, BC.session.start = async () => { throw new Error('test: start fails'); }, true)`);
  const restoreStart = () => b.evalSW(`(BC.session.start = globalThis.__realStart, true)`);

  test('turn on fails -> window taken back, no offer, the assistant stays off', async () => {
    // The refusal must come while the window is still opening: delay the window in the plugin's world.
    await meet.evalIso(`(() => {
      const d = documentPictureInPicture;
      d.__realRequest ??= d.requestWindow;
      d.requestWindow = function (o) {
        const p = d.__realRequest.call(d, o);
        return new Promise((resolve, reject) => setTimeout(() => p.then(resolve, reject), 300));
      };
      return true;
    })()`);
    await breakStart();
    try {
      await assert.rejects(turnOn(), /refused/);
    } finally {
      await restoreStart();
      await meet.evalIso(`(documentPictureInPicture.requestWindow = documentPictureInPicture.__realRequest, true)`);
    }
    await sleep(1000); // a late "window did not open" must not show up either
    assert.equal((await meet.pip()).open, false);
    assert.equal((await meet.panel()).visible, false, JSON.stringify(await meet.panel()));
    assert.equal((await session()).state, 'off');
  });

  test('turn on fails after the tab noticed the call meanwhile -> the reminder it skipped shows', async () => {
    // session/start fails only after a while: the fresh page notices the call while the turn-on waits.
    await b.evalSW(
      `(globalThis.__realStart ??= BC.session.start, BC.session.start = () => new Promise((_, reject) => setTimeout(() => reject(new Error('test: start fails late')), 4000)), true)`
    );
    // The menu page is open before the reload: the turn-on goes right after it, however long
    // a plugin page takes to load (b.turnOn opens one only after the reload).
    const tabId = await meet.tabId();
    const ext = await b.openExtPage('pages/popup.html', { newWindow: true });
    try {
      await meet.reload(); // the new page has not noticed the call yet
      const res = await ext.eval(
        `chrome.tabs.sendMessage(${tabId}, { to: 'page', type: 'session/turn-on', payload: {} }, { frameId: 0 })`,
        { userGesture: true }
      );
      assert.equal(res.ok, false, JSON.stringify(res));
    } finally {
      await ext.close();
      await restoreStart();
    }
    const p = await waitFor(async () => {
      const x = await meet.panel();
      return x.visible && x.kind === 'reminder' ? x : null;
    }, 2000, 'reminder');
    assert.equal((await reminderRaw(meet)).text, `${REMINDER}\n${SAVED_LINE}`);
    // Meaningful only if the call was noticed after the turn-on, while it waited.
    const types = (await log()).filter((e) => e.ctx === 'page').map((e) => e.type);
    const on = types.lastIndexOf('session/turn-on');
    assert.ok(on >= 0 && types.indexOf('call/joined', on) > on, `call/joined after the turn-on: ${types.slice(-8)}`);
    assert.equal((await session()).state, 'off');
  });

  test('Turn on again while on, and the service worker fails -> the window stays open', async () => {
    await turnOn();
    await waitFor(async () => (await win())?.mode === 'normal', 3000, 'normal window');
    await breakStart();
    try {
      await assert.rejects(turnOn(), /refused/);
    } finally {
      await restoreStart();
    }
    await sleep(500);
    assert.equal((await win())?.mode, 'normal');
    assert.equal((await session()).state, 'on');
    await turnOff();
    await winClosed();
  });

  test('the card set failed to load at start -> turn on still shows Assistant is on', async () => {
    await b.evalSW(`(globalThis.__realLoad ??= BC.cardset.load, BC.cardset.load = () => Promise.reject(new Error('test: no card set')), true)`);
    try {
      await meet.reload();
      await sleep(500); // the page's cardset/get has failed by now
    } finally {
      await b.evalSW(`(BC.cardset.load = globalThis.__realLoad, true)`);
    }
    await turnOn();
    const w = await waitFor(async () => {
      const x = await win();
      return x && x.mode === 'normal' ? x : null;
    }, 3000, 'normal window');
    assert.match(w.text, /Assistant is on/);
    await turnOff();
    await winClosed();
  });

  test('page log: turn-on, window open and close, call joined', async () => {
    const types = new Set((await log()).filter((e) => e.ctx === 'page').map((e) => e.type));
    for (const t of ['session/turn-on', 'window/open', 'window/closed', 'call/joined', 'card/collapsed', 'card/expanded']) {
      assert.ok(types.has(t), `no ${t} in the log; have ${[...types]}`);
    }
  });

  // Last: the Meet tab leaves Meet. Chrome hides the address of a site outside host_permissions,
  // and that site sends no page/hello: only tabs.onUpdated can notice it.
  test('the Meet tab goes to another site -> the session is off (call_ended)', async () => {
    await turnOn();
    assert.equal((await session()).state, 'on');
    await meet.evalMain(`(location.href = 'https://demo.bc-hints.test/', true)`);
    await waitFor(async () => (await session()).state === 'off', 5000, 'session off after leaving Meet');
    assert.equal((await session()).stopReason, 'call_ended');
  });

  test('no plugin errors', () => {
    assert.deepEqual(b.problems, []);
  });
});

// The second line of the reminder follows the switch "Save transcripts" (saved transcripts, task 7).
describe('reminder and the saving switch', () => {
  let b;
  const waitReminder = async (meet) => {
    await waitFor(async () => (await meet.panel()).kind === 'reminder' && (await meet.panel()).visible, 5000, 'reminder');
    return (await reminderRaw(meet)).text;
  };
  const noReminder = async (meet, ms) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      const p = await meet.panel();
      assert.ok(!(p.visible && p.kind === 'reminder'), `reminder came: ${p.text}`);
      await sleep(100);
    }
  };

  before(async () => {
    b = await launch();
    await b.setTestMode(true); // the page's call/joined and call/left go to the log
  });
  after(async () => {
    await b?.close();
  });

  test('no key = on: two lines', async () => {
    const meet = await b.openMeet();
    assert.equal(await waitReminder(meet), `${REMINDER}\n${SAVED_LINE}`);
  });

  test('saveTranscripts: false -> the old reminder, one line', async () => {
    await b.evalSW(`chrome.storage.local.set({ saveTranscripts: false })`);
    const meet = await b.openMeet();
    assert.equal(await waitReminder(meet), REMINDER);
  });

  test('saveTranscripts: true -> two lines again', async () => {
    await b.evalSW(`chrome.storage.local.set({ saveTranscripts: true })`);
    const meet = await b.openMeet();
    assert.equal(await waitReminder(meet), `${REMINDER}\n${SAVED_LINE}`);
  });

  test('a late answer of the storage after leaving the call shows no reminder', async () => {
    const meet = await b.openMeet();
    await waitReminder(meet);
    await meet.evalMain('leaveCall()'); // removes the leave button; the page notices the exit after ~2.5 s
    await waitFor(async () => !(await meet.panel()).visible, 6000, 'reminder hidden by leaving');
    // The storage answers slowly from now on; the call is joined again and left again before it answers.
    await meet.evalIso(`(() => {
      const real = chrome.storage.local.get.bind(chrome.storage.local);
      chrome.storage.local.get = (...a) => new Promise((resolve, reject) => setTimeout(() => real(...a).then(resolve, reject), 8000));
      return true;
    })()`);
    await meet.evalMain(`(() => {
      const bt = document.createElement('button');
      bt.id = 'leave';
      bt.setAttribute('aria-label', 'Leave call');
      document.body.append(bt);
      return true;
    })()`);
    await sleep(1500); // the page ticks once a second: joined, the reminder waits for the storage
    await meet.evalMain(`(document.getElementById('leave').remove(), true)`);
    await noReminder(meet, 11000); // the slow answer comes at ~8 s, the exit is noticed at ~4 s
  });

  // Review of task 7: only the counter (reminderGen) drops an answer asked for before a leave and a new join.
  test('left and joined again before the slow answer: only the reminder of the new join shows', async () => {
    const meet = await b.openMeet();
    await waitReminder(meet);
    const pageLog = async (type) => (await b.evalSW('BC.diagLog.read()')).filter((e) => e.ctx === 'page' && e.type === type).length;
    const leave = async () => {
      const n = await pageLog('call/left');
      await meet.evalMain('leaveCall()');
      await waitFor(async () => (await pageLog('call/left')) > n, 6000, 'leave noticed');
    };
    const join = async () => {
      const n = await pageLog('call/joined');
      await meet.evalMain(`(() => {
        const bt = document.createElement('button');
        bt.id = 'leave';
        bt.setAttribute('aria-label', 'Leave call');
        document.body.append(bt);
        return true;
      })()`);
      await waitFor(async () => (await pageLog('call/joined')) > n, 3000, 'join noticed');
      return Date.now();
    };
    await leave();
    await meet.evalIso(`(() => {
      const real = chrome.storage.local.get.bind(chrome.storage.local);
      chrome.storage.local.get = (...a) => new Promise((resolve, reject) => setTimeout(() => real(...a).then(resolve, reject), 8000));
      return true;
    })()`);
    const first = await join(); // asks the storage: the answer comes ~8 s later
    await leave();
    const second = await join(); // asks again; the first answer comes while the call is on again
    assert.ok(second - first < 7000, `the second join came after the first answer: ${second - first} ms`);
    await noReminder(meet, first + 8000 + 1500 - Date.now()); // past the first answer: it is dropped
    // The second answer comes at second + 8 s.
    const shown = await waitFor(async () => {
      const p = await meet.panel();
      return p.visible && p.kind === 'reminder' ? (await reminderRaw(meet)).text : null;
    }, second + 8000 + 2000 - Date.now(), 'the reminder of the second join');
    assert.equal(shown, `${REMINDER}\n${SAVED_LINE}`);
    assert.ok(Date.now() - second >= 7500, `shown ${Date.now() - second} ms after the second join, expected its own answer (~8 s)`);
  });

  // Review of task 7: a turn-on that starts while the reminder waits for the storage keeps its "needs one more click".
  test('Turn on while the reminder waits for the storage: the offer stays; the turn-on fails -> the reminder', async () => {
    const meet = await b.openMeet();
    await waitReminder(meet);
    await meet.evalMain('leaveCall()');
    await waitFor(async () => !(await meet.panel()).visible, 6000, 'reminder hidden by leaving');
    await meet.evalIso(`(() => {
      const real = chrome.storage.local.get.bind(chrome.storage.local);
      chrome.storage.local.get = (...a) => new Promise((resolve, reject) => setTimeout(() => real(...a).then((v) => {
        window.__storageAnswered = Date.now();
        resolve(v);
      }, reject), 5000));
      return true;
    })()`);
    // session/start fails only after a while, so the turn-on is still waiting when the storage answers.
    await b.evalSW(
      `(globalThis.__realStart ??= BC.session.start, BC.session.start = () => new Promise((_, reject) => setTimeout(() => reject(new Error('test: start fails late')), 6000)), true)`
    );
    const tabId = await meet.tabId();
    const ext = await b.openExtPage('pages/popup.html', { newWindow: true });
    let res;
    try {
      await meet.evalMain(`(() => {
        const bt = document.createElement('button');
        bt.id = 'leave';
        bt.setAttribute('aria-label', 'Leave call');
        document.body.append(bt);
        return true;
      })()`);
      await sleep(1500); // the page notices the call: the reminder waits for the storage
      // No user gesture: the window cannot open, the page offers "needs one more click".
      const answer = ext.eval(`chrome.tabs.sendMessage(${tabId}, { to: 'page', type: 'session/turn-on', payload: {} }, { frameId: 0 })`);
      const offer = await waitFor(async () => {
        const p = await meet.panel();
        return p.visible && p.kind === 'offer-failed' ? p : null;
      }, 3000, 'offer-failed');
      assert.ok(offer.text.startsWith('The hint window needs one more click.'), offer.text);
      // Until the turn-on answers, the offer stays: the storage answers meanwhile.
      let done = false;
      answer.then(() => (done = true), () => (done = true));
      while (!done) {
        const p = await meet.panel();
        assert.ok(done || (p.visible && p.kind === 'offer-failed'), `the offer was replaced: ${JSON.stringify(p)}`);
        await sleep(100);
      }
      res = await answer;
      const answered = await meet.evalIso('window.__storageAnswered ?? null');
      assert.ok(answered, 'the storage answered while the turn-on waited');
    } finally {
      await ext.close();
      await b.evalSW(`(BC.session.start = globalThis.__realStart, true)`);
    }
    assert.equal(res.ok, false, JSON.stringify(res));
    // The failed turn-on shows the skipped reminder (after its own storage answer, 5 s here).
    const text = await waitFor(async () => {
      const p = await meet.panel();
      return p.visible && p.kind === 'reminder' ? (await reminderRaw(meet)).text : null;
    }, 8000, 'reminder after the failed turn-on');
    assert.equal(text, `${REMINDER}\n${SAVED_LINE}`);
  });

  test('no plugin errors', () => {
    assert.deepEqual(b.problems, []);
  });
});

// Review of task 7: the reminder with the saving line follows the same privacy rule as before: while the screen is
// shared it is not on the page at all (not even in the DOM), and it appears after the share ends.
describe('reminder with the saving line while sharing the screen', () => {
  let b;
  before(async () => {
    b = await launch({ picker: 'screen' });
  });
  after(async () => {
    await b?.close();
  });

  test('joined while sharing: no reminder on the page; the share ends -> the reminder, two lines', async () => {
    const meet = await b.openMeet();
    await waitFor(async () => (await meet.panel()).kind === 'reminder', 5000, 'reminder');
    await meet.evalMain('leaveCall()');
    await waitFor(async () => !(await meet.panel()).visible, 6000, 'reminder hidden by leaving');
    await meet.clickSelector('#presentScreen');
    await waitFor(() => meet.evalMain('window.__presentedAt'), 5000, 'Meet got the picture');
    await meet.evalMain(`(() => {
      const bt = document.createElement('button');
      bt.id = 'leave';
      bt.setAttribute('aria-label', 'Leave call');
      document.body.append(bt);
      return true;
    })()`);
    // The page notices the call within ~1 s and asks the storage; watch well past that.
    const t0 = Date.now();
    while (Date.now() - t0 < 4000) {
      const p = await meet.panel();
      assert.equal(p.visible, false, JSON.stringify(p));
      assert.ok(!p.text.includes(SAVED_LINE) && !p.text.includes(REMINDER), `reminder text in the page: ${p.text}`);
      await sleep(100);
    }
    await meet.evalMain('stopPresent()');
    const text = await waitFor(async () => {
      const p = await meet.panel();
      return p.visible && p.kind === 'reminder' ? (await reminderRaw(meet)).text : null;
    }, 5000, 'reminder after the share');
    assert.equal(text, `${REMINDER}\n${SAVED_LINE}`);
  });

  test('no plugin errors', () => {
    assert.deepEqual(b.problems, []);
  });
});
