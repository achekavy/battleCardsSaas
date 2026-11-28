// BC spike 0001 — offscreen document for experiment Q5.
// Captures the Meet tab's audio and plays it straight back, so the lead stays audible
// (tab capture mutes the tab otherwise). Only the audio level is reported:
// nothing is recorded, stored or sent anywhere.

let stream = null;
let ctx = null;
let timer = null;

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.target !== 'offscreen') return undefined;
  if (msg.type === 'start') {
    start(msg.streamId).then(sendResponse, (e) => sendResponse({ ok: false, error: String((e && e.message) || e) }));
    return true;
  }
  if (msg.type === 'stop') {
    stop();
    sendResponse({ ok: true });
  }
  return undefined;
});

async function start(streamId) {
  stop();
  stream = await navigator.mediaDevices.getUserMedia({
    audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: streamId } },
    video: false,
  });
  ctx = new AudioContext();
  const source = ctx.createMediaStreamSource(stream);
  source.connect(ctx.destination); // keep the call audible
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 2048;
  source.connect(analyser);
  if (ctx.state !== 'running') {
    try {
      await ctx.resume();
    } catch (_) {
      /* ignore */
    }
  }
  const buffer = new Float32Array(analyser.fftSize);
  let peak = 0;
  let ticks = 0;
  timer = setInterval(() => {
    analyser.getFloatTimeDomainData(buffer);
    let sum = 0;
    for (let i = 0; i < buffer.length; i++) sum += buffer[i] * buffer[i];
    peak = Math.max(peak, Math.sqrt(sum / buffer.length));
    ticks += 1;
    if (ticks % 25 === 0) {
      // every ~5 seconds
      const peakDbfs = peak > 0 ? Math.round(20 * Math.log10(peak)) : -100;
      chrome.runtime.sendMessage({ kind: 'audio-level', data: { peakDbfs, ctxState: ctx.state } }).catch(() => {});
      peak = 0;
    }
  }, 200);
  stream.getAudioTracks().forEach((track) => {
    track.addEventListener('ended', () => {
      chrome.runtime.sendMessage({ kind: 'audio-ended', data: {} }).catch(() => {});
    });
  });
  return { ok: true, ctxState: ctx.state, tracks: stream.getAudioTracks().length };
}

function stop() {
  if (timer) clearInterval(timer);
  timer = null;
  if (stream) stream.getTracks().forEach((track) => track.stop());
  stream = null;
  if (ctx) ctx.close().catch(() => {});
  ctx = null;
}
