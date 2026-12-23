// AssemblyAI real-time (v3) protocol: temporary token, session, error classes, response parser.
// No timers of its own except the token timeout: track-stream.js drives the connection.
// Rules: docs/design/02-transcription.md, sections "AssemblyAI: …" and "Ошибки AssemblyAI".
// Protocol: https://www.assemblyai.com/docs/streaming/api-spec/streaming-websocket.md
(() => {
  'use strict';
  const BC = (globalThis.BC = globalThis.BC || {});

  const ENGINE = 'assemblyai';

  // Browser timers throw "Illegal invocation" when called as methods of another object, so wrap them.
  const setTimer = (fn, ms) => setTimeout(fn, ms);
  const clearTimer = (id) => clearTimeout(id);

  // Errors thrown by connect() are plain objects {kind, status?}, never Error: no text that could quote a key or token.
  const fail = (kind, status) => (status === undefined ? { kind } : { kind, status });

  // Step 1: the permanent key never goes into the session address, only a temporary token does.
  // Rejects with {kind: "bad_key" | "http" | "network", status?}.
  async function mintToken({ apiKey, tokenUrl, maxSessionSeconds }, fetchImpl) {
    const C = BC.config;
    // Chrome refuses a header with other characters, and quotes the value in its error text.
    if (typeof apiKey !== 'string' || !/^[!-~]+$/.test(apiKey)) throw fail('bad_key');

    const controller = new AbortController();
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimer(() => {
        controller.abort();
        reject(fail('network'));
      }, C.TOKEN_TIMEOUT_MS);
    });
    const request = (async () => {
      let res;
      try {
        res = await fetchImpl(tokenUrl, {
          method: 'POST',
          headers: { Authorization: apiKey, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            product: 'streaming',
            expires_in_seconds: C.ASSEMBLYAI_TOKEN_TTL_S,
            max_session_duration_seconds: maxSessionSeconds ?? C.ASSEMBLYAI_MAX_SESSION_S,
          }),
          signal: controller.signal,
        });
      } catch {
        throw fail('network');
      }
      if (!res.ok) throw fail('http', res.status);
      let data;
      try {
        data = await res.json();
      } catch {
        throw fail('http', res.status);
      }
      if (!data || typeof data.token !== 'string' || data.token === '') throw fail('http', res.status);
      return data.token;
    })();
    try {
      return await Promise.race([request, timeout]);
    } finally {
      clearTimer(timer);
      request.catch(() => {}); // a late failure after the timeout is not an unhandled rejection
    }
  }

  // credentials: the `engine` block of audio/start. Returns an open-in-progress WebSocket.
  async function connect(credentials, WebSocketImpl = globalThis.WebSocket, fetchImpl = globalThis.fetch) {
    const token = await mintToken(credentials, fetchImpl);
    const params = new URLSearchParams({
      token,
      speech_model: credentials.model,
      sample_rate: String(BC.config.ASR_SAMPLE_RATE),
      encoding: 'pcm_s16le',
      mode: credentials.mode,
    });
    if (Array.isArray(credentials.terms) && credentials.terms.length > 0) {
      params.set('keyterms_prompt', JSON.stringify(credentials.terms));
    }
    try {
      const ws = new WebSocketImpl(`${credentials.url}?${params}`);
      ws.binaryType = 'arraybuffer';
      return ws;
    } catch {
      // Chrome may quote the address, which holds the token.
      throw fail('network');
    }
  }

  // What to do when connect() rejected. err: {kind, status?}.
  function classifyConnectError(err) {
    const { RATE_LIMIT_PAUSE_MS } = BC.config;
    const kind = err && err.kind;
    if (kind === 'bad_key') return { retry: false, error: 'bad_key' };
    if (kind === 'http') {
      const s = err.status;
      if (s === 401 || s === 403 || s === 404) return { retry: false, error: 'bad_key' };
      if (s === 402) return { retry: false, error: 'no_funds' };
      if (s === 429) return { retry: true, error: 'other', minDelayMs: RATE_LIMIT_PAUSE_MS };
      if (s >= 500 && s <= 599) return { retry: true, error: 'other' };
      return { retry: false, error: 'other' };
    }
    // "network" and anything unexpected: try again.
    return { retry: true, error: 'network' };
  }

  // Settings are in the session address: nothing to send after the session opens.
  const startMessage = () => null;

  // The server answers with Termination.
  const endMessage = () => JSON.stringify({ type: 'Terminate' });

  // frame: {code, text} from an Error response, or null when the session closed without one.
  function classifyError(frame) {
    if (!frame) return { retry: true, error: 'network' };
    const { code } = frame;
    const text = String(frame.text || '').toLowerCase();
    const has = (...parts) => parts.some((p) => text.includes(p));
    if (code === 1008) {
      if (has('invalid api key', 'api key is disabled', 'missing authorization header')) {
        return { retry: false, error: 'bad_key' };
      }
      if (has('insufficient funds')) return { retry: false, error: 'no_funds' };
      if (has('too many concurrent sessions')) {
        return { retry: true, error: 'other', minDelayMs: BC.config.RATE_LIMIT_PAUSE_MS };
      }
      if (has('signature has expired')) return { retry: true, error: 'other' };
      return { retry: false, error: 'other' };
    }
    if (code === 3006 || code === 3007 || code === 3008) return { retry: false, error: 'other' };
    // 1011, 3005 and anything unknown: try again.
    return { retry: true, error: 'other' };
  }

  const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

  function median(values) {
    if (values.length === 0) return null;
    const s = [...values].sort((a, b) => a - b);
    const mid = Math.floor(s.length / 2);
    return Math.round(s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2);
  }

  // One parser per session. wall0: wall-clock ms of the session's audio start.
  // feed/flush return:
  //   segments      — TranscriptSegment[] (drafts and finals, in order)
  //   utteranceEnds — UtteranceEnd[]
  //   finals        — {track, text, startMs, endMs, lagMs}[]: one per final segment, for the "transcript/final" log record;
  //                   lagMs: median of the turn's messages, each (arrival − (wall0 + end of its last word))
  //   error?        — {code, text} from an Error response
  //   began?        — true on Begin; terminated? — true on Termination
  // A final's i-th entry matches utteranceEnds[i] and finals[i].
  function createParser({ track, wall0, now = Date.now }) {
    let order = null; // turn_order of the open turn
    let words = []; // words of the open turn, as of the last Turn
    let text = ''; // transcript of the open turn, as of the last Turn
    let lastText = ''; // text of the last draft sent for the open turn
    const closed = new Set(); // turn_order values already closed: later Turns with them are ignored
    let draftLags = []; // lag of each message of the open turn, see noteLag

    // Lag of one message: its arrival minus the end of its last word, on the audio clock. Words are not matched
    // across messages: the engine moves word start times between drafts, so per-word matching measured ~2 s of
    // lag that was not there (docs/design/02-transcription.md, "Задержка").
    function noteLag(at, ws) {
      const ends = ws.filter((w) => isNum(w.end)).map((w) => w.end);
      if (ends.length) draftLags.push(at - (wall0 + Math.max(...ends)));
    }

    function segment(ws, txt, isFinal, at) {
      const timed = ws.filter((w) => isNum(w.start) && isNum(w.end));
      return {
        track,
        text: txt,
        isFinal,
        startMs: timed.length ? wall0 + timed[0].start : at,
        endMs: timed.length ? wall0 + timed[timed.length - 1].end : at,
        receivedAt: at,
        engine: ENGINE,
      };
    }

    // Closes the open turn. Empty text: nothing is sent.
    function closeTurn(at, out) {
      if (order === null) return;
      if (text) {
        const seg = segment(words, text, true, at);
        out.segments.push(seg);
        out.utteranceEnds.push({ track, at });
        out.finals.push({ track, text, startMs: seg.startMs, endMs: seg.endMs, lagMs: median(draftLags) });
      }
      draftLags = [];
      closed.add(order);
      order = null;
      words = [];
      text = '';
      lastText = '';
    }

    function feed(jsonText) {
      const res = JSON.parse(jsonText);
      const out = { segments: [], utteranceEnds: [], finals: [] };
      switch (res.type) {
        case 'Error':
          out.error = { code: res.error_code, text: String(res.error ?? '') };
          return out;
        case 'Begin':
          out.began = true;
          return out;
        case 'Termination':
          out.terminated = true;
          return out;
        case 'SpeechStarted':
          out.speaking = true;
          return out;
        case 'Turn':
          break;
        default:
          return out; // Heartbeat, unknown types
      }

      const at = now();
      const turn = res.turn_order;
      if (closed.has(turn)) return out;
      // A new turn began while the previous one was never closed: close it first.
      if (order !== null && order !== turn) closeTurn(at, out);
      order = turn;

      // Every Turn carries the whole turn so far: replace, never append.
      words = Array.isArray(res.words) ? res.words : [];
      const transcript = typeof res.transcript === 'string' ? res.transcript : words.map((w) => w.text).join(' ');
      text = transcript.trim();

      if (res.end_of_turn === true || text) out.speaking = res.end_of_turn !== true;
      if (res.end_of_turn === true) {
        noteLag(at, words);
        closeTurn(at, out);
      } else if (text !== lastText) {
        noteLag(at, words);
        out.segments.push(segment(words, text, false, at));
        lastText = text;
      }
      return out;
    }

    // On close: the open turn becomes final, as if end_of_turn came.
    function flush() {
      const out = { segments: [], utteranceEnds: [], finals: [] };
      closeTurn(now(), out);
      return out;
    }

    return { feed, flush };
  }

  BC.assemblyai = { connect, classifyConnectError, startMessage, endMessage, classifyError, createParser };
})();
