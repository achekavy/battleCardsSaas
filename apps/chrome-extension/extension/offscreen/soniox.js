// Soniox real-time protocol: connection, start message, error classes, response parser.
// No network calls of its own and no timers: track-stream.js drives the connection.
// Rules: docs/design/02-transcription.md, sections "Soniox: …". Protocol: https://docs.soniox.com/api-reference/stt/websocket-api
(() => {
  'use strict';
  const BC = (globalThis.BC = globalThis.BC || {});

  const ENGINE = 'soniox';
  // Marker tokens: <end> closes a phrase (endpoint detection), <fin> answers manual finalization.
  const END = '<end>';
  const FIN = '<fin>';

  // The key goes in the WebSocket protocols list, never in a message.
  function connect({ url, apiKey }, WebSocketImpl = globalThis.WebSocket) {
    const ws = new WebSocketImpl(url, ['soniox-api-key', apiKey]);
    ws.binaryType = 'arraybuffer';
    return ws;
  }

  function startMessage({ model, terms, endpointDelayMs }) {
    const msg = {
      model,
      audio_format: 'pcm_s16le',
      sample_rate: BC.config.ASR_SAMPLE_RATE,
      num_channels: 1,
      language_hints: ['en'],
    };
    if (Array.isArray(terms) && terms.length > 0) msg.context = { terms: [...terms] };
    msg.enable_endpoint_detection = true;
    msg.max_endpoint_delay_ms = endpointDelayMs;
    return JSON.stringify(msg);
  }

  // An empty text frame ends the stream; Soniox answers with {finished: true} and closes.
  const endMessage = () => '';

  // frame: {code, type} from an error response, or null when the connection closed without one.
  function classifyError(frame) {
    if (!frame) return { retry: true, error: 'network' };
    const { code, type } = frame;
    if (code === 401) return { retry: false, error: 'bad_key' };
    if (code === 402) return { retry: false, error: 'no_funds' };
    if (code === 403) {
      // A temporary key ran out (SaaS): a new connection gets a new key.
      if (type === 'temp_api_key_session_expired') return { retry: true, error: 'other' };
      return { retry: false, error: 'bad_key' };
    }
    if (code === 400) return { retry: false, error: 'other' };
    if (code === 429) return { retry: true, error: 'other', minDelayMs: BC.config.RECONNECT_MAX_MS };
    // 408, 413, 500, 503 and anything unknown: try again.
    return { retry: true, error: 'other' };
  }

  const joinText = (tokens) => tokens.map((t) => t.text).join('').trim();
  const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

  function median(values) {
    if (values.length === 0) return null;
    const s = [...values].sort((a, b) => a - b);
    const mid = Math.floor(s.length / 2);
    return Math.round(s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2);
  }

  // One parser per connection. wall0: wall-clock ms of the connection's audio start.
  // feed/flush return:
  //   segments      — TranscriptSegment[] (drafts and finals, in order)
  //   utteranceEnds — UtteranceEnd[]
  //   finals        — {track, text, startMs, endMs, lagMs}[]: one per final segment, for the "transcript/final" log record
  function createParser({ track, wall0, now = Date.now }) {
    let finalTokens = []; // final tokens of the current phrase
    let draftTokens = []; // non-final tokens of the last response
    let lastText = ''; // text of the last segment sent for the current phrase
    const firstSeen = new Map(); // token start_ms → when it first arrived (draft or final)

    function segment(tokens, text, isFinal, at) {
      const timed = tokens.filter((t) => isNum(t.start_ms) && isNum(t.end_ms));
      return {
        track,
        text,
        isFinal,
        startMs: timed.length ? wall0 + timed[0].start_ms : at,
        endMs: timed.length ? wall0 + timed[timed.length - 1].end_ms : at,
        receivedAt: at,
        engine: ENGINE,
      };
    }

    // Closes the current phrase made of `tokens`. Empty phrase: nothing is sent.
    function closePhrase(tokens, at, out) {
      const text = joinText(tokens);
      if (text) {
        const seg = segment(tokens, text, true, at);
        const lags = tokens
          .filter((t) => isNum(t.end_ms) && firstSeen.has(t.start_ms))
          .map((t) => firstSeen.get(t.start_ms) - (wall0 + t.end_ms));
        out.segments.push(seg);
        out.utteranceEnds.push({ track, at });
        out.finals.push({ track, text, startMs: seg.startMs, endMs: seg.endMs, lagMs: median(lags) });
      }
      // Forget timing of tokens that ended with this phrase; the next phrase starts after them.
      const ends = tokens.filter((t) => isNum(t.end_ms)).map((t) => t.end_ms);
      if (ends.length) {
        const lastEnd = Math.max(...ends);
        for (const k of firstSeen.keys()) if (k < lastEnd) firstSeen.delete(k);
      }
      finalTokens = [];
      draftTokens = [];
      lastText = '';
    }

    function feed(jsonText) {
      const res = JSON.parse(jsonText);
      const out = { segments: [], utteranceEnds: [], finals: [] };
      if (res.error_code !== undefined) {
        out.error = { code: res.error_code, type: res.error_type };
        return out;
      }
      const at = now();
      const tokens = Array.isArray(res.tokens) ? res.tokens : [];
      // The last answer to the end of stream carries no tokens; it must not erase the draft
      // that flush() is about to turn into a final.
      if (res.finished && tokens.length === 0) {
        out.finished = true;
        return out;
      }
      for (const t of tokens) {
        if (isNum(t.start_ms) && !firstSeen.has(t.start_ms)) firstSeen.set(t.start_ms, at);
      }
      // Each response carries all current drafts again; finals arrive once and come before drafts.
      draftTokens = [];
      for (const t of tokens) {
        if (t.text === END) closePhrase(finalTokens, at, out);
        else if (t.text === FIN) continue;
        else if (t.is_final) finalTokens.push(t);
        else draftTokens.push(t);
      }
      const phrase = [...finalTokens, ...draftTokens];
      const text = joinText(phrase);
      if (text !== lastText) {
        out.segments.push(segment(phrase, text, false, at));
        lastText = text;
      }
      if (res.finished) out.finished = true;
      return out;
    }

    // On close: the draft becomes final, as if <end> came.
    function flush() {
      const out = { segments: [], utteranceEnds: [], finals: [] };
      closePhrase([...finalTokens, ...draftTokens], now(), out);
      return out;
    }

    return { feed, flush };
  }

  BC.soniox = { connect, startMessage, endMessage, classifyError, createParser };
})();
