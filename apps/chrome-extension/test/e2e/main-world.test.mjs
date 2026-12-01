// Task 5: interception inside Meet's code (main-world.js). The test listens to __bcHints messages in
// the page world and plays the content script where needed. It stays correct when the real content
// script starts answering gate/request (task 10): timing is checked against the first answer, whoever sent it.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { launch } from './harness.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// The recorder hears a message a moment after the interception does (its listener is registered
// later, and Meet's continuation may run first): allow this much for times seen by the recorder.
const OBSERVED_SLACK_MS = 15;

// Records every __bcHints message in the page world: {at, from, frame, type, data}.
const RECORDER = `(() => {
  if (window.__bcRec) return;
  window.__bcRec = [];
  addEventListener('message', (e) => {
    const d = e.data;
    if (d && d.__bcHints === 1) window.__bcRec.push({ at: Date.now(), from: d.from, frame: d.frame, type: d.type, data: d.data });
  });
})()`;

// Plays the content script's gate answer: 100 ms after gate/request (the window takes time to close).
const autoAck = (closedWindow) => `addEventListener('message', (e) => {
  const d = e.data;
  if (!d || d.__bcHints !== 1 || d.from !== 'main' || d.type !== 'gate/request') return;
  setTimeout(() => postMessage({ __bcHints: 1, from: 'page', type: 'gate/ack', data: { id: d.data.id, closedWindow: ${closedWindow} } }, location.origin), 100);
})`;

const rec = (meet) => meet.evalMain(`window.__bcRec`);

async function waitFor(fn, timeoutMs, what) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > timeoutMs) throw new Error(`timeout: ${what}`);
    await sleep(50);
  }
}

async function openMeet(b) {
  const meet = await b.openMeet();
  await meet.evalMain(RECORDER);
  return meet;
}

const presentedAt = (meet) => waitFor(() => meet.evalMain(`window.__presentedAt`), 5000, 'Meet got the picture');

const liveSurfaces = (m) => m.data.tracks.filter((t) => t.live).map((t) => t.surface);

describe('entire screen', () => {
  let b;
  before(async () => {
    b = await launch({ picker: 'screen' });
  });
  after(async () => {
    if (b) await b.close();
  });

  test('main/ping -> main/ready with hooks; only a hidden flag in Meet globals', async () => {
    const meet = await openMeet(b);
    await meet.evalMain(`postMessage({ __bcHints: 1, from: 'page', type: 'main/ping', data: {} }, location.origin)`);
    const ready = await waitFor(
      async () => (await rec(meet)).find((m) => m.from === 'main' && m.type === 'main/ready'),
      2000,
      'main/ready'
    );
    assert.equal(ready.frame, 'top');
    assert.deepEqual(ready.data, { hooks: { gdm: true, pc: true } });
    assert.equal(await meet.evalMain(`window.__bcHintsMain === true`), true);
    assert.deepEqual(await meet.evalMain(`Object.keys(window).filter((k) => /^__bcHints/.test(k))`), []);
  });

  for (const mode of ['true', 'false', 'none']) {
    test(`picture is held by the gate (test answer: ${mode})`, async () => {
      const meet = await openMeet(b);
      if (mode !== 'none') await meet.evalMain(autoAck(mode));
      await meet.clickSelector('#presentScreen');
      const shown = await presentedAt(meet);
      const msgs = (await rec(meet)).filter((m) => m.from === 'main' || m.type === 'gate/ack');

      const choosing = msgs.findIndex((m) => m.type === 'share/snapshot' && m.data.pending === 1);
      assert.ok(choosing >= 0, 'snapshot with pending: 1');
      const reqIdx = msgs.findIndex((m, i) => i > choosing && m.type === 'gate/request');
      assert.ok(reqIdx > choosing, 'gate/request after the pending snapshot');
      const req = msgs[reqIdx];
      assert.equal(req.data.surface, 'monitor');
      assert.equal(typeof req.data.id, 'string');

      const ack = msgs.find((m) => m.type === 'gate/ack' && m.data && m.data.id === req.data.id);
      if (mode === 'none' && !ack) {
        assert.ok(shown >= req.at + 750 - OBSERVED_SLACK_MS, `no answer: held ${shown - req.at} ms, want >= 750`);
      } else {
        assert.ok(ack, 'gate/ack seen');
        if (ack.data.closedWindow === false) {
          // "Гейт", step 3: no window was closed -> the picture goes to Meet right away, without the 250 ms pause.
          assert.ok(shown >= ack.at - OBSERVED_SLACK_MS, `closedWindow false: given ${shown - ack.at} ms after the answer`);
          assert.ok(shown - ack.at < 200, `closedWindow false: given ${shown - ack.at} ms after the answer, want right away`);
        } else {
          assert.ok(shown >= ack.at + 250 - OBSERVED_SLACK_MS, `closedWindow true: given ${shown - ack.at} ms after the answer, want >= 250`);
        }
      }

      const after = msgs.slice(reqIdx).filter((m) => m.type === 'share/snapshot');
      assert.ok(after.some((m) => m.data.pending === 0 && liveSurfaces(m).includes('monitor')), 'snapshot with a live monitor track');
    });
  }

  test('stopPresent() -> snapshot without live pictures within 1 s', async () => {
    const meet = await openMeet(b);
    await meet.clickSelector('#presentScreen');
    await presentedAt(meet);
    const t0 = await meet.evalMain(`(() => { const t = Date.now(); stopPresent(); return t; })()`);
    const done = await waitFor(
      async () => (await rec(meet)).find((m) => m.type === 'share/snapshot' && m.at >= t0 && m.data.tracks.every((t) => !t.live)),
      2000,
      'snapshot without live tracks'
    );
    assert.ok(done.at - t0 <= 1000, `took ${done.at - t0} ms`);
    assert.equal(done.data.pending, 0);
  });

  test('clones of the screen picture stay tracked until they are stopped too', async () => {
    const meet = await openMeet(b);
    await meet.clickSelector('#presentScreen');
    await presentedAt(meet);
    const lastSnap = async (since) => (await rec(meet)).filter((m) => m.type === 'share/snapshot' && m.at >= since).at(-1);
    const t0 = await meet.evalMain(`(() => {
      const t = Date.now();
      const s = window.__streams[0];
      window.__clones = [s.getVideoTracks()[0].clone(), ...s.clone().getVideoTracks()];
      return t;
    })()`);
    const cloned = await waitFor(() => lastSnap(t0), 2000, 'snapshot after cloning');
    assert.deepEqual(liveSurfaces(cloned), ['monitor', 'monitor', 'monitor']);

    // The originals stop, the clones still show the screen.
    const t1 = await meet.evalMain(`(() => { const t = Date.now(); stopPresent(); return t; })()`);
    await waitFor(() => lastSnap(t1), 2000, 'snapshot after stopPresent');
    await sleep(600); // a few track polls: nothing must drop the clones
    assert.deepEqual(liveSurfaces(await lastSnap(t1)), ['monitor', 'monitor']);

    const t2 = await meet.evalMain(`(() => { const t = Date.now(); window.__clones.forEach((c) => c.stop()); return t; })()`);
    const done = await waitFor(
      async () => (await rec(meet)).find((m) => m.type === 'share/snapshot' && m.at >= t2 && m.data.tracks.every((t) => !t.live)),
      2000,
      'snapshot without live tracks'
    );
    assert.ok(done.at - t2 <= 1000, `took ${done.at - t2} ms`);
  });

  test("Meet's errors pass through unchanged; pending goes back to 0", async () => {
    const meet = await openMeet(b);
    // Bad options: the page must get Chrome's own error.
    const err = await meet.evalMain(`navigator.mediaDevices.getDisplayMedia({ video: false }).then(
      () => 'resolved', (e) => ({ type: e instanceof TypeError, message: e.message }))`);
    assert.equal(err.type, true);
    assert.match(err.message, /^Failed to execute 'getDisplayMedia' on 'MediaDevices'/);
    const snaps = (await rec(meet)).filter((m) => m.type === 'share/snapshot');
    assert.ok(snaps.some((m) => m.data.pending === 1));
    assert.equal(snaps.at(-1).data.pending, 0);
  });

  test('setFocusBehavior: late call after the gate does not throw; other errors are kept', async () => {
    const meet = await openMeet(b);
    await meet.evalMain(`(() => {
      const btn = document.createElement('button');
      btn.id = 'focusTest';
      btn.textContent = 'focus test';
      // Bottom right: the plugin's panel (the reminder in a call) sits top left and would take the click.
      btn.style.cssText = 'position: fixed; right: 8px; bottom: 8px; z-index: 2147483647;';
      document.body.append(btn);
      btn.addEventListener('click', async () => {
        const c = new CaptureController();
        const s = await navigator.mediaDevices.getDisplayMedia({ video: true, controller: c });
        const r = {};
        try {
          c.setFocusBehavior('no-focus-change');
          r.late = 'ok';
        } catch (e) {
          r.late = e.name;
        }
        try {
          c.setFocusBehavior('bogus');
          r.bad = 'ok';
        } catch (e) {
          r.bad = e.name;
        }
        window.__focus = r;
        s.getTracks().forEach((t) => t.stop());
      });
    })()`);
    await meet.clickSelector('#focusTest');
    // Too late (Chrome: InvalidStateError) is swallowed; a bad value (TypeError) still reaches Meet.
    assert.deepEqual(await waitFor(() => meet.evalMain(`window.__focus`), 5000, 'focus test'), { late: 'ok', bad: 'TypeError' });
  });

  test('breakHook() -> hook/lost within 4 s; main/ready then says gdm: false', async () => {
    const meet = await openMeet(b);
    const t0 = await meet.evalMain(`(() => { const t = Date.now(); breakHook(); return t; })()`);
    const lost = await waitFor(
      async () => (await rec(meet)).find((m) => m.from === 'main' && m.type === 'hook/lost'),
      5000,
      'hook/lost'
    );
    assert.ok(lost.at - t0 <= 4000, `took ${lost.at - t0} ms`);
    await meet.evalMain(`postMessage({ __bcHints: 1, from: 'page', type: 'main/ping', data: {} }, location.origin)`);
    const ready = await waitFor(
      async () => (await rec(meet)).find((m) => m.type === 'main/ready' && m.at >= lost.at),
      2000,
      'main/ready'
    );
    assert.equal(ready.data.hooks.gdm, false);
  });

  test('call/pc: connected > 0 in a call, connected: 0 within 3 s after leaveCall()', async () => {
    const meet = await openMeet(b);
    // The fake Meet may connect before the recorder is installed, so join once more the way Meet
    // does (new RTCPeerConnection), and let leaveCall() close these connections too.
    await waitFor(() => meet.evalMain(`Array.isArray(window.__pcs)`), 10000, 'fake Meet call');
    await meet.evalMain(`(async () => {
      const a = new RTCPeerConnection();
      const b = new RTCPeerConnection();
      a.onicecandidate = (e) => e.candidate && b.addIceCandidate(e.candidate);
      b.onicecandidate = (e) => e.candidate && a.addIceCandidate(e.candidate);
      a.createDataChannel('y');
      await a.setLocalDescription(await a.createOffer());
      await b.setRemoteDescription(a.localDescription);
      await b.setLocalDescription(await b.createAnswer());
      await a.setRemoteDescription(b.localDescription);
      window.__pcs.push(a, b);
    })()`);
    const up = await waitFor(
      async () => (await rec(meet)).find((m) => m.type === 'call/pc' && m.data.connected > 0),
      10000,
      'call/pc connected'
    );
    assert.equal(up.frame, 'top');
    const t0 = await meet.evalMain(`(() => { const t = Date.now(); leaveCall(); return t; })()`);
    const down = await waitFor(
      async () => (await rec(meet)).find((m) => m.type === 'call/pc' && m.at >= t0 && m.data.connected === 0),
      4000,
      'call/pc connected: 0'
    );
    assert.ok(down.at - t0 <= 3000, `took ${down.at - t0} ms`);
  });

  test('no errors in plugin contexts', () => {
    assert.deepEqual(b.problems, []);
  });
});

describe('tab', () => {
  let b;
  before(async () => {
    b = await launch({ picker: 'tab' });
  });
  after(async () => {
    if (b) await b.close();
  });

  test('tab picture is not held: no gate/request, given within 100 ms', async () => {
    await b.openDemo(); // the tab the picker selects
    const meet = await openMeet(b);
    // #presentScreen asks {video: true}. #present adds preferCurrentTab, and then Chrome's
    // auto-select by title never answers (checked 01.12.2026: the request stays pending).
    await meet.clickSelector('#presentScreen');
    const shown = await presentedAt(meet);
    const msgs = await rec(meet);
    assert.ok(msgs.some((m) => m.type === 'share/snapshot' && m.data.pending === 1), 'snapshot with pending: 1');
    assert.equal(msgs.filter((m) => m.type === 'gate/request').length, 0);
    const chosen = msgs.find((m) => m.type === 'share/snapshot' && liveSurfaces(m).includes('browser'));
    assert.ok(chosen, 'snapshot with a live browser track');
    assert.equal(chosen.data.pending, 0);
    assert.ok(shown - chosen.at < 100, `given ${shown - chosen.at} ms after the choice`);
  });

  test('no errors in plugin contexts', () => {
    assert.deepEqual(b.problems, []);
  });
});
