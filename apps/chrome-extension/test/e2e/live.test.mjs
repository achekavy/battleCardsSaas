// Task 11: the live transcript page (PRD 2, section 6). Real Chrome: the fake Meet call, the fake AssemblyAI,
// the page opened as a plugin page. The steps share one browser: each one starts from the state the one before it left.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { launch, sleep } from './harness.mjs';
import { startFakeAssemblyAI } from '../helpers/fake-assemblyai.mjs';

const KEY = 'test-key';

async function waitFor(fn, timeoutMs, what) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > timeoutMs) throw new Error(`timeout: ${what}`);
    await sleep(100);
  }
}

describe('live transcript: lines by speaker, drafts, test mode', () => {
  let b;
  let srv;
  let meet;
  let live;

  const lineTexts = () => live.eval(`[...document.querySelectorAll('#lines .line')].map((el) => el.textContent)`);
  const lineCount = () => live.eval(`document.querySelectorAll('#lines .line').length`);

  // The menu's part of Turn on: the test microphone as the tab's sound, sent before the session starts.
  async function turnOnCall() {
    const tabId = await meet.tabId();
    const menu = await b.openExtPage('pages/popup.html', { newWindow: true });
    try {
      const r = await menu.eval(
        `chrome.runtime.sendMessage({ to: 'sw', type: 'audio/stream-id', payload: { tabId: ${tabId}, source: 'device' } })`
      );
      assert.equal(r.ok, true, JSON.stringify(r));
    } finally {
      await menu.close();
    }
    return b.turnOn(meet);
  }

  before(async () => {
    srv = await startFakeAssemblyAI();
    b = await launch({ audio: true });
    await b.setTestMode(true);
    await b.evalSW(`(() => {
      BC.config.ASSEMBLYAI_URL = ${JSON.stringify(srv.url)};
      BC.config.ASSEMBLYAI_TOKEN_URL = ${JSON.stringify(srv.tokenUrl)};
      return chrome.storage.local.set({ assemblyaiKey: '${KEY}' });
    })()`);
    meet = await b.openMeet();
    await waitFor(
      () => meet.evalMain(`(window.__pcs || []).some((pc) => pc.connectionState === 'connected')`),
      10000,
      'fake Meet call connected'
    );
  });

  after(async () => {
    if (live) await live.close();
    if (b) await b.close();
    if (srv) await srv.stop();
  });

  test('the page opens in test mode: no notice, the transcriber has not started', async () => {
    live = await b.openExtPage('pages/live.html', { newWindow: true });
    await waitFor(() => live.eval(`document.getElementById('status').textContent === 'Transcriber: not started'`), 5000, 'page loaded');
    assert.equal(await live.eval(`document.getElementById('off').hidden`), true);
    assert.equal(await lineCount(), 0);
  });

  test('turn on: the status shows live; speech on the tab is a Lead line, one line after its drafts', async () => {
    await turnOnCall();
    await waitFor(() => live.eval(`document.getElementById('status').textContent === 'Transcriber: live'`), 10000, 'status live');
    // Both sessions must be up and taking audio before the engine speaks (as in audio-flow): a turn sent earlier is lost.
    await waitFor(() => srv.connections.length === 2 && srv.connections.every((c) => c.audioBytes > 0), 10000, 'two live sessions');
    srv.say(0, 'Optimove is cheaper');
    const lines = await waitFor(async () => {
      const t = await lineTexts();
      return t.some((x) => x.includes('Optimove is cheaper')) ? t : null;
    }, 10000, 'lead line');
    // The engine sent drafts word by word and then the final turn: one line on the page, not one per draft.
    assert.equal(lines.filter((x) => x.includes('Optimove')).length, 1, JSON.stringify(lines));
    assert.match(lines.find((x) => x.includes('Optimove')), /^\d{2}:\d{2}:\d{2} Lead: Optimove is cheaper \(-?\d+\.\d s\)$/);
    assert.equal(await live.eval(`document.querySelectorAll('#lines .draft').length`), 0);
  });

  test('speech on the microphone is a Manager line', async () => {
    srv.say(1, 'We close in May');
    await waitFor(async () => (await lineTexts()).some((x) => x.includes('Manager: We close in May')), 10000, 'manager line');
  });

  test('a draft is replaced by the next draft of its track; a final fixes it; an empty draft removes it', async () => {
    const send = (seg) => b.evalSW(`BC.transcript.accept('TranscriptSegment', ${JSON.stringify(seg)})`);
    const now = Date.now();
    const seg = (track, text, isFinal, startMs = now) => ({ track, text, isFinal, startMs, endMs: startMs + 500, receivedAt: now, engine: 'assemblyai' });
    assert.deepEqual(await send(seg('lead', 'Opt', false)), []);
    assert.deepEqual(await send(seg('lead', 'Optimove is', false)), []);
    await waitFor(async () => (await live.eval(`document.querySelector('#lines .draft')?.textContent ?? ''`)).includes('Optimove is'), 3000, 'draft replaced');
    assert.equal(await live.eval(`document.querySelectorAll('#lines .draft').length`), 1);
    assert.deepEqual(await send(seg('lead', 'Optimove is cheaper', true)), []);
    await waitFor(async () => (await live.eval(`document.querySelectorAll('#lines .draft').length`)) === 0, 3000, 'final fixes the line');
    assert.equal((await lineTexts()).filter((x) => x.includes('Optimove')).length, 2, 'the earlier phrase and this one');
    // The next phrase of the same track is a new draft line: the final line above stays as it is.
    assert.deepEqual(await send(seg('lead', 'Next one', false)), []);
    await waitFor(async () => (await lineTexts()).some((x) => x.includes('Next one')), 3000, 'next draft line');
    assert.equal((await lineTexts()).filter((x) => x.includes('Optimove is cheaper')).length, 2);
    assert.equal(await live.eval(`document.querySelectorAll('#lines .draft').length`), 1);
    assert.deepEqual(await send(seg('lead', 'Next one', true)), []);
    await waitFor(async () => (await live.eval(`document.querySelectorAll('#lines .draft').length`)) === 0, 3000, 'next phrase final');

    await send(seg('rep', 'Pricing', false));
    await waitFor(async () => (await live.eval(`document.querySelectorAll('#lines .draft').length`)) === 1, 3000, 'manager draft');
    await send(seg('rep', '', false));
    await waitFor(async () => (await live.eval(`document.querySelectorAll('#lines .draft').length`)) === 0, 3000, 'empty draft removed');
    assert.equal((await lineTexts()).some((x) => x.includes('Pricing')), false);
  });

  test('the page keeps at most 500 lines', async () => {
    await b.evalSW(`(() => {
      const now = Date.now();
      for (let i = 0; i < 510; i++) {
        BC.transcript.accept('TranscriptSegment', { track: 'lead', text: 'line ' + i, isFinal: true, startMs: now, endMs: now, receivedAt: now, engine: 'assemblyai' });
      }
      return true;
    })()`);
    await waitFor(async () => (await lineCount()) === 500, 5000, '500 lines');
    assert.ok((await lineTexts()).at(-1).includes('line 509'));
  });

  test('test mode off: the page says so and the feed stops; a new page gets no lines', async () => {
    await b.setTestMode(false);
    await waitFor(() => live.eval(`!document.getElementById('off').hidden`), 3000, 'off notice');
    assert.equal(await live.eval(`document.getElementById('off').textContent`), 'Test mode is off.');
    await live.close();
    live = null;

    const page = await b.openExtPage('pages/live.html', { newWindow: true });
    try {
      await waitFor(() => page.eval(`!document.getElementById('off').hidden`), 3000, 'off notice on a new page');
      srv.say(0, 'Nobody should see this');
      await sleep(1500);
      assert.equal(await page.eval(`document.querySelectorAll('#lines .line').length`), 0);
    } finally {
      await page.close();
    }
    await b.setTestMode(true);
  });

  test('no plugin errors', async () => {
    await b.evalSW(`BC.session.stop('user')`);
    assert.deepEqual(b.problems, []);
  });
});
