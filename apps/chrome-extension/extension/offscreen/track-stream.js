// One track's connection to a speech engine: connect, send audio, reconnect, close gracefully.
// Knows nothing about a specific engine: it gets one with connect/classifyConnectError/startMessage/endMessage/
// classifyError/createParser.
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
    onSpeaking = () => {},
    onStatus = () => {},
    onUsage = () => {},
    log = () => {},
  }) {
    const C = BC.config;

    // idle → connecting → live; any failure → reconnecting (kept through retry attempts until open) or error;
    // stop() → stopped. "connecting" is only the first connection: retries stay "reconnecting".
    // A session proves itself when the engine says it began (parser `began`). Until then the track counts as
    // down: `since` of "reconnecting" is when it went down, and the pauses keep growing. An engine may open the
    // socket and only then send its error, so "open" alone proves nothing, and audio waits for `live`.
    let status = { state: 'idle', since: now() };
    let downSince = null; // when the track went down; null once a connection has proven itself
    let ws = null;
    let parser = null; // created with the first sent chunk, when wall0 is known
    let attempt = 0; // failed attempts since the last proven connection
    let retryTimer = null;
    let usageTimer = null;
    let sentSamples = 0;
    let stopping = null; // {resolve, timer} while waiting for the engine's final answer
    let stopPromise = null;
    let speaking = false;

    const audioSeconds = () => sentSamples / C.ASR_SAMPLE_RATE;

    function setSpeaking(next) {
      if (speaking === next) return;
      speaking = next;
      onSpeaking(next);
    }

    function setStatus(state, error, since = state === status.state ? status.since : now()) {
      if (state === status.state && error === status.error) return;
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

    // Schedules the next attempt or gives up, by the engine's verdict {retry, error, minDelayMs?}.
    function failOrRetry(verdict) {
      if (!verdict.retry) {
        clearUsageTimer();
        setStatus('error', verdict.error);
        return;
      }
      let delay = Math.min(C.RECONNECT_MIN_MS * 2 ** attempt, C.RECONNECT_MAX_MS);
      if (verdict.minDelayMs) delay = Math.max(delay, verdict.minDelayMs);
      attempt += 1;
      if (downSince === null) downSince = now();
      setStatus('reconnecting', verdict.error, downSince);
      retryTimer = timers.setTimeout(connect, delay);
    }

    async function connect() {
      retryTimer = null;
      if (stopPromise) return;
      let s;
      try {
        s = await engine.connect(credentials, WebSocketImpl);
      } catch (e) {
        if (stopPromise) return; // stop() came while the engine was preparing the connection
        // Only the kind and the HTTP status go to the log: the text of an exception may quote a key or a token.
        log('track/connect-failed', { track, kind: String((e && e.kind) ?? 'unknown'), status: e && e.status });
        failOrRetry(engine.classifyConnectError(e));
        return;
      }
      if (stopPromise) {
        // stop() came while the engine was preparing the connection: nobody will use this socket.
        try {
          s.close(1000);
        } catch {
          // already closing
        }
        return;
      }
      ws = s;
      parser = null;
      s.onopen = () => {
        if (ws !== s) return;
        log('track/open', { track, attempt });
        const first = engine.startMessage(cfg);
        if (first !== null) s.send(first);
      };
      s.onmessage = (ev) => {
        if (ws === s) onFrame(ev.data);
      };
      s.onclose = (ev) => {
        if (ws !== s) return;
        log('track/close', { track, code: ev && ev.code });
        ws = null;
        connectionEnded(closeFrame(ev));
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
        log('track/engine-error', { track, code: out.error.code, text: out.error.text });
        dropSocket();
        connectionEnded(out.error);
        return;
      }
      if (out.began) {
        attempt = 0;
        downSince = null;
        setStatus('live');
      }
      if (parser) deliver(out);
      if (parser && !stopPromise && typeof out.speaking === 'boolean') setSpeaking(out.speaking);
      if (out.terminated && stopping) finishStop();
    }

    // A close with an engine error code but no error frame before it (the engine could not send the frame):
    // the code and the close reason stand in for the frame. Other closes (1000, 1005, 1006…) are a drop: null.
    function closeFrame(ev) {
      const code = ev && ev.code;
      if (code !== 1008 && code !== 1011 && !(code >= 3000 && code <= 3999)) return null;
      const frame = { code, text: String(ev.reason || '') };
      log('track/engine-error', { track, code: frame.code, text: frame.text });
      return frame;
    }

    // The connection is gone. frame: the engine's error, or null for a drop without one.
    function connectionEnded(frame) {
      setSpeaking(false);
      flushParser();
      if (stopping) {
        finishStop();
        return;
      }
      failOrRetry(engine.classifyError(frame));
    }

    function clearUsageTimer() {
      if (usageTimer !== null) timers.clearInterval(usageTimer);
      usageTimer = null;
    }

    function start() {
      if (status.state !== 'idle') return;
      setStatus('connecting');
      downSince = status.since;
      usageTimer = timers.setInterval(() => onUsage(audioSeconds()), C.USAGE_EVERY_MS);
      connect();
    }

    // int16: one chunk of 16-bit mono PCM. Sent only while live; otherwise dropped (decision 2).
    function pushAudio(int16) {
      if (status.state !== 'live' || !ws || stopPromise) return;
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
      setSpeaking(false);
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
        try {
          onUsage(audioSeconds());
        } finally {
          setStatus('stopped');
        }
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
