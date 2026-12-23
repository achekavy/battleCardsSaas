// Task 9: the transcription status and the "assistant turned off" notice in the Meet tab (PRD 2).
// Messages come from the service worker, as the offscreen page's status does: chrome.tabs.sendMessage.
// Steps run in order on one browser: each one starts from the state the previous one left.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { launch } from './harness.mjs';
import { presentedAt, sleep, waitFor, waitPanel } from './privacy-helpers.mjs';

const NOW = () => Date.now();
const RECONNECTING = 'Not hearing the call. Reconnecting…';

describe('transcription status in the Meet tab', () => {
  let b;
  let meet;

  const transcriptStatus = () =>
    meet.evalMain(`(() => {
      const w = documentPictureInPicture.window;
      if (!w || !w.document.documentElement.hasAttribute('data-bc-hints')) return null;
      const d = w.document;
      const status = d.querySelector('.transcript [role="status"]');
      const frame = d.querySelector('.transcript-frame');
      if (!status || !frame) return null;
      return {
        text: status.textContent,
        height: status.getBoundingClientRect().height,
        layout: d.querySelector('.workspace').dataset.layout,
        bodyText: d.body.innerText,
      };
    })()`);
  const waitWarning = (text, timeoutMs = 4000) =>
    waitFor(async () => {
      const status = await transcriptStatus();
      return status?.text === text ? status : null;
    }, timeoutMs, `transcript warning "${text}"`);

  // The service worker sends a TranscriberStatus to the Meet tab, as offscreen-mgr does.
  async function sendStatus(payload) {
    const tabId = await meet.tabId();
    return b.evalSW(
      `chrome.tabs.sendMessage(${tabId}, ${JSON.stringify({ to: 'page', type: 'TranscriberStatus', payload })}, { frameId: 0 })
        .then(() => true, () => true)`
    );
  }
  const turnOff = (reason) => b.evalSW(`BC.session.stop(${JSON.stringify(reason)})`);
  const panel = () => meet.panel();
  const waitNotice = (text) =>
    waitFor(async () => {
      const p = await panel();
      return p.visible && p.kind === 'stopped' && p.text.includes(text) ? p : null;
    }, 3000, `notice "${text}"`);

  // Off → on again: the turn-on click, as the icon menu sends it; the notice must go away.
  async function turnOnAgain() {
    const how = await b.turnOn(meet);
    console.log(`# turnOn opened the window by: ${how}`);
    await waitWarning('');
  }

  before(async () => {
    b = await launch();
    meet = await b.openMeet();
  });

  after(async () => {
    await b?.close();
  });

  test('turned on: the transcript shows no connection warning or healthy-state header', async () => {
    await turnOnAgain();
    const status = await transcriptStatus();
    assert.equal(status.height, 0);
    assert.doesNotMatch(status.bodyText, /Assistant is on/);
  });

  test('reconnecting: warning stays in the transcript through expansion and clears on recovery', async () => {
    // Started 4 s ago: still within the 5 s grace.
    await sendStatus({ state: 'reconnecting', since: NOW() - 4000, engine: 'assemblyai' });
    assert.equal((await transcriptStatus()).text, '');
    const compact = await waitWarning(RECONNECTING, 3000);
    assert.equal(compact.layout, 'compact');
    assert.ok(compact.height > 0);
    await meet.evalMain(`documentPictureInPicture.window.document.querySelector('.transcript-toggle').click()`);
    const expanded = await waitWarning(RECONNECTING);
    assert.equal(expanded.layout, 'expanded');
    assert.ok(expanded.height > 0);
    await sendStatus({ state: 'live', since: NOW(), engine: 'assemblyai' });
    assert.equal((await waitWarning('')).height, 0);
  });

  test('connecting for longer than the grace also says "Not hearing the call"', async () => {
    await sendStatus({ state: 'connecting', since: NOW() - 6000, engine: 'assemblyai' });
    await waitWarning(RECONNECTING, 3000);
    await sendStatus({ state: 'live', since: NOW(), engine: 'assemblyai' });
    await waitWarning('', 3000);
  });

  test('time limit: the window closes, the notice with the limit text shows, no timer', async () => {
    await turnOff('time_limit');
    await waitNotice('The assistant turned off: 2 hours have passed.');
    const p = await panel();
    assert.deepEqual(p.buttons, ['×'], 'only the cross');
    assert.equal((await meet.pip()).open, false);
    // No timer: still on screen after a while.
    await sleep(1500);
    assert.equal((await panel()).kind, 'stopped');
  });

  test('a Meet tab reloaded after the turn-off shows no notice (the answer to hello is a plain "off")', async () => {
    await meet.reload();
    await sleep(800); // the plugin's hello and the answer "off, time_limit"
    assert.notEqual((await panel()).kind, 'stopped');
  });

  test('turn on again: the notice goes away', async () => {
    await turnOnAgain();
    assert.notEqual((await panel()).kind, 'stopped');
  });

  test('a bad status of the call that ended does not follow into the next call', async () => {
    // The old call is "not hearing" for 10 s. It is turned off with no "stopped" status in between
    // (a quick off and on: the service worker's stop is still waiting for the hidden page).
    await sendStatus({ state: 'reconnecting', since: NOW() - 10000, engine: 'assemblyai' });
    await waitWarning(RECONNECTING, 3000);
    await turnOff('user');
    await turnOnAgain();
    await sleep(1500); // longer than the once-a-second check
    assert.equal((await transcriptStatus()).text, '');
  });

  test('a status that breaks the contract is ignored (no engine): no warning appears', async () => {
    await sendStatus({ state: 'reconnecting', since: NOW() - 10000 });
    await sleep(1500);
    assert.equal((await transcriptStatus()).text, '');
  });

  test('error bad_key: the notice says the key is wrong', async () => {
    await sendStatus({ state: 'error', error: 'bad_key', since: NOW(), engine: 'assemblyai' });
    await turnOff('error');
    await waitNotice('the AssemblyAI key is wrong');
  });

  test('error no_funds: the notice says the account is out of funds', async () => {
    await turnOnAgain();
    await sendStatus({ state: 'error', error: 'no_funds', since: NOW(), engine: 'assemblyai' });
    await turnOff('error');
    await waitNotice('the AssemblyAI account is out of funds');
  });

  test('error network: the "stopped working" text (not in the key or funds list)', async () => {
    await turnOnAgain();
    await sendStatus({ state: 'error', error: 'network', since: NOW(), engine: 'assemblyai' });
    await turnOff('error');
    await waitNotice('speech recognition stopped working');
  });

  test('error with no reason in the last status: the same "stopped working" text', async () => {
    await turnOnAgain();
    await sendStatus({ state: 'stopped', since: NOW(), engine: 'assemblyai' }); // no error field
    await turnOff('error');
    await waitNotice('speech recognition stopped working');
  });

  test('a call that ends (stopReason call_ended) shows no notice', async () => {
    await turnOnAgain();
    await turnOff('call_ended');
    await sleep(400);
    assert.notEqual((await panel()).kind, 'stopped');
  });

  test('no errors in plugin code', () => {
    assert.deepEqual(b.problems, []);
  });
});

describe('the notice during a screen share', () => {
  let b;
  let meet;

  before(async () => {
    b = await launch({ picker: 'screen' });
    meet = await b.openMeet();
    await b.turnOn(meet);
  });

  after(async () => {
    await b?.close();
  });

  test('turned off by the time limit while the screen is shared: no notice until the share ends', async () => {
    await meet.clickSelector('#presentScreen');
    await presentedAt(meet);
    await b.evalSW(`BC.session.stop('time_limit')`);
    await sleep(400);
    assert.equal((await meet.panel()).visible, false, 'hidden while the screen is shared');
    await meet.evalMain('stopPresent()');
    const p = await waitPanel(meet, 'stopped');
    assert.match(p.text, /2 hours have passed/);
  });
});
