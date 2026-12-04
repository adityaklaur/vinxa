/**
 * Vinxa PCM AudioWorklet (blueprint §04 step 3).
 * Input: mono/stereo Float32 at the AudioContext rate (usually 48 kHz).
 * Output (via port): { type: "frame", pcm: ArrayBuffer (Int16 LE, 1600 samples = 100 ms @ 16 kHz), seq, level }
 * Resampling: 2× cascaded Butterworth low-pass (~7 kHz) then fractional-position linear interpolation.
 * Filter + phase state persist across blocks so there are no clicks at block edges.
 * Serve this file at /worklets/pcm-worklet.js (Next.js: put it in apps/web/public/worklets/).
 */
const TARGET_RATE = 16000;
const FRAME_SAMPLES = 1600;

class Biquad {
  constructor(fs, fc, q) {
    const w = (2 * Math.PI * fc) / fs;
    const a = Math.sin(w) / (2 * q);
    const c = Math.cos(w);
    const a0 = 1 + a;
    this.b0 = (1 - c) / 2 / a0;
    this.b1 = (1 - c) / a0;
    this.b2 = (1 - c) / 2 / a0;
    this.a1 = (-2 * c) / a0;
    this.a2 = (1 - a) / a0;
    this.x1 = this.x2 = this.y1 = this.y2 = 0;
  }
  run(x) {
    const y = this.b0 * x + this.b1 * this.x1 + this.b2 * this.x2 - this.a1 * this.y1 - this.a2 * this.y2;
    this.x2 = this.x1;
    this.x1 = x;
    this.y2 = this.y1;
    this.y1 = y;
    return y;
  }
}

class PcmProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ratio = sampleRate / TARGET_RATE; // input samples per output sample
    this.lp1 = new Biquad(sampleRate, 7000, 0.5412);
    this.lp2 = new Biquad(sampleRate, 7000, 1.3066);
    this.pos = 0; // fractional read position relative to current block
    this.prev = 0; // last filtered input sample of previous block
    this.out = new Int16Array(FRAME_SAMPLES);
    this.n = 0;
    this.seq = 0;
    this.sumSq = 0;
    this.port.onmessage = (e) => {
      if (e.data?.type === "flush") {
        this.emit(true);
        this.port.postMessage({ type: "flushed", seq: this.seq });
      }
    };
  }

  emit(partial) {
    if (this.n === 0) return;
    const pcm = partial ? this.out.slice(0, this.n) : this.out.slice();
    const level = Math.min(1, Math.sqrt(this.sumSq / this.n) * 4);
    this.port.postMessage({ type: "frame", pcm: pcm.buffer, seq: this.seq++, level }, [pcm.buffer]);
    this.n = 0;
    this.sumSq = 0;
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || input.length === 0 || input[0].length === 0) return true;
    const len = input[0].length;
    const chans = input.length;

    // mono mix + anti-alias filter
    const filtered = new Float32Array(len);
    for (let i = 0; i < len; i++) {
      let s = 0;
      for (let c = 0; c < chans; c++) s += input[c][i];
      filtered[i] = this.lp2.run(this.lp1.run(s / chans));
    }

    // resample: positions are in [-1, len) where -1 refers to `this.prev`
    // strict "<": at pos === len-1 the next sample isn't here yet; it is handled as pos -1 (this.prev) next block
    while (this.pos < len - 1) {
      const i = Math.floor(this.pos);
      const f = this.pos - i;
      const a = i < 0 ? this.prev : filtered[i];
      const b = filtered[i + 1];
      let v = a + (b - a) * f;
      v = v > 1 ? 1 : v < -1 ? -1 : v;
      this.sumSq += v * v;
      this.out[this.n++] = v < 0 ? v * 0x8000 : v * 0x7fff;
      if (this.n === FRAME_SAMPLES) this.emit(false);
      this.pos += this.ratio;
    }
    this.pos -= len;
    this.prev = filtered[len - 1];
    return true;
  }
}

registerProcessor("vinxa-pcm", PcmProcessor);
