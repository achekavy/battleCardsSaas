// Recording control in the service worker (PRD 2, "Управление записью (фоновая часть)"). Follows the session:
// turn on takes the tab's stream id, starts the hidden page and sets the call limit; turn off stops the
// recording, closes the page and clears the limit. Design: docs/design/02-transcription.md.
(() => {
  'use strict';
  const BC = (globalThis.BC = globalThis.BC || {});

  const ENGINE = 'assemblyai';
  const OFFSCREEN_PAGE = 'offscreen/offscreen.html';
  const LIMIT_ALARM = 'bc-session-limit';
  const MIC_KEY = 'micByTab'; // chrome.storage.session: last mic state of each Meet tab
  const TRANSCRIBER_KEY = 'transcriber'; // chrome.storage.session: last TranscriberStatus
  const TRACKS = ['lead', 'rep'];
  const MIC_PERMISSIONS = ['granted', 'denied', 'prompt'];
  const NAME_MAX = 50;
  const TERMS_MAX = 100;

  // Actions wait for the previous one: a session change, the alarm, the mic and the hidden page's status.
  let queue = Promise.resolve();
  let started = false;
  let changedSinceInit = false; // set by the session listener, synchronously, on every change
  // The newest stream id from the menu; in memory only, valid for STREAM_ID_WAIT_MS, used once.
  let streamId = null;

  function serial(fn) {
    const run = queue.then(fn);
    queue = run.catch((e) => console.error('BC audio control:', e));
    return run;
  }

  // For callers that do not wait for the result: an error is logged, not left unhandled.
  function later(fn) {
    serial(fn).catch((e) => console.error('BC audio control:', e));
  }

  const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  const isStr = (v) => typeof v === 'string' && v.length > 0;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function withTimeout(promise, ms) {
    let timer;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve(null), ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
  }

  // Only what helps to read a call: never the key, never a token, never the engine's error text.
  function log(type, data) {
    BC.diagLog.append([{ t: Date.now(), type, data }], 'sw');
  }

  async function devAudioOff() {
    return (await chrome.storage.local.get('devAudioOff')).devAudioOff === true;
  }

  async function testMode() {
    return (await chrome.storage.local.get('testMode')).testMode === true;
  }

  // The test-mode limit from the settings applies only in test mode (the rule is shared with the notices).
  async function limitMs() {
    return BC.contracts.sessionLimitMs(await chrome.storage.local.get(['testMode', 'testSessionLimitMs']));
  }

  function sendOffscreen(type, payload) {
    return chrome.runtime.sendMessage(BC.msg(BC.TO.OFFSCREEN, type, payload));
  }

  // --- the hidden page ---

  async function offscreenOpen() {
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT'],
      documentUrls: [chrome.runtime.getURL(OFFSCREEN_PAGE)],
    });
    return contexts.length > 0;
  }

  // A page left over from an earlier call is closed: every call starts in a new one.
  async function openOffscreen() {
    if (await offscreenOpen()) await chrome.offscreen.closeDocument();
    await chrome.offscreen.createDocument({
      url: OFFSCREEN_PAGE,
      reasons: ['USER_MEDIA', 'AUDIO_PLAYBACK'],
      justification: 'BC assistant: call audio',
    });
  }

  async function closeOffscreen() {
    try {
      if (await offscreenOpen()) await chrome.offscreen.closeDocument();
    } catch (e) {
      log('offscreen/close-failed', { name: e && e.name });
    }
  }

  // --- status: stored for the next menu and sent to the Meet tab of the session ---

  async function publishStatus(tabId, status) {
    await chrome.storage.session.set({ [TRANSCRIBER_KEY]: status });
    if (!Number.isInteger(tabId)) return;
    try {
      chrome.tabs
        .sendMessage(tabId, BC.msg(BC.TO.PAGE, BC.MSG.TRANSCRIBER_STATUS, status), { frameId: 0 })
        .catch(() => {});
    } catch {
      // the tab is gone
    }
  }

  function tabExists(tabId) {
    return chrome.tabs.get(tabId).then(
      () => true,
      () => false
    );
  }

  async function stillOn(callId) {
    const s = await BC.session.get();
    return s.state === 'on' && s.callId === callId;
  }

  // The start failed: the status says why and the session stops with 'error'. Only for the call that is still on.
  async function failStart(callId, tabId, error) {
    if (!(await stillOn(callId))) return;
    log('audio/failed', { callId, error });
    await publishStatus(tabId, { state: 'error', error, engine: ENGINE, since: Date.now() });
    await BC.session.stop('error', { tabId });
  }

  // --- stream id (menu) and mic state (Meet tabs) ---

  // Not queued: turn on waits for it while holding the queue.
  async function onStreamId(p) {
    if (!isObj(p) || !Number.isInteger(p.tabId)) throw new Error('tabId must be an integer');
    let entry;
    if (p.source === 'device') {
      if (!(await testMode())) throw new Error('source "device" is accepted only in test mode');
      entry = { source: 'device' };
    } else if (isStr(p.streamId)) {
      entry = { streamId: p.streamId };
    } else if (isStr(p.error)) {
      entry = { error: p.error };
    } else {
      throw new Error('audio/stream-id needs streamId, error or source');
    }
    streamId = { tabId: p.tabId, ...entry, at: Date.now() };
  }

  function takeStreamId(tabId) {
    const s = streamId;
    if (!s || s.tabId !== tabId || Date.now() - s.at > BC.config.STREAM_ID_WAIT_MS) return null;
    streamId = null;
    return s;
  }

  async function waitStreamId(tabId) {
    const deadline = Date.now() + BC.config.STREAM_ID_WAIT_MS;
    for (;;) {
      const s = takeStreamId(tabId);
      if (s) return s;
      if (Date.now() >= deadline) return null;
      await sleep(100);
    }
  }

  async function micOf(tabId) {
    const all = (await chrome.storage.session.get(MIC_KEY))[MIC_KEY] || {};
    return all[tabId] || { sending: false, label: '' };
  }

  async function sendMic(mic) {
    await sendOffscreen(BC.MSG.AUDIO_MIC, { sending: mic.sending, label: mic.label }).catch(() => null);
  }

  // Kept for every Meet tab, not only the session's: the state comes once, at page load, before any turn on.
  function onMicState(tabId, p) {
    if (!isObj(p) || typeof p.sending !== 'boolean' || typeof p.label !== 'string') throw new Error('bad mic/state');
    const mic = { sending: p.sending, label: p.label };
    return serial(async () => {
      const all = (await chrome.storage.session.get(MIC_KEY))[MIC_KEY] || {};
      all[tabId] = mic;
      await chrome.storage.session.set({ [MIC_KEY]: all });
      const s = await BC.session.get();
      if (s.state === 'on' && s.tabId === tabId) await sendMic(mic);
    });
  }

  function onMicPermission(state) {
    if (!MIC_PERMISSIONS.includes(state)) throw new Error('bad mic/permission');
    if (state !== 'granted') return Promise.resolve();
    return serial(async () => {
      const s = await BC.session.get();
      if (s.state === 'on') await sendMic(await micOf(s.tabId));
    });
  }

  // --- messages from the hidden page ---

  // Resolves to true if the status belongs to the call that is on now. A late status after the stop is
  // dropped: the stop has the last word. So is one from an earlier call still in the queue after a quick
  // turn off and on: its state began before this call started (both clocks are this computer's).
  function onTranscriberStatus(status) {
    return serial(async () => {
      const s = await BC.session.get();
      if (s.state !== 'on' || status.since < s.startedAt) return false;
      await publishStatus(s.tabId, status);
      if (status.state === 'error') await BC.session.stop('error', { tabId: s.tabId });
      return true;
    });
  }

  function onAudioEnded(p) {
    if (!isObj(p) || !isStr(p.callId) || !TRACKS.includes(p.track)) throw new Error('bad audio/ended');
    log('audio/ended', { callId: p.callId, track: p.track, why: p.why });
    return serial(async () => {
      if (p.track !== 'lead') return; // the manager's microphone reopens on the next mic/state
      const s = await BC.session.get();
      if (s.state !== 'on' || s.callId !== p.callId) return; // an earlier call's page: not this call's audio
      // Closing the Meet tab ends its capture too. That is the end of the call (call_ended), not an error that
      // would tell the manager speech recognition broke. Stopped here, not left to tabs.onRemoved: it may come
      // later or, for a replaced tab, not at all. A second stop by tabs.onRemoved does nothing.
      if (!(await tabExists(s.tabId))) {
        await BC.session.stop('call_ended', { tabId: s.tabId });
        return;
      }
      await publishStatus(s.tabId, { state: 'error', error: 'other', engine: ENGINE, since: Date.now() });
      await BC.session.stop('error', { tabId: s.tabId });
    });
  }

  // --- turn on and off ---

  async function engineConfig(apiKey) {
    const cardset = await BC.cardset.load();
    const terms = cardset.competitors
      .map((c) => c.name)
      .filter((name) => isStr(name) && name.length <= NAME_MAX)
      .slice(0, TERMS_MAX);
    return {
      name: ENGINE,
      url: BC.config.ASSEMBLYAI_URL,
      tokenUrl: BC.config.ASSEMBLYAI_TOKEN_URL,
      model: BC.config.ASSEMBLYAI_MODEL,
      mode: BC.config.ASSEMBLYAI_MODE,
      maxSessionSeconds: BC.config.ASSEMBLYAI_MAX_SESSION_S,
      apiKey,
      terms,
    };
  }

  async function startRecording({ callId, tabId, startedAt }) {
    if (await devAudioOff()) return;
    await chrome.storage.session.remove(TRANSCRIBER_KEY); // a new call starts with no status

    const sid = await waitStreamId(tabId);
    if (!(await stillOn(callId))) return; // turned off while waiting: turn off does the cleanup
    if (!sid || sid.error) return failStart(callId, tabId, 'other');

    const { assemblyaiKey } = await chrome.storage.local.get('assemblyaiKey');
    if (!isStr(assemblyaiKey)) return failStart(callId, tabId, 'bad_key');

    await BC.usage.startCall({ callId, startedAt });
    await openOffscreen();
    const lead = sid.source === 'device' ? { kind: 'device' } : { kind: 'tab', streamId: sid.streamId };
    const reply = await sendOffscreen(BC.MSG.AUDIO_START, {
      callId,
      lead,
      mic: await micOf(tabId),
      engine: await engineConfig(assemblyaiKey),
    }).catch(() => null);
    if (reply?.ok !== true) return failStart(callId, tabId, 'other');

    await chrome.alarms.create(LIMIT_ALARM, { when: startedAt + (await limitMs()) });
  }

  async function turnOn(s) {
    try {
      await startRecording(s);
    } catch (e) {
      log('audio/start-failed', { name: e && e.name });
      await failStart(s.callId, s.tabId, 'other');
    }
  }

  async function applyUsage(record) {
    try {
      await BC.usage.apply(record);
    } catch (e) {
      log('usage/failed', { name: e && e.name });
    }
  }

  // The stop waits for the hidden page's last words and usage. The page itself waits up to STOP_WAIT_MS for the
  // engine, and audio/stop may queue there behind a closing microphone track (another STOP_WAIT_MS): so twice
  // that, plus a margin for closing the sound. Waiting only STOP_WAIT_MS would close the page before it answers.
  async function turnOff(prev) {
    if (await devAudioOff()) return;
    const wait = 2 * BC.config.STOP_WAIT_MS + 500;
    const reply = await withTimeout(sendOffscreen(BC.MSG.AUDIO_STOP, {}).catch(() => null), wait);
    for (const record of reply?.usage ?? []) await applyUsage(record);
    await closeOffscreen();
    await chrome.alarms.clear(LIMIT_ALARM);
    // An error stays: the Meet tab tells the manager why the call stopped, and that reason comes from it.
    const { transcriber } = await chrome.storage.session.get(TRANSCRIBER_KEY);
    if (transcriber?.state !== 'error') {
      await publishStatus(prev.tabId, { state: 'stopped', engine: ENGINE, since: Date.now() });
    }
  }

  // Session changes are queued synchronously, here in the listener: the session does not wait for us.
  // A call that ended (or was replaced) turns off first, then a new one turns on.
  function onSessionChange(_publicState, full, prev) {
    changedSinceInit = true;
    const ended = prev.state === 'on' && (full.state !== 'on' || prev.callId !== full.callId);
    const began = full.state === 'on' && (prev.state !== 'on' || prev.callId !== full.callId);
    if (ended) later(() => turnOff(prev));
    if (began) later(() => turnOn(full));
  }

  // --- the limit ---

  function onAlarm(alarm) {
    if (alarm?.name !== LIMIT_ALARM) return Promise.resolve();
    return serial(async () => {
      const s = await BC.session.get();
      if (s.state === 'on') await BC.session.stop('time_limit', { tabId: s.tabId });
    });
  }

  // --- the worker woke up ---

  // A hidden page with no session is closed. A session with no hidden page cannot record any more: it stops.
  // If the session changed since the start, turn on or off already handles the page: nothing to do here.
  async function wake() {
    if (await devAudioOff()) return;
    const s = await BC.session.get();
    if (changedSinceInit) return;
    const open = await offscreenOpen();
    if (s.state !== 'on' && open) await closeOffscreen();
    if (s.state === 'on' && !open) await failStart(s.callId, s.tabId, 'other');
  }

  // Called once per start of the worker, synchronously: the session listener must exist before any change.
  function init() {
    if (started) return;
    started = true;
    BC.session.onChange(onSessionChange);
    later(wake);
  }

  BC.audioControl = {
    init,
    onStreamId,
    onMicState,
    onMicPermission,
    onTranscriberStatus,
    onAudioEnded,
    onAlarm,
  };
})();
