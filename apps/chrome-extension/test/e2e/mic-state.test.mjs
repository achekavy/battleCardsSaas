// Task 8: the microphone of Meet's call (main-world.js → controller.js → service worker) in the fake Meet tab.
// The fake Meet sends its microphone over a loopback connection; the test mutes, unmutes, drops and leaves.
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

const LABEL = 'Fake Default Audio Input';

describe('microphone of the call', () => {
  let b;
  let meet;

  // The last mic/state the service worker received: {sending, label}, or null.
  const last = () => b.evalSW('globalThis.__micSeen.at(-1) ?? null');
  // Waits until the last mic/state says `sending`; `label` is checked only when given.
  const waitState = (sending, label, timeoutMs, what) =>
    waitFor(
      async () => {
        const l = await last();
        return l && l.sending === sending && (label === undefined || l.label === label) ? l : null;
      },
      timeoutMs,
      what
    );

  before(async () => {
    b = await launch();
    await b.setTestMode(true);
    // Listener first: the page's first mic/state (before the call) must not be missed.
    await b.evalSW(`(() => {
      globalThis.__micSeen = [];
      chrome.runtime.onMessage.addListener((m) => {
        if (m && m.type === 'mic/state') __micSeen.push(m.payload);
      });
      return true;
    })()`);
    meet = await b.openMeet();
  });

  after(async () => {
    await b?.close();
  });

  test('in a call: the service worker hears sending with the Meet microphone label', async () => {
    await waitFor(
      () => meet.evalMain(`(window.__pcs || []).some((pc) => pc.connectionState === 'connected')`),
      10000,
      'fake Meet call connected'
    );
    await waitState(true, LABEL, 5000, 'mic/state sending: true');
  });

  test('mute, unmute, drop: sending follows within 1 s; the page keeps the same track', async () => {
    await meet.evalMain('muteMic()');
    await waitState(false, '', 1500, 'muted: sending false, no label');

    await meet.evalMain('unmuteMic()');
    await waitState(true, LABEL, 1500, 'unmuted: sending true');
    // The call's sender still has the track the page got from getUserMedia: the page is unchanged.
    assert.equal(await meet.evalMain('__micSender.track === __mic && __mic.readyState === "live"'), true);

    await meet.evalMain('dropMic()');
    await waitState(false, LABEL, 1500, 'dropped: sending false, track still live');
  });

  test('the wrapper passes getUserMedia through: a refusal reaches the page as the same error, a grant as a normal stream', async () => {
    // {} asks for nothing: the browser rejects with TypeError. The wrapper must not swallow or change it.
    assert.equal(await meet.evalMain(`navigator.mediaDevices.getUserMedia({}).then(() => 'resolved', (e) => e.name)`), 'TypeError');
    // A grant: a real MediaStream with exactly the one live audio track asked for.
    assert.equal(
      await meet.evalMain(`navigator.mediaDevices.getUserMedia({ audio: true }).then((s) => {
        const ok = s instanceof MediaStream && s.getTracks().length === 1 && s.getAudioTracks()[0].readyState === 'live';
        s.getTracks().forEach((t) => t.stop());
        return ok;
      })`),
      true
    );
  });

  test('leaving the call: sending false', async () => {
    await meet.evalMain('leaveCall()');
    await waitState(false, undefined, 3000, 'after leaveCall(): sending false');
  });

  test('journal (test mode) keeps the details: raw signals, one of them marks Meet’s microphone', async () => {
    const entries = await waitFor(
      async () => {
        const e = (await b.diagLog()).filter((x) => x.type === 'mic/state');
        return e.some((x) => x.data?.sending === true) ? e : null;
      },
      3000,
      'mic/state in the journal'
    );
    for (const e of entries) {
      assert.equal(typeof e.data.sending, 'boolean');
      assert.ok(Array.isArray(e.data.detail.senders), 'detail.senders');
      assert.ok(Array.isArray(e.data.detail.mics), 'detail.mics');
    }
    const inCall = entries.find((x) => x.data.sending === true);
    assert.equal(inCall.data.detail.senders.some((s) => s.isMeetMic === true), true, JSON.stringify(inCall.data.detail));
  });
});

// The shared tab's audio is sent to the call too, but it is not the manager's microphone (main-world.js).
describe('microphone of the call while a tab is shared with its sound', () => {
  let b;
  let meet;
  const last = () => b.evalSW('globalThis.__micSeen.at(-1) ?? null');

  before(async () => {
    b = await launch({ picker: 'tab' });
    await b.evalSW(`(() => {
      globalThis.__micSeen = [];
      chrome.runtime.onMessage.addListener((m) => {
        if (m && m.type === 'mic/state') __micSeen.push(m.payload);
      });
      return true;
    })()`);
    meet = await b.openMeet();
    await b.openDemo(); // the tab the picker selects
    await b.evalSW(`chrome.tabs.update(${await meet.tabId()}, { active: true }).then(() => true)`);
  });

  after(async () => {
    await b?.close();
  });

  test('the microphone is off in Meet: the shared tab’s audio does not make it "sending"', async () => {
    await waitFor(
      () => meet.evalMain(`(window.__pcs || []).some((pc) => pc.connectionState === 'connected')`),
      10000,
      'fake Meet call connected'
    );
    await waitFor(async () => (await last())?.sending === true, 5000, 'sending: true in the call');

    await meet.evalMain('dropMic()'); // the microphone track stays live and enabled, Meet stops sending it
    await waitFor(async () => (await last())?.sending === false, 1500, 'dropped: sending false');

    await meet.clickSelector('#presentAudio');
    await waitFor(() => meet.evalMain('window.__presentedAt !== null'), 10000, 'tab shared');
    assert.equal(await meet.evalMain('sendShareAudio()'), true, 'the shared tab has an audio track');
    // The call now sends a live, enabled audio track: the tab's sound.
    assert.equal(
      await meet.evalMain(`__pcs[0].getSenders().some((s) => s.track && s.track.kind === 'audio' && s.track.readyState === 'live' && s.track.enabled)`),
      true
    );
    await sleep(1500); // three polls
    assert.equal((await last()).sending, false, JSON.stringify(await last()));

    // The microphone goes back to the call: sending again, so the poll is alive and the check above is not empty.
    await meet.evalMain('restoreMic()');
    await waitFor(async () => (await last())?.sending === true, 1500, 'restored: sending true');
  });
});
