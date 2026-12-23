// Hidden page (offscreen document): one call at a time. Two tracks (lead = the tab, rep = the manager's microphone),
// each its own engine connection. Reports text, status and usage to the service worker.
// Rules: docs/design/02-transcription.md, section "Скрытая страница".
(() => {
  'use strict';
  const BC = globalThis.BC;

  const ENGINE = 'assemblyai';
  // The call's status is the worst state of its open tracks.
  const RANK = { error: 3, reconnecting: 2, connecting: 1, live: 0 };

  let session = null; // the running call: see startCall
  let queue = Promise.resolve(); // start, mic and stop never overlap

  function serial(fn) {
    const run = queue.then(fn);
    queue = run.catch(() => {});
    return run;
  }

  const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

  function toSW(type, payload) {
    return chrome.runtime.sendMessage(BC.msg(BC.TO.SW, type, payload)).catch(() => {});
  }

  // Only the diagnostic log's fields: never the key, never a token (the callers pass what they checked).
  function log(type, data) {
    toSW(BC.MSG.LOG_APPEND, { entries: [{ t: Date.now(), type, data }] });
  }

  // Sends TranscriberStatus when the state or the error changes. `since` comes from the worst track when the
  // state changes: for "reconnecting" that is the start of the outage, not the moment it stopped being
  // "connecting" — otherwise a slow first connection would restart the "not hearing" countdown in the Meet tab.
  function publishStatus(s) {
    if (s.closing) return;
    const open = Object.values(s.tracks)
      .map((t) => t.status())
      .filter((st) => RANK[st.state] !== undefined);
    if (open.length === 0) return;
    const worst = open.reduce((a, b) => (RANK[b.state] > RANK[a.state] ? b : a));
    const key = `${worst.state}|${worst.error ?? ''}`;
    if (key === s.statusKey) return;
    s.statusKey = key;
    if (worst.state !== s.state) {
      s.state = worst.state;
      s.since = worst.since ?? Date.now();
    }
    const payload = { state: worst.state, engine: ENGINE, since: s.since };
    if (worst.error) payload.error = worst.error;
    toSW(BC.MSG.TRANSCRIBER_STATUS, payload);
  }

  // One track's connection. Usage is cumulative for the whole call: s.base keeps the seconds of earlier
  // connections of the same track (a reopened microphone is a new connection with a count from zero).
  function makeTrack(name, s) {
    return BC.trackStream.create({
      track: name,
      engine: BC.assemblyai,
      credentials: s.engine,
      cfg: {},
      onSegment: (seg) => toSW(BC.MSG.TRANSCRIPT_SEGMENT, { ...seg, callId: s.callId }),
      onUtteranceEnd: (end) => toSW(BC.MSG.UTTERANCE_END, end),
      onSpeaking: (speaking) => {
        if (session !== s) return;
        const wasSpeaking = s.speakers.size > 0;
        if (speaking) s.speakers.add(name);
        else s.speakers.delete(name);
        const anySpeaking = s.speakers.size > 0;
        if (anySpeaking !== wasSpeaking) {
          toSW(BC.MSG.TRANSCRIPT_SPEECH, { callId: s.callId, speaking: anySpeaking });
        }
      },
      onStatus: () => publishStatus(s),
      onUsage: (seconds) => {
        const record = { callId: s.callId, engine: ENGINE, track: name, audioSeconds: s.base[name] + seconds };
        s.usage[name] = record;
        toSW(BC.MSG.USAGE_RECORD, record);
      },
      log,
    });
  }

  async function openRep(s, label) {
    const track = makeTrack('rep', s);
    let mic;
    try {
      mic = await BC.audio.startMic(label, (chunk) => track.pushAudio(chunk));
    } catch (e) {
      // Chrome refused the microphone (NotAllowedError): the track stays off, the status does not change.
      log(e && e.name === 'NotAllowedError' ? 'mic/denied' : 'mic/failed', { name: e && e.name });
      return;
    }
    s.tracks.rep = track;
    s.rep = { track, mic, label };
    // The microphone ended by itself: tell the service worker and close the track. It opens again on the next mic/state.
    mic.onEnded(() => {
      if (session !== s || !s.rep || s.rep.track !== track) return;
      toSW(BC.MSG.AUDIO_ENDED, { callId: s.callId, track: 'rep', why: 'track ended' });
      serial(() => closeRep(s));
    });
    log('mic/sending', { sending: true, found: mic.found });
    track.start();
    publishStatus(s);
  }

  async function closeRep(s) {
    const rep = s.rep;
    if (!rep) return;
    s.rep = null;
    delete s.tracks.rep; // the manager's track no longer counts for the status
    log('mic/sending', { sending: false });
    publishStatus(s);
    rep.mic.stop();
    await rep.track.stop(); // graceful: Terminate, then wait for the engine's last words
    s.base.rep += rep.track.audioSeconds();
  }

  async function setMic(s, sending, label) {
    if (!sending) return closeRep(s);
    if (s.rep && s.rep.label === label) return;
    await closeRep(s);
    await openRep(s, label);
  }

  async function startCall(p) {
    if (!isObj(p.lead) || !isObj(p.mic) || !isObj(p.engine)) return { ok: false, error: 'bad audio/start' };
    if (session) await stopCall();

    const s = {
      callId: String(p.callId),
      engine: p.engine,
      tracks: {},
      speakers: new Set(),
      rep: null,
      base: { lead: 0, rep: 0 },
      usage: {},
      closing: false,
      state: null,
      since: Date.now(),
      statusKey: null,
    };
    session = s;
    s.tracks.lead = makeTrack('lead', s);
    try {
      s.lead = await BC.audio.startLead(p.lead, (chunk) => s.tracks.lead.pushAudio(chunk));
    } catch (e) {
      session = null;
      await BC.audio.close();
      log('audio/failed', { track: 'lead', name: e && e.name });
      return { ok: false, error: String((e && e.name) || 'lead') };
    }
    s.lead.onEnded(() => {
      if (session === s) toSW(BC.MSG.AUDIO_ENDED, { callId: s.callId, track: 'lead', why: 'track ended' });
    });
    log('audio/start', { callId: s.callId, lead: p.lead.kind });
    s.tracks.lead.start();
    if (p.mic.sending === true) await openRep(s, String(p.mic.label ?? ''));
    return { ok: true };
  }

  // Ends the call's sound now, without waiting for the engine: a tab still captured makes the menu's next
  // getMediaStreamId fail, so a quick Turn off → Turn on would end with an error. Sound after stop() is dropped
  // anyway. Safe to call twice (each capture stops once); a failing capture does not keep the other one going.
  function stopCapture(s) {
    for (const capture of [s.rep && s.rep.mic, s.lead]) {
      try {
        if (capture) capture.stop();
      } catch (_) {
        /* the rest of the stop goes on */
      }
    }
  }

  // Stops the sound, closes both tracks gracefully, returns the final usage of each track.
  async function stopCall() {
    const s = session;
    if (!s) return [];
    session = null;
    s.closing = true;
    stopCapture(s);
    await Promise.all(Object.values(s.tracks).map((t) => t.stop()));
    await BC.audio.close();
    log('audio/stop', { callId: s.callId });
    return Object.values(s.usage);
  }

  const handlers = {
    [BC.MSG.AUDIO_START]: (p) => startCall(p),
    [BC.MSG.AUDIO_MIC]: async (p) => {
      if (!session) return { ok: false, error: 'no call' };
      await setMic(session, p.sending === true, String(p.label ?? ''));
      return { ok: true };
    },
    [BC.MSG.AUDIO_STOP]: async () => ({ ok: true, usage: await stopCall() }),
  };

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!isObj(msg) || msg.to !== BC.TO.OFFSCREEN) return false; // someone else's message: no answer
    const handler = Object.hasOwn(handlers, msg.type) ? handlers[msg.type] : null;
    if (!handler) {
      sendResponse({ ok: false, error: `unknown type ${JSON.stringify(msg.type)}` });
      return false;
    }
    // audio/stop may wait in the queue behind a closing microphone track (up to STOP_WAIT_MS): the capture
    // stops at once, the rest of the stop waits its turn.
    if (msg.type === BC.MSG.AUDIO_STOP && session) stopCapture(session);
    serial(() => handler(isObj(msg.payload) ? msg.payload : {})).then(sendResponse, (e) =>
      sendResponse({ ok: false, error: String((e && e.message) || e) })
    );
    return true;
  });
})();
