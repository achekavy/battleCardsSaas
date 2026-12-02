// AudioWorklet: turns the context's Float32 audio (channels averaged) into Int16 chunks of chunkSamples for the page.
// Runs in the audio thread: no BC, no chrome.*. Rules: docs/design/02-transcription.md, section "Скрытая страница".
class PcmWorklet extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.chunkSamples = options.processorOptions.chunkSamples;
    this.chunk = new Int16Array(this.chunkSamples);
    this.filled = 0;
  }

  process(inputs) {
    const channels = inputs[0];
    if (!channels || channels.length === 0) return true;
    const frames = channels[0].length;
    for (let i = 0; i < frames; i++) {
      let sum = 0;
      for (const channel of channels) sum += channel[i];
      const v = Math.max(-1, Math.min(1, sum / channels.length));
      this.chunk[this.filled++] = v < 0 ? v * 0x8000 : v * 0x7fff;
      if (this.filled === this.chunkSamples) {
        const out = this.chunk.buffer;
        this.port.postMessage(out, [out]);
        this.chunk = new Int16Array(this.chunkSamples);
        this.filled = 0;
      }
    }
    return true;
  }
}

registerProcessor('pcm-worklet', PcmWorklet);
