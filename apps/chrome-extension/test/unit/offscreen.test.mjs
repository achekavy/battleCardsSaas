// Hidden page status (PRD 2, "Скрытая страница"): the call's TranscriberStatus from its tracks.
// Tracks and audio are stubs here; the real page runs in test/e2e/offscreen.test.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadScripts } from '../helpers/load-scripts.mjs';

delete globalThis.BC;
let listener = null;
const sent = [];
globalThis.chrome = {
  runtime: {
    onMessage: { addListener: (fn) => (listener = fn) },
    sendMessage: async (m) => sent.push(m),
  },
};
const BC = loadScripts(['extension/shared/contracts.js']);

// Stub tracks: the test sets each one's status and calls its onStatus, as track-stream would.
// `events` records stops in order; `stopGate` (when set) holds every track's stop() until resolved.
const tracks = {};
const events = [];
let stopGate = null;
BC.trackStream = {
  create: ({ track, onStatus, onSegment }) => {
    const t = { st: { state: 'idle', since: 0 }, start() {}, audioSeconds: () => 0 };
    t.stop = async () => {
      events.push(`${track}:stop`);
      if (stopGate) await stopGate;
      events.push(`${track}:stopped`);
    };
    t.status = () => ({ ...t.st });
    t.set = (st) => {
      t.st = st;
      onStatus(st);
    };
    t.segment = onSegment;
    tracks[track] = t;
    return t;
  },
};
// A capture's stop() acts once, as in audio.js.
const once = (event) => {
  let done = false;
  return () => {
    if (!done) events.push(event);
    done = true;
  };
};
BC.audio = {
  startLead: async () => ({ stop: once('capture:lead'), onEnded() {} }),
  startMic: async () => ({ stop: once('capture:mic'), onEnded() {}, found: true }),
  close: async () => {},
};
loadScripts(['extension/offscreen/offscreen.js']);

test('track segments keep the callId of their own connection after a new call starts', async () => {
  const start = (callId) => send('audio/start', {
    callId,
    lead: { kind: 'device' },
    mic: { sending: false, label: '' },
    engine: {},
  });
  await start('old-call');
  const oldTrack = tracks.lead;
  await send('audio/stop', { callId: 'old-call' });
  await start('new-call');
  const newTrack = tracks.lead;

  oldTrack.segment({ track: 'lead', text: 'late final', isFinal: true });
  newTrack.segment({ track: 'lead', text: 'current', isFinal: true });
  assert.equal(sent.at(-2).payload.callId, 'old-call');
  assert.equal(sent.at(-1).payload.callId, 'new-call');
});

const send = (type, payload) =>
  new Promise((resolve) => listener({ to: 'offscreen', type, payload }, {}, resolve));
const statuses = () => sent.filter((m) => m.type === 'TranscriberStatus').map((m) => m.payload);

test('a slow first connection: "reconnecting" keeps `since` of the start, so "not hearing" is not delayed', async () => {
  const reply = await send('audio/start', {
    callId: 'c1',
    lead: { kind: 'device' },
    mic: { sending: false, label: '' },
    engine: {},
  });
  assert.equal(reply.ok, true);
  // The token request hung for TOKEN_TIMEOUT_MS: the track stays down since its start (T0 = 1000).
  tracks.lead.set({ state: 'connecting', since: 1000 });
  tracks.lead.set({ state: 'reconnecting', error: 'network', since: 1000 });
  assert.deepEqual(statuses(), [
    { state: 'connecting', engine: 'assemblyai', since: 1000 },
    { state: 'reconnecting', engine: 'assemblyai', since: 1000, error: 'network' },
  ]);
  // Live, then a drop: the new outage starts with the drop.
  tracks.lead.set({ state: 'live', since: 20_000 });
  tracks.lead.set({ state: 'reconnecting', error: 'network', since: 30_000 });
  assert.deepEqual(statuses().slice(2), [
    { state: 'live', engine: 'assemblyai', since: 20_000 },
    { state: 'reconnecting', engine: 'assemblyai', since: 30_000, error: 'network' },
  ]);
});

test('audio/stop frees the capture before waiting for the engine: a quick Turn on can capture the tab again', async () => {
  await send('audio/stop', {}); // the call of the test above, if any
  const reply = await send('audio/start', {
    callId: 'c2',
    lead: { kind: 'device' },
    mic: { sending: true, label: '' },
    engine: {},
  });
  assert.equal(reply.ok, true);
  events.length = 0;
  let release;
  stopGate = new Promise((r) => (release = r));
  const stopped = send('audio/stop', {});
  await new Promise((r) => setTimeout(r, 20));
  // The engine has not answered yet (Termination can take up to STOP_WAIT_MS), but the sound is already off.
  assert.deepEqual(events.slice().sort(), ['capture:lead', 'capture:mic', 'lead:stop', 'rep:stop']);
  release();
  const done = await stopped;
  stopGate = null;
  assert.equal(done.ok, true);
  assert.deepEqual(events.slice(4).sort(), ['lead:stopped', 'rep:stopped']);
});

test('audio/stop queued behind a closing microphone still frees the capture at once', async () => {
  await send('audio/stop', {}); // the call of the tests above, if any
  const reply = await send('audio/start', {
    callId: 'c3',
    lead: { kind: 'device' },
    mic: { sending: true, label: '' },
    engine: {},
  });
  assert.equal(reply.ok, true);
  events.length = 0;
  let release;
  stopGate = new Promise((r) => (release = r));
  // The manager mutes in Meet: the microphone track waits for the engine's last words (up to STOP_WAIT_MS)...
  const muted = send('audio/mic', { sending: false, label: '' });
  await new Promise((r) => setTimeout(r, 20));
  // ...and Turn off comes meanwhile: its stop queues behind the mute, but the tab's capture ends now.
  const stopped = send('audio/stop', {});
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(events.includes('capture:lead'), `capture still on: ${events.join(', ')}`);
  release();
  assert.equal((await muted).ok, true);
  assert.equal((await stopped).ok, true);
  stopGate = null;
});
