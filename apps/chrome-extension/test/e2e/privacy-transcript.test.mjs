import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startFakeAssemblyAI } from '../helpers/fake-assemblyai.mjs';
import { launch } from './harness.mjs';
import {
  OBSERVED_SLACK_MS, bringToFront, noProblems, presentedAt, session, startTimeline, timeline, toTab,
  turnOnWithWindow, waitFor, waitNoWindow, waitPanel, waitWinMode, win,
} from './privacy-helpers.mjs';

const PROBE = 'Violet zebra';
const EARLIER = 'Earlier synthetic speech';
const CARD_PHRASE = 'Optimove is cheaper';
const CARD = 'optimove.price';
const BAR = 'Presentation mode: everyone sees hints and transcript';

async function startCall(t, picker, layout) {
  const srv = await startFakeAssemblyAI();
  t.after(() => srv.stop());
  // The fake media UI would auto-select a screen instead of waiting for the demo tab.
  const b = await launch({ picker });
  t.after(() => b.close());
  await b.send('Browser.grantPermissions', { origin: `chrome-extension://${b.extId}`, permissions: ['audioCapture'] });
  await b.evalSW(`BC.config.ASSEMBLYAI_URL = ${JSON.stringify(srv.url)};
    BC.config.ASSEMBLYAI_TOKEN_URL = ${JSON.stringify(srv.tokenUrl)};
    chrome.storage.local.set({ assemblyaiKey: 'test-key', devAudioOff: false })`);
  const meet = await b.openMeet();
  await waitFor(() => meet.evalMain('(window.__pcs || []).some((pc) => pc.connectionState === "connected")'), 10000, 'fake Meet connected');
  await startTimeline(meet);
  const tabId = await meet.tabId();
  // Register the fake microphone before starting the call, as in audio-flow.test.mjs.
  await b.setTestMode(true);
  const menu = await b.openExtPage('pages/popup.html', { newWindow: true });
  try {
    const answer = await menu.eval(`chrome.runtime.sendMessage({ to: 'sw', type: 'audio/stream-id', payload: { tabId: ${tabId}, source: 'device' } })`);
    assert.equal(answer.ok, true, JSON.stringify(answer));
  } finally {
    await menu.close();
    await b.setTestMode(false);
  }
  await b.evalSW('BC.diagLog.clear()'); // Discard diagnostics from fake-device setup before sending any speech.
  await turnOnWithWindow(b, meet);
  if (layout === 'expanded') {
    await meet.evalMain("documentPictureInPicture.window.document.querySelector('.transcript-toggle').click()");
  }
  await waitFor(() => srv.connections[0]?.audioBytes > 0, 10000, 'live audio to fake AssemblyAI');
  async function say(phrase) {
    assert.equal(await b.evalSW("chrome.storage.local.get('testMode').then((r) => r.testMode)"), false);
    srv.say(0, phrase);
    await waitFor(() => meet.evalIso(`BC.controller.transcript().some((row) => row.text === ${JSON.stringify(phrase)})`), 5000, `history receives ${phrase}`);
  }
  await say(CARD_PHRASE);
  await say(EARLIER);
  await waitFor(async () => (await win(meet))?.expanded.includes(CARD), 5000, 'card from real recognition');
  await waitTranscript(b, meet, layout, EARLIER);
  return { b, meet, say, srv };
}

test('speech indicator starts before text, follows either track and goes still in silence', async (t) => {
  const { b, meet, srv } = await startCall(t, undefined, 'compact');
  await waitFor(() => srv.connections.length === 2 && srv.connections.every((c) => c.audioBytes > 0),
    10000, 'both fake AssemblyAI tracks receive audio');
  const url = `chrome-extension://${b.extId}/pages/call-transcript.html`;
  const { targetId } = await waitFor(async () => (await b.send('Target.getTargets')).targetInfos.find((t) =>
    t.type === 'iframe' && t.url === url), 4000, 'transcript iframe');
  const { sessionId } = await b.send('Target.attachToTarget', { targetId, flatten: true });
  const inFrame = (expr) => b.evalIn(sessionId, expr);
  const waitLabel = (label) => waitFor(() => inFrame(`
    document.querySelector('#voice-indicator').getAttribute('aria-label') === ${JSON.stringify(label)}
  `), 4000, label);
  const compact = () => inFrame("document.querySelector('#compact').textContent");
  await waitLabel('No speech detected');
  const before = await compact();
  srv.startSpeech(0);
  await waitLabel('Speech detected');
  assert.equal(await compact(), before, 'speech activity does not require a transcript update');
  assert.equal(await inFrame("getComputedStyle(document.querySelector('#voice-indicator span')).animationName"), 'voice-pulse');
  await inFrame(`(() => {
    const indicator = document.querySelector('#voice-indicator');
    globalThis.speechChanges = [];
    new MutationObserver(() => speechChanges.push(indicator.hasAttribute('data-speaking')))
      .observe(indicator, { attributes: true, attributeFilter: ['data-speaking'] });
  })()`);

  srv.startSpeech(1);
  srv.say(0, 'End of the lead speech');
  await waitFor(async () => (await compact()).includes('End of the lead speech'), 4000, 'lead final');
  await waitLabel('Speech detected');
  await meet.evalMain("documentPictureInPicture.window.document.querySelector('.transcript-toggle').click()");
  await waitTranscript(b, meet, 'expanded', 'End of the lead speech');
  assert.equal(await inFrame("document.querySelector('#voice-indicator').hasAttribute('data-speaking')"), true);
  assert.equal(await meet.evalMain("!!documentPictureInPicture.window.document.querySelector('#voice-indicator')"), false);

  srv.say(1, 'End of the manager speech');
  await waitTranscript(b, meet, 'expanded', 'End of the manager speech');
  await waitLabel('No speech detected');
  assert.deepEqual(await inFrame('speechChanges'), [false], 'finishing the lead turn did not interrupt the indicator');
  assert.equal(await inFrame("getComputedStyle(document.querySelector('#voice-indicator span')).animationName"), 'none');
  srv.startSpeech(1);
  await waitLabel('Speech detected');
  srv.dropAll();
  await waitLabel('No speech detected');
  noProblems(b);
});

async function waitTranscript(b, meet, layout, phrase, { markProbe = false } = {}) {
  const selector = layout === 'compact' ? '#compact' : '#history';
  const url = `chrome-extension://${b.extId}/pages/call-transcript.html`;
  assert.equal((await win(meet))?.layout, layout);
  const frame = await waitFor(async () => (await b.send('Target.getTargets')).targetInfos.find((t) => t.type === 'iframe' && t.url === url), 4000, 'transcript iframe');
  const { sessionId } = await b.send('Target.attachToTarget', { targetId: frame.targetId, flatten: true });
  try {
    await waitFor(() => b.evalIn(sessionId, `(() => {
      const view = document.querySelector('${selector}');
      return !view.hidden && view.innerText.includes(${JSON.stringify(phrase)});
    })()`), 4000, `${layout} transcript renders ${phrase}`);
    if (markProbe) {
      // Mark the probe's glyph area only. A clipped phrase must not leave a visible marker.
      assert.equal(await b.evalIn(sessionId, `(() => {
        const view = document.querySelector('${selector}');
        const speech = document.createTreeWalker(view, NodeFilter.SHOW_TEXT);
        const probe = ${JSON.stringify(PROBE)};
        while (speech.nextNode()) {
          const node = speech.currentNode;
          const start = node.data.indexOf(probe);
          if (start < 0) continue;
          const range = new Range();
          range.setStart(node, start);
          range.setEnd(node, start + probe.length);
          const rect = range.getBoundingClientRect();
          const clip = view.getBoundingClientRect();
          if (rect.left < clip.left || rect.right > clip.right || rect.top < clip.top || rect.bottom > clip.bottom) return false;
          const style = document.createElement('style');
          style.textContent = '::highlight(privacy-probe) { background-color: #ff00d4; }';
          document.head.append(style);
          CSS.highlights.set('privacy-probe', new Highlight(range));
          return true;
        }
        return false;
      })()`), true, 'the marked probe is inside the visible transcript');
    }
  } finally {
    await b.send('Target.detachFromTarget', { sessionId });
  }
}

async function capturedTabFrames(meet, marker, count) {
  return meet.evalMain(`(async () => {
    const video = document.createElement('video');
    video.muted = true;
    video.srcObject = window.__streams.at(-1);
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    try {
      return await new Promise((resolve, reject) => {
        const frames = [];
        let request;
        const timeout = setTimeout(() => reject(new Error('expected ${marker} in ${count} tab frames; got ' + frames.length)), 5000);
        const sample = () => {
          canvas.width = 350;
          canvas.height = Math.ceil(video.videoHeight * 350 / video.videoWidth);
          ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
          const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
          let probe = 0;
          let reference = 0;
          for (let i = 0; i < pixels.length; i += 4) {
            const r = pixels[i];
            const g = pixels[i + 1];
            const b = pixels[i + 2];
            if (r > 210 && g < 45 && b > 155) probe++;
            if (r < 45 && g > 200 && b > 155) reference++;
          }
          if ((${marker === 'probe' ? 'probe' : 'reference'}) > 100) frames.push({ probe, reference });
          if (frames.length === ${count}) {
            clearTimeout(timeout);
            resolve({ frames, surface: video.srcObject.getVideoTracks()[0].getSettings().displaySurface });
          } else {
            request = video.requestVideoFrameCallback(sample);
          }
        };
        request = video.requestVideoFrameCallback(sample);
        video.play().catch((error) => {
          clearTimeout(timeout);
          video.cancelVideoFrameCallback(request);
          reject(error);
        });
      });
    } finally {
      video.srcObject = null;
    }
  })()`);
}

const stopShare = (meet) => meet.evalMain('stopPresent()');
const assertQuietLog = async (b) => assert.deepEqual(await b.evalSW('BC.diagLog.read()'), [], 'ordinary calls do not log synthetic speech');
const liveScreen = (meet) => meet.evalMain(`window.__streams.some((stream) => stream.active &&
  stream.getVideoTracks().some((track) => track.readyState === 'live' && track.getSettings().displaySurface === 'monitor'))`);

for (const layout of ['compact', 'expanded']) {
  test(`private ${layout} transcript while choosing, sharing a tab and tracking is unknown`, { timeout: 45000 }, async (t) => {
    const { b, meet, say } = await startCall(t, 'tab', layout);
    const start = (await timeline(meet)).length;
    await meet.clickSelector('#presentScreen');
    const blank = await waitWinMode(meet, 'blank');
    assert.deepEqual([blank.transcript, blank.expanded, blank.rows, blank.text.trim()], [false, [], [], '']);
    await say('Words from the chooser');
    assert.equal((await win(meet)).transcript, false);
    assert.equal((await meet.panel()).visible, false);
    const draws = (await timeline(meet)).slice(start).filter((e) => e.type === 'win:draw');
    const blankAt = draws.findIndex((e) => e.data.mode === 'blank');
    assert.ok(blankAt >= 0);
    assert.ok(draws.slice(blankAt).every((e) => e.data.mode === 'blank' && !e.data.transcript && e.data.cards === 0));

    const demo = await b.openDemo();
    await demo.eval("document.body.style.backgroundColor = '#ff00d4'");
    await presentedAt(meet);
    const positive = await capturedTabFrames(meet, 'probe', 1);
    assert.equal(positive.surface, 'browser', 'the marked demo tab is the captured surface');
    await waitWinMode(meet, 'normal');
    await waitTranscript(b, meet, layout, 'Words from the chooser');
    await say('Words during tab sharing');
    await say(PROBE);
    await waitTranscript(b, meet, layout, PROBE, { markProbe: true });
    assert.ok((await win(meet)).expanded.includes(CARD));
    // The new background identifies frames captured after the in-window probe was marked.
    await demo.eval(`(() => {
      document.body.style.backgroundColor = '#00ffd4';
      let x = 0;
      setInterval(() => { document.body.style.borderLeft = (x++ % 2 + 1) + 'px solid black'; }, 100);
    })()`);
    const negative = await capturedTabFrames(meet, 'reference', 3);
    assert.equal(negative.surface, 'browser');
    for (const frame of negative.frames) assert.equal(frame.probe, 0, 'the transcript probe is absent from the shared tab');

    await meet.evalMain('breakHook()');
    await waitNoWindow(meet, 5000);
    assert.equal((await toTab(b, meet, 'page/status')).share.state, 'unknown');
    await say('Words with unknown tracking');
    assert.equal((await win(meet))?.transcript ?? false, false);
    assert.equal((await meet.panel()).visible, false);
    await stopShare(meet);
    await assertQuietLog(b);
    noProblems(b);
  });

  test(`private ${layout} transcript on the entire screen and in presentation mode`, { timeout: 45000 }, async (t) => {
    const { b, meet, say } = await startCall(t, 'screen', layout);
    const setPresentation = async (on) => {
      // Use the same session entry point as privacy-presentation.test: the real menu is tabless.
      const result = await b.evalSW(`BC.session.get().then(({ callId }) => BC.session.setPresentation({ on: ${on}, callId }))`);
      assert.equal(result.presentation, on || undefined);
    };
    const start = (await timeline(meet)).length;
    await meet.clickSelector('#presentScreen');
    const shown = await presentedAt(meet);
    await waitNoWindow(meet);
    const events = (await timeline(meet)).slice(start);
    const request = events.find((e) => e.type === 'main:gate/request');
    const blank = events.find((e) => e.type === 'win:draw' && e.data.mode === 'blank');
    const ack = events.find((e) => e.type === 'page:gate/ack' && e.data.id === request?.data.id);
    assert.ok(blank && events.indexOf(blank) < events.indexOf(request));
    assert.deepEqual([blank.data.transcript, blank.data.cards, blank.data.text], [false, 0, 0]);
    assert.equal(ack?.data.closedWindow, true);
    const closed = events.findIndex((e) => e.type === 'win:closed');
    assert.ok(closed > events.indexOf(request) && closed < events.indexOf(ack));
    assert.ok(events.slice(events.indexOf(blank), closed).every((e) => e.type !== 'win:draw' || !e.data.transcript));
    assert.ok(shown >= ack.at + 250 - OBSERVED_SLACK_MS, 'the screen feed waits for the gate delay');
    assert.equal(await liveScreen(meet), true);
    await say('Words hidden during screen sharing');
    assert.equal((await meet.pip()).open, false);
    assert.equal((await meet.panel()).visible, false);
    await stopShare(meet);
    await waitPanel(meet, 'offer-after-share');
    await meet.clickPanelButton('Show hints');
    await waitWinMode(meet, 'normal');
    await waitTranscript(b, meet, layout, 'Words hidden during screen sharing');

    await setPresentation(true);
    await waitFor(async () => (await win(meet))?.text.startsWith(BAR), 3000, 'presentation warning');
    await meet.clickSelector('#presentScreen');
    await presentedAt(meet);
    await say('Words in presentation mode');
    await waitTranscript(b, meet, layout, 'Words in presentation mode');
    if (layout === 'expanded') await waitTranscript(b, meet, layout, EARLIER);
    const presented = await win(meet);
    assert.ok(presented.expanded.includes(CARD));
    assert.ok(presented.text.startsWith(BAR));
    assert.equal(await liveScreen(meet), true);

    await setPresentation(false);
    await waitNoWindow(meet, 500);
    assert.equal((await meet.panel()).visible, false);
    await say('Words after turning off presentation mode');
    assert.equal(await liveScreen(meet), true, 'screen sharing continues when the PiP closes');
    await stopShare(meet);
    await waitPanel(meet, 'offer-after-share');
    await meet.clickPanelButton('Show hints');
    await waitWinMode(meet, 'normal');
    await waitTranscript(b, meet, layout, 'Words after turning off presentation mode');
    assert.ok((await win(meet)).expanded.includes(CARD));

    const { callId } = await session(b);
    await b.evalSW("BC.session.stop('user')");
    await waitNoWindow(meet);
    await bringToFront(b, meet);
    await turnOnWithWindow(b, meet);
    assert.notEqual((await session(b)).callId, callId);
    assert.deepEqual(await meet.evalIso('BC.controller.transcript()'), []);
    await waitTranscript(b, meet, 'compact', 'Listening…');
    await assertQuietLog(b);
    noProblems(b);
  });
}
