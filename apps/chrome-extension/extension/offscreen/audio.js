// Call audio for the engine: tab audio (lead) and the microphone (rep) as 16-bit PCM chunks of AUDIO_CHUNK_MS.
// Rules: docs/design/02-transcription.md, section "Скрытая страница".
(() => {
  'use strict';
  const BC = (globalThis.BC = globalThis.BC || {});

  let engineCtx = null; // one 16 kHz context for all tracks of the call; closed by close()

  async function ensureEngineContext() {
    if (!engineCtx) {
      const ctx = new AudioContext({ sampleRate: BC.config.ASR_SAMPLE_RATE });
      await ctx.audioWorklet.addModule(chrome.runtime.getURL('offscreen/pcm-worklet.js'));
      engineCtx = ctx;
    }
    if (engineCtx.state !== 'running') await engineCtx.resume().catch(() => {});
    return engineCtx;
  }

  // Feeds one stream to the engine context. Returns a function that stops the feed.
  function toChunks(ctx, stream, onChunk) {
    const source = ctx.createMediaStreamSource(stream);
    const node = new AudioWorkletNode(ctx, 'pcm-worklet', {
      processorOptions: { chunkSamples: (BC.config.AUDIO_CHUNK_MS * BC.config.ASR_SAMPLE_RATE) / 1000 },
    });
    node.port.onmessage = (e) => onChunk(new Int16Array(e.data));
    source.connect(node); // deliberately not connected to any output: the microphone must never reach the speakers
    return () => {
      node.port.onmessage = null;
      source.disconnect();
      node.disconnect();
    };
  }

  const stopStream = (stream) => stream.getTracks().forEach((t) => t.stop());

  // Calls fn() when the stream's audio ends by itself (the tab went away, the device was unplugged).
  // stop() ends the tracks ourselves, which does not fire this event.
  function onStreamEnded(stream, fn) {
    for (const t of stream.getAudioTracks()) t.addEventListener('ended', fn);
  }

  // Engine context for the stream, or the stream is closed again: a failed start must not keep the capture running.
  async function engineFor(stream) {
    try {
      return await ensureEngineContext();
    } catch (e) {
      stopStream(stream);
      throw e;
    }
  }

  // lead: {kind: "tab", streamId} or {kind: "device"} (the test device, e2e only). Resolves to {stop(), onEnded(fn)}.
  async function startLead(lead, onChunk) {
    const constraints =
      lead.kind === 'tab'
        ? { audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: lead.streamId } }, video: false }
        : { audio: true, video: false };
    const stream = await navigator.mediaDevices.getUserMedia(constraints);
    const stopChunks = toChunks(await engineFor(stream), stream, onChunk);

    // The tab's audio goes to the speakers too, so the manager hears the lead. A device is not played back.
    // If that fails, the capture stops: a failed start must not keep the tab captured.
    let play = null;
    if (lead.kind === 'tab') {
      try {
        play = new AudioContext();
        play.createMediaStreamSource(stream).connect(play.destination);
        await play.resume().catch(() => {});
      } catch (e) {
        stopChunks();
        stopStream(stream);
        if (play) play.close().catch(() => {});
        throw e;
      }
    }

    const endedListeners = [];
    onStreamEnded(stream, () => endedListeners.forEach((fn) => fn()));
    let stopped = false;
    return {
      stop() {
        if (stopped) return;
        stopped = true;
        stopChunks();
        stopStream(stream);
        if (play) play.close().catch(() => {});
      },
      onEnded(fn) {
        endedListeners.push(fn);
      },
    };
  }

  // The microphone with this label (the name Meet gives it), else the default one.
  // Resolves to {stop(), onEnded(fn), found}. Never played back.
  async function startMic(label, onChunk) {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const device = label ? devices.find((d) => d.kind === 'audioinput' && d.label === label) : undefined;
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: device ? { deviceId: { exact: device.deviceId } } : true,
      video: false,
    });
    const stopChunks = toChunks(await engineFor(stream), stream, onChunk);

    const endedListeners = [];
    onStreamEnded(stream, () => endedListeners.forEach((fn) => fn()));
    let stopped = false;
    return {
      found: device !== undefined,
      stop() {
        if (stopped) return;
        stopped = true;
        stopChunks();
        stopStream(stream);
      },
      onEnded(fn) {
        endedListeners.push(fn);
      },
    };
  }

  async function close() {
    const ctx = engineCtx;
    engineCtx = null;
    if (ctx) await ctx.close().catch(() => {});
  }

  BC.audio = { startLead, startMic, close };
})();
