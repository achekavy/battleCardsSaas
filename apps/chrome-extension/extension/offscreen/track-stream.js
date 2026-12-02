// One track's connection to a speech engine: connect, send audio, reconnect, close gracefully.
// Knows nothing about a specific engine: it gets one with connect/startMessage/endMessage/classifyError/createParser.
// Rules: docs/design/02-transcription.md, section "Соединение одной дорожки".
(() => {
  'use strict';
  const BC = (globalThis.BC = globalThis.BC || {});

  const WS_CONNECTING = 0;
  const WS_OPEN = 1;

  // Browser timers throw "Illegal invocation" when called as methods of another object, so wrap them.
  const globalTimers = {
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (id) => clearTimeout(id),
    setInterval: (fn, ms) => setInterval(fn, ms),
    clearInterval: (id) => clearInterval(id),
  };

  function create({
    track,
    engine,
    credentials,
    cfg,
    WebSocketImpl = globalThis.WebSocket,
    now = Date.now,
    timers = globalTimers,
    onSegment = () => {},
    onUtteranceEnd = () => {},
    onStatus = () => {},
    onUsage = () => {},
    log = () => {},
  }) {
    const C = BC.config;

    // idle → connecting → live; any failure → reconnecting (kept through retry attempts until open) or error;
    // stop() → stopped. "connecting" is only the first connection: retries stay "reconnecting",
    // so `since` tells how long the track has been down.
    let status = { state: 'idle', since: now() };
    let ws = null;
    let parser = null; // created with the first sent chunk, when wall0 is known
    let attempt = 0; // failed attempts since the last successful open
    let retryTimer = null;
    let usageTimer = null;
    let sentSamples = 0;
    let stopping = null; // {resolve, timer} while waiting for the engine's final answer
    let stopPromise = null;

    const audioSeconds = () => sentSamples / C.ASR_SAMPLE_RATE;

    function setStatus(state, error) {
      if (state === status.state && error === status.error) return;
      const since = state === status.state ? status.since : now();
      status = error ? { state, error, since } : { state, since };
      log('track/state', { track, ...status });
      onStatus({ ...status });
    }

    // Delivers parser output in phrase order: each final is followed by its UtteranceEnd and log record.
    function deliver(out) {
      let k = 0;
      for (const seg of out.segments) {
        onSegment(seg);
        if (seg.isFinal) {
          onUtteranceEnd(out.utteranceEnds[k]);
          log('transcript/final', out.finals[k]);
          k += 1;
        }
      }
    }

    // Closes the current phrase of this connection: its draft becomes final.
    function flushParser() {
      if (parser) deliver(parser.flush());
      parser = null;
    }

    function dropSocket(code = 1000) {
      if (!ws) return;
      const s = ws;
      ws = null;
      s.onopen = s.onmessage = s.onclose = s.onerror = null;
      if (s.readyState === WS_CONNECTING || s.readyState === WS_OPEN) {
        try {
          s.close(code);
        } catch {
          // already closing
        }
      }
    }

    function connect() {
      retryTimer = null;
      let s;
      try {
        s = engine.connect(credentials, WebSocketImpl);
      } catch (e) {
        log('track/connect-failed', { track, message: String(e && e.message) });
        connectionEnded(null);
        return;
      }
      ws = s;
      parser = null;
      s.onopen = () => {
        if (ws !== s) return;
        log('track/open', { track, attempt });
        s.send(engine.startMessage(cfg));
        attempt = 0;
        setStatus('live');
      };
      s.onmessage = (ev) => {
        if (ws === s) onFrame(ev.data);
      };
      s.onclose = (ev) => {
        if (ws !== s) return;
        log('track/close', { track, code: ev && ev.code });
        ws = null;
        connectionEnded(null);
      };
      s.onerror = () => {}; // a close event follows
    }

    function onFrame(data) {
      if (typeof data !== 'string') return;
      // Before the first chunk wall0 is unknown: only an error or the end can come; a throwaway parser reads it.
      const p = parser || engine.createParser({ track, wall0: 0, now });
      let out;
      try {
        out = p.feed(data);
      } catch (e) {
        log('track/bad-frame', { track, message: String(e && e.message) });
        return;
      }
      if (out.error) {
        log('track/engine-error', { track, code: out.error.code, type: out.error.type });
        dropSocket();
        connectionEnded(out.error);
        return;
      }
      if (parser) deliver(out);
      if (out.finished && stopping) finishStop();
    }

    // The connection is gone. frame: the engine's error, or null for a drop without one.
    function connectionEnded(frame) {
      flushParser();
      if (stopping) {
        finishStop();
        return;
      }
      const verdict = engine.classifyError(frame);
      if (!verdict.retry) {
        clearUsageTimer();
        setStatus('error', verdict.error);
        return;
      }
      let delay = Math.min(C.RECONNECT_MIN_MS * 2 ** attempt, C.RECONNECT_MAX_MS);
      if (verdict.minDelayMs) delay = Math.max(delay, verdict.minDelayMs);
      attempt += 1;
      setStatus('reconnecting', verdict.error);
      retryTimer = timers.setTimeout(connect, delay);
    }

    function clearUsageTimer() {
      if (usageTimer !== null) timers.clearInterval(usageTimer);
      usageTimer = null;
    }

    function start() {
      if (status.state !== 'idle') return;
      setStatus('connecting');
      usageTimer = timers.setInterval(() => onUsage(audioSeconds()), C.USAGE_EVERY_MS);
      connect();
    }

    // int16: one chunk of 16-bit mono PCM. Sent only while live; otherwise dropped (decision 2).
    function pushAudio(int16) {
      if (status.state !== 'live' || stopping) return;
      if (!parser) {
        const wall0 = now() - C.AUDIO_CHUNK_MS;
        parser = engine.createParser({ track, wall0, now });
      }
      ws.send(int16);
      sentSamples += int16.length;
    }

    function finishStop() {
      const st = stopping;
      stopping = null;
      timers.clearTimeout(st.timer);
      flushParser();
      dropSocket();
      st.resolve();
    }

    function stop() {
      if (stopPromise) return stopPromise;
      stopPromise = new Promise((resolve) => {
        if (retryTimer !== null) timers.clearTimeout(retryTimer);
        retryTimer = null;
        clearUsageTimer();
        if (status.state === 'live' && ws) {
          // Graceful close: ask the engine to finish, wait for its last words, but not forever.
          stopping = { resolve, timer: timers.setTimeout(() => finishStop(), C.STOP_WAIT_MS) };
          try {
            ws.send(engine.endMessage());
          } catch {
            finishStop();
          }
          return;
        }
        flushParser();
        dropSocket();
        resolve();
      }).then(() => {
        onUsage(audioSeconds());
        setStatus('stopped');
      });
      return stopPromise;
    }

    return {
      start,
      pushAudio,
      stop,
      status: () => ({ ...status }),
      audioSeconds,
    };
  }

  BC.trackStream = { create };
})();
