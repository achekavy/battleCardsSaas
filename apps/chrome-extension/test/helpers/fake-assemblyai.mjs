// Fake AssemblyAI for the e2e tests: the token endpoint and streaming sessions on localhost (no dependencies).
// It repeats what we checked on the real service (docs/design/02-transcription.md, "AssemblyAI: подключение и параметры",
// "Ошибки AssemblyAI"). The offscreen page gets its addresses from the audio/start `engine` block.
import { createServer } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const KEY = 'test-key';
const MIN_FRAME = 640; // 20 ms of 16 kHz 16-bit mono
const MAX_FRAME = 32000; // 1000 ms
const BYTES_PER_MS = 32; // 16 kHz × 2 bytes
const WORD_MS = 300;
const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'authorization, content-type',
  'access-control-allow-methods': 'POST, OPTIONS',
  'access-control-allow-private-network': 'true',
};

const inRange = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;

function frame(opcode, payload = Buffer.alloc(0)) {
  const n = payload.length;
  let header;
  if (n < 126) {
    header = Buffer.from([0x80 | opcode, n]);
  } else if (n < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(n, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(n), 2);
  }
  return Buffer.concat([header, payload]);
}

const closeFrame = (code) => {
  const body = Buffer.alloc(2);
  body.writeUInt16BE(code, 0);
  return frame(0x8, body);
};

// Reads client frames (always masked). onFrame(opcode, payload) per complete frame.
function frameReader(onFrame) {
  let buf = Buffer.alloc(0);
  return (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      if (buf.length < 2) return;
      const opcode = buf[0] & 0x0f;
      const masked = (buf[1] & 0x80) !== 0;
      let len = buf[1] & 0x7f;
      let off = 2;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        len = Number(buf.readBigUInt64BE(2));
        off = 10;
      }
      const maskLen = masked ? 4 : 0;
      if (buf.length < off + maskLen + len) return;
      let payload = Buffer.from(buf.subarray(off + maskLen, off + maskLen + len));
      if (masked) {
        const mask = buf.subarray(off, off + 4);
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      }
      buf = buf.subarray(off + maskLen + len);
      onFrame(opcode, payload);
    }
  };
}

const readBody = (req) =>
  new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => (data += c));
    req.on('end', () => resolve(data));
  });

function json(res, status, body) {
  res.writeHead(status, { ...CORS, 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

// Returns the fake's controls. connections[i] is the i-th session attempt, in order of arrival.
export async function startFakeAssemblyAI() {
  const tokens = [];
  const connections = []; // {query, audioBytes, chunks, terminated, closed}
  const sessions = []; // internal: {socket, info, turn} per connections[i]
  let tokenCount = 0;
  let refuse = false;
  let nextTokenError = null; // HTTP status for the next token request
  let nextSessionError = null; // {code, text} for the next session instead of Begin

  const server = createServer(async (req, res) => {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, CORS);
      return res.end();
    }
    if (req.method !== 'POST' || req.url !== '/v1/token') {
      res.writeHead(404, CORS);
      return res.end();
    }
    const raw = await readBody(req);
    if (nextTokenError !== null) {
      const status = nextTokenError;
      nextTokenError = null;
      return json(res, status, { detail: 'test error' });
    }
    if (refuse) return json(res, 503, { detail: 'unavailable' });
    if (req.headers.authorization !== KEY) return json(res, 404, { detail: 'Invalid API key' });
    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      return json(res, 400, { detail: 'bad json' });
    }
    const valid =
      body.product === 'streaming' &&
      inRange(body.expires_in_seconds, 1, 600) &&
      inRange(body.max_session_duration_seconds, 60, 10800);
    if (!valid) return json(res, 400, { detail: 'invalid parameters' });
    tokenCount += 1;
    const token = `tmp-${tokenCount}`;
    tokens.push(token);
    return json(res, 200, { token, expires_in_seconds: 60 });
  });

  const sockets = new Set();

  function openSession(socket, query) {
    const info = {
      query: Object.fromEntries(query),
      audioBytes: 0,
      chunks: [],
      terminated: false,
      closed: false,
    };
    const send = (obj) => {
      if (!socket.destroyed) socket.write(frame(0x1, Buffer.from(JSON.stringify(obj))));
    };
    const sess = { socket, info, send, turn: 0 };
    connections.push(info);
    sessions.push(sess);
    sockets.add(socket);

    const close = (code) => {
      if (info.closed) return;
      info.closed = true;
      if (!socket.destroyed) {
        socket.write(closeFrame(code));
        socket.end();
      }
    };
    const fail = (code, text) => {
      send({ type: 'Error', error_code: code, error: text });
      close(code);
    };

    if (!tokens.includes(query.get('token'))) {
      fail(1008, 'Unauthorized Connection: Invalid API key');
    } else if (nextSessionError) {
      const e = nextSessionError;
      nextSessionError = null;
      fail(e.code, e.text);
    } else {
      send({ type: 'Begin', id: randomUUID(), expires_at: Math.floor(Date.now() / 1000) + 600 });
    }

    socket.on(
      'data',
      frameReader((opcode, payload) => {
        if (info.closed) return;
        if (opcode === 0x2) {
          const n = payload.length;
          if (n < MIN_FRAME || n > MAX_FRAME) return fail(3007, 'Invalid audio chunk size');
          info.audioBytes += n;
          info.chunks.push(n);
        } else if (opcode === 0x1) {
          let msg;
          try {
            msg = JSON.parse(payload.toString('utf8'));
          } catch {
            return fail(3006, 'Invalid message');
          }
          if (msg && msg.type === 'Terminate') {
            info.terminated = true;
            const seconds = info.audioBytes / (BYTES_PER_MS * 1000);
            send({ type: 'Termination', audio_duration_seconds: seconds, session_duration_seconds: seconds });
            return close(1000);
          }
          return fail(3006, 'Invalid message');
        } else if (opcode === 0x8) {
          close(1000);
          socket.end();
        } else if (opcode === 0x9) {
          socket.write(frame(0xa, payload));
        }
      })
    );
    const gone = () => {
      info.closed = true;
      sockets.delete(socket);
    };
    socket.on('close', gone);
    socket.on('error', gone);
  }

  // A Turn per word-by-word draft, then the turn's end. Times follow the audio received so far.
  function say(index, text) {
    const sess = sessions[index];
    if (!sess) throw new Error(`no session ${index}`);
    const words = text.split(' ');
    const turnOrder = sess.turn;
    sess.turn += 1;
    const audioMs = Math.floor(sess.info.audioBytes / BYTES_PER_MS);
    const start0 = Math.max(0, audioMs - words.length * WORD_MS);
    const turn = (n, final) => {
      const ws = words.slice(0, n).map((w, k) => ({
        text: w,
        start: start0 + k * WORD_MS,
        end: start0 + k * WORD_MS + WORD_MS - 20,
        confidence: 0.95,
        word_is_final: final || k < n - 1,
      }));
      const msg = {
        type: 'Turn',
        turn_order: turnOrder,
        turn_is_formatted: final,
        end_of_turn: final,
        transcript: words.slice(0, n).join(' '),
        words: ws,
      };
      sess.send(msg);
    };
    for (let n = 1; n < words.length; n++) turn(n, false);
    turn(words.length, true);
  }

  // Ends the connections without a close frame: the client sees a network drop.
  function dropAll() {
    for (const sess of sessions) {
      sess.info.closed = true;
      sess.socket.destroy();
    }
  }

  server.on('upgrade', (req, socket) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const key = req.headers['sec-websocket-key'];
    if (url.pathname !== '/v3/ws' || !key) return socket.destroy();
    const accept = createHash('sha1').update(key + GUID).digest('base64');
    socket.write(
      ['HTTP/1.1 101 Switching Protocols', 'Upgrade: websocket', 'Connection: Upgrade', `Sec-WebSocket-Accept: ${accept}`, '', ''].join('\r\n')
    );
    socket.on('error', () => {});
    openSession(socket, url.searchParams);
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  return {
    // localhost, not 127.0.0.1: the e2e browser cuts the network for every address except the name localhost.
    url: `ws://localhost:${port}/v3/ws`,
    tokenUrl: `http://localhost:${port}/v1/token`,
    port,
    tokens,
    connections,
    say,
    startSpeech: (index) => sessions[index].send({ type: 'SpeechStarted', timestamp: 0, confidence: 0.95 }),
    dropAll,
    // The next session gets this error instead of Begin, then closes with its code.
    errorNext: (e) => {
      nextSessionError = e;
    },
    // The next token request fails with this HTTP status.
    tokenErrorNext: (status) => {
      nextTokenError = status;
    },
    // Token requests fail with 503 while on.
    refuse: (on) => {
      refuse = on;
    },
    stop: async () => {
      for (const socket of sockets) socket.destroy();
      server.close();
      server.closeAllConnections();
    },
  };
}
