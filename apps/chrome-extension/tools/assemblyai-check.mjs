// Checks AssemblyAI on the real service (task 4б, docs/design/02-transcription.md, "Task 4б"):
// token and session, how competitor names are recognized, latency, what a wrong key gives.
// Run from apps/chrome-extension/:  node --env-file=<path to .env> tools/assemblyai-check.mjs
// Every run is a paid session (about 3 minutes of audio): do not loop it.
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { loadScripts, ROOT } from '../test/helpers/load-scripts.mjs';

const execFileAsync = promisify(execFile);

const CHUNK_SAMPLES = 800; // 50 ms at 16 kHz, 16 bit mono
const CHUNK_MS = 50;
const PAUSE_MS = 1500; // silence between phrases
const TAIL_MS = 10000; // silence at the end of a run: the server's quiet time
const LIVE_WAIT_MS = 15000;
const TARGET_HITS = 9; // a competitor must be recognized in at least this many of its 10 phrases
const TARGET_LAG_MS = 1000;

// Secrets that must never reach the console: the key, and the temporary token taken from the session address.
const secrets = new Set();
const redact = (s) => {
  let out = String(s);
  for (const v of secrets) out = out.split(v).join('***');
  return out;
};

const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

async function waitUntil(check, ms) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) return false;
    await sleep(50);
  }
  return true;
}

// Lower case, punctuation → spaces, padded: ' mind box ' matches only as whole words.
const norm = (s) => ` ${s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `;

// 10 phrases per competitor with the name in different places, 5 without names (they hold "smart", "optimal", "mind").
const PHRASES = [
  ['Mindbox is our main competitor in retail.', 'Mindbox'],
  ['We also looked at Mindbox last year.', 'Mindbox'],
  ['Honestly, Mindbox feels heavy for a small team.', 'Mindbox'],
  ['Our client said Mindbox costs more than we expected.', 'Mindbox'],
  ['Can you compare your pricing with Mindbox?', 'Mindbox'],
  ['Mindbox has a longer setup time, as far as I know.', 'Mindbox'],
  ['The integration with Mindbox took three weeks.', 'Mindbox'],
  ['We replaced Mindbox with a simpler tool in spring.', 'Mindbox'],
  ['Mindbox support answered slowly last quarter.', 'Mindbox'],
  ['Between us and Mindbox, the decision is mostly about analytics.', 'Mindbox'],
  ['Smartico is cheaper for a company of our size.', 'Smartico'],
  ['We also looked at Smartico last year.', 'Smartico'],
  ['Honestly, Smartico feels too complex for the sales team.', 'Smartico'],
  ['Our manager said Smartico has better reports.', 'Smartico'],
  ['Can you compare your pricing with Smartico?', 'Smartico'],
  ['Smartico needs a developer for every change.', 'Smartico'],
  ['The demo of Smartico was very long.', 'Smartico'],
  ['We are still choosing between Smartico and you.', 'Smartico'],
  ['Smartico support answered within a day.', 'Smartico'],
  ['The main question is whether Smartico scales for us.', 'Smartico'],
  ['Optimove is cheaper than the other platforms.', 'Optimove'],
  ['We also looked at Optimove in March.', 'Optimove'],
  ['Honestly, Optimove feels overkill for our team.', 'Optimove'],
  ['Our client already uses Optimove for emails.', 'Optimove'],
  ['Can you show how you compare to Optimove?', 'Optimove'],
  ['Optimove needs a data team to set up segments.', 'Optimove'],
  ['The onboarding in Optimove took two months.', 'Optimove'],
  ['We are not sure Optimove fits a small budget.', 'Optimove'],
  ['Optimove sent us a long proposal last week.', 'Optimove'],
  ['The difference between Optimove and your product is the price.', 'Optimove'],
  ['That is a smart move for our sales team.', null],
  ['The optimal plan depends on your monthly budget.', null],
  ['Keep your mind on the customer, not on the tool.', null],
  ['We want smarter pricing and faster answers.', null],
  ['Mind the gap between the demo and real life.', null],
].map(([text, who]) => ({ text, who }));

// The three runs from the design, one after another (not in parallel): mode, and whether keyterms are sent.
const RUNS = [
  { mode: 'min_latency', withTerms: true },
  { mode: 'balanced', withTerms: true },
  { mode: 'min_latency', withTerms: false },
];

// WAV from `say`: walk the chunks (it may contain JUNK), return the samples as Int16Array.
function readPcm16(buf) {
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('not a WAV file');
  }
  let pos = 12;
  let fmt = null;
  let data = null;
  while (pos + 8 <= buf.length) {
    const id = buf.toString('ascii', pos, pos + 4);
    const size = buf.readUInt32LE(pos + 4);
    const body = pos + 8;
    if (id === 'fmt ') {
      fmt = {
        format: buf.readUInt16LE(body),
        channels: buf.readUInt16LE(body + 2),
        rate: buf.readUInt32LE(body + 4),
        bits: buf.readUInt16LE(body + 14),
      };
    }
    if (id === 'data') data = buf.subarray(body, Math.min(body + size, buf.length));
    pos = body + size + (size % 2);
  }
  if (!fmt || !data) throw new Error('WAV without fmt or data chunk');
  if (fmt.format !== 1 || fmt.channels !== 1 || fmt.rate !== 16000 || fmt.bits !== 16) {
    throw new Error(`unexpected WAV format ${JSON.stringify(fmt)}`);
  }
  const n = Math.floor(data.length / 2);
  const out = new Int16Array(n);
  for (let i = 0; i < n; i++) out[i] = data.readInt16LE(i * 2);
  return out;
}

async function synthesize(dir, text, i) {
  const file = join(dir, `${i}.wav`);
  await execFileAsync('say', ['-v', 'Samantha', '--data-format=LEI16@16000', '-o', file, text]);
  return readPcm16(await readFile(file));
}

const silence = (ms) => new Int16Array(Math.round(ms * 16)); // 16 samples per ms

// Median and max of a list of numbers; null for an empty list.
function stats(values) {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  const median = s.length % 2 ? s[mid] : Math.round((s[mid - 1] + s[mid]) / 2);
  return { median, max: s[s.length - 1] };
}

// Wrong key: the token request must fail and classifyConnectError must say bad_key. No session is opened.
async function wrongKeyCheck(BC, cfg) {
  try {
    const ws = await BC.assemblyai.connect(
      {
        apiKey: 'wrong-key',
        tokenUrl: cfg.ASSEMBLYAI_TOKEN_URL,
        maxSessionSeconds: cfg.ASSEMBLYAI_MAX_SESSION_S,
        url: cfg.ASSEMBLYAI_URL,
        model: cfg.ASSEMBLYAI_MODEL,
        mode: cfg.ASSEMBLYAI_MODE,
        terms: [],
      },
      WebSocket,
    );
    ws.close(1000);
    console.log('wrong key: connect did NOT fail → FAIL');
    return false;
  } catch (e) {
    // Only kind and status: the error object holds no text, but print only these anyway.
    const verdict = BC.assemblyai.classifyConnectError(e);
    const ok = verdict.error === 'bad_key' && verdict.retry === false;
    console.log(`wrong key: kind=${e.kind} status=${e.status} → ${verdict.error} → ${ok ? 'PASS' : 'FAIL'}`);
    return ok;
  }
}

// One session: connect, send the phrases in real time with pauses, then tail silence, then close gracefully.
async function runSession(BC, { apiKey, cfg, creds, phrases, pcm }) {
  const frames = []; // every server frame with its arrival time
  const finals = []; // {at, text}: final segments with their arrival time
  const lags = []; // lagMs of each final (from the parser, for the log)
  const statusLog = [];
  let utteranceEnds = 0;
  const engineErrors = [];
  let fatal = null;
  let url = null;

  class RecordingSocket extends WebSocket {
    constructor(address) {
      super(address);
      url ??= address;
      const token = new URL(address).searchParams.get('token');
      if (token) secrets.add(token);
      this.addEventListener('message', (ev) => frames.push({ at: Date.now(), data: ev.data }));
    }
  }

  const track = BC.trackStream.create({
    track: 'tab',
    engine: BC.assemblyai,
    credentials: { apiKey, ...creds },
    cfg,
    WebSocketImpl: RecordingSocket,
    now: Date.now,
    onSegment: (seg) => {
      if (seg.isFinal) finals.push({ at: seg.receivedAt, text: seg.text });
    },
    onUtteranceEnd: () => {
      utteranceEnds += 1;
    },
    onStatus: (st) => {
      const label = st.error ? `${st.state}(${st.error})` : st.state;
      statusLog.push(label);
      if (st.state === 'error') fatal = label;
    },
    log: (event, data) => {
      if (event === 'transcript/final' && typeof data.lagMs === 'number') lags.push(data.lagMs);
      if (event === 'track/engine-error') engineErrors.push(`${data.code} ${redact(data.text)}`);
    },
  });

  track.start();
  if (!(await waitUntil(() => track.status().state === 'live' || fatal, LIVE_WAIT_MS)) || fatal) {
    track.stop();
    throw new Error(`session did not become live: ${fatal ?? 'timeout'}; states: ${statusLog.join(' > ')}`);
  }

  // Real-time sending: a chunk every 50 ms, scheduled from the start, so the timing does not drift.
  let next = Date.now();
  const sendChunks = async (samples, onFirst) => {
    for (let off = 0; off < samples.length && !fatal; off += CHUNK_SAMPLES) {
      if (off === 0 && onFirst) onFirst(Date.now());
      const part = new Int16Array(CHUNK_SAMPLES);
      part.set(samples.subarray(off, off + CHUNK_SAMPLES));
      track.pushAudio(part);
      next += CHUNK_MS;
      await sleep(next - Date.now());
    }
  };

  const phraseStarts = [];
  for (let i = 0; i < phrases.length && !fatal; i++) {
    await sendChunks(pcm[i], (t) => (phraseStarts[i] = t));
    await sendChunks(silence(PAUSE_MS));
  }
  let tailStart = Date.now();
  await sendChunks(silence(TAIL_MS), (t) => (tailStart = t));
  const tailEnd = Date.now();

  await track.stop();
  if (fatal) throw new Error(`session failed: ${fatal}`);

  return {
    url,
    frames,
    finals,
    lags,
    utteranceEnds,
    statusLog,
    engineErrors,
    phraseStarts,
    tailStart,
    tailEnd,
    audioSeconds: track.audioSeconds(),
  };
}

// Text of each phrase: the finals that arrived between its start and the next phrase's start.
function textsPerPhrase(res, phrases) {
  return phrases.map((_, i) => {
    const from = res.phraseStarts[i];
    const to = i + 1 < phrases.length ? res.phraseStarts[i + 1] : res.tailStart;
    return res.finals
      .filter((f) => f.at >= from && f.at < to)
      .map((f) => f.text)
      .join(' ');
  });
}

// Largest pause between server frames during the tail silence (boundaries included).
function maxTailGap(res) {
  const times = [res.tailStart, ...res.frames.map((f) => f.at).filter((t) => t >= res.tailStart && t <= res.tailEnd), res.tailEnd];
  let gap = 0;
  for (let i = 1; i < times.length; i++) gap = Math.max(gap, times[i] - times[i - 1]);
  return { gap, frames: times.length - 2 };
}

// Run 1 only: raw Turn messages of the first phrase (units of word times, end-of-turn repeats, keyterms encoding).
function firstPhraseDetails(res, phraseSamples) {
  const msgs = res.frames
    .map((f) => {
      try {
        return { at: f.at, msg: JSON.parse(f.data) };
      } catch {
        return null;
      }
    })
    .filter((m) => m && m.msg.type === 'Turn');
  const fin = msgs.find((m) => m.msg.end_of_turn === true);
  if (!fin) return ['first phrase: no Turn with end_of_turn: true'];
  const words = fin.msg.words ?? [];
  const order = fin.msg.turn_order;
  const sameOrder = msgs.filter((m) => m.msg.turn_order === order);
  const after = sameOrder.slice(sameOrder.indexOf(fin) + 1);
  const sequence = sameOrder.slice(0, 10).map((m) => `eot=${m.msg.end_of_turn} words=${(m.msg.words ?? []).length}`);
  const lines = [
    `first phrase: audio ${Math.round((phraseSamples.length / 16000) * 1000)} ms`,
    `  first word start ${words[0]?.start} ms, last word end ${words.at(-1)?.end} ms (from session start)`,
    `  final Turn arrived at +${fin.at - res.phraseStarts[0]} ms after the first audio chunk`,
    `  Turns with the same turn_order after end_of_turn: true → ${after.length}`,
    `  Turn sequence for turn_order ${order}: ${sequence.join(' | ')}`,
  ];
  const kp = res.url ? res.url.match(/[?&]keyterms_prompt=([^&]*)/) : null;
  lines.push(kp ? `  keyterms_prompt in address (encoded): ${kp[1]}` : '  keyterms_prompt in address: absent');
  return lines;
}

async function main() {
  const apiKey = process.env.ASSEMBLYAI_API_KEY;
  if (!apiKey) {
    throw new Error('ASSEMBLYAI_API_KEY is not set. Run: node --env-file=<path to .env> tools/assemblyai-check.mjs');
  }
  secrets.add(apiKey);
  const BC = loadScripts(['extension/shared/contracts.js', 'extension/offscreen/assemblyai.js', 'extension/offscreen/track-stream.js']);
  const cfg = BC.config;
  const cardset = JSON.parse(await readFile(resolve(ROOT, 'extension/data/cardset.json'), 'utf8'));
  const competitors = cardset.competitors.map((c) => ({ name: c.name, aliases: c.aliases.map(norm) }));
  const termNames = competitors.map((c) => c.name);
  const allAliases = competitors.flatMap((c) => c.aliases.map((a) => ({ name: c.name, alias: a })));

  const dir = await mkdtemp(join(tmpdir(), 'bc-assemblyai-'));
  let allOk = true;
  try {
    console.log('wrong key check');
    allOk = (await wrongKeyCheck(BC, cfg)) && allOk;

    console.log(`synthesizing ${PHRASES.length} phrases with say`);
    const pcm = [];
    for (let i = 0; i < PHRASES.length; i++) pcm.push(await synthesize(dir, PHRASES[i].text, i));

    const base = {
      tokenUrl: cfg.ASSEMBLYAI_TOKEN_URL,
      maxSessionSeconds: cfg.ASSEMBLYAI_MAX_SESSION_S,
      url: cfg.ASSEMBLYAI_URL,
      model: cfg.ASSEMBLYAI_MODEL,
    };

    for (let r = 0; r < RUNS.length; r++) {
      const { mode, withTerms } = RUNS[r];
      const terms = withTerms ? termNames : [];
      console.log(`\nrun ${r + 1}/${RUNS.length}: mode=${mode}, keyterms=${withTerms ? 'yes' : 'no'}`);
      const res = await runSession(BC, { apiKey, cfg, creds: { ...base, mode, terms }, phrases: PHRASES, pcm });

      // Per competitor: how many of its phrases got its name (or an alias) in the text.
      const texts = textsPerPhrase(res, PHRASES);
      const hits = {};
      const misses = [];
      PHRASES.forEach((p, i) => {
        if (!p.who) return;
        const c = competitors.find((x) => x.name === p.who);
        const hit = c.aliases.some((a) => norm(texts[i]).includes(a));
        hits[p.who] = (hits[p.who] ?? 0) + (hit ? 1 : 0);
        if (!hit) misses.push(`#${i + 1} ${p.who}: "${texts[i].slice(0, 90) || '<nothing>'}"`);
      });
      // Names in phrases without names.
      const falseNames = [];
      PHRASES.forEach((p, i) => {
        if (p.who) return;
        for (const { name, alias } of allAliases) {
          if (norm(texts[i]).includes(alias)) falseNames.push(`#${i + 1} ${name} (${alias.trim()})`);
        }
      });

      const lag = stats(res.lags);
      const gap = maxTailGap(res);
      const perCompetitor = competitors.map((c) => `${c.name} ${hits[c.name] ?? 0}/10`);
      const targetOk =
        competitors.every((c) => (hits[c.name] ?? 0) >= TARGET_HITS) && lag !== null && lag.median <= TARGET_LAG_MS;

      console.log(`  recognized: ${perCompetitor.join(' · ')}`);
      if (misses.length) console.log(`  misses: ${misses.join(' ; ')}`);
      console.log(
        `  lagMs: ${lag ? `median ${lag.median}, max ${lag.max}` : 'no data'} (finals with timing: ${res.lags.length}, all finals: ${res.finals.length})`,
      );
      console.log(`  UtteranceEnd: ${res.utteranceEnds}`);
      console.log(`  audioSeconds: ${res.audioSeconds.toFixed(1)}`);
      console.log(`  names in phrases without names: ${falseNames.length}${falseNames.length ? ` (${falseNames.join(', ')})` : ''}`);
      console.log(`  tail silence: longest gap between server frames ${gap.gap} ms (frames in tail: ${gap.frames})`);
      console.log(`  statuses: ${res.statusLog.join(' > ')}`);
      if (res.engineErrors.length) console.log(`  engine errors: ${res.engineErrors.join(' ; ')}`);
      console.log(`  target (≥${TARGET_HITS}/10 each, median ≤${TARGET_LAG_MS} ms): ${targetOk ? 'MET' : 'NOT MET'}`);
      if (r === 0) for (const line of firstPhraseDetails(res, pcm[0])) console.log(line);
      allOk = allOk && targetOk;
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  console.log(`\nall targets met: ${allOk ? 'yes' : 'no'}`);
  if (!allOk) process.exitCode = 1;
}

main().catch((e) => {
  console.error(`FAILED: ${redact(e && e.message ? e.message : e)}`);
  process.exitCode = 1;
});
