/**
 * Vinxa PCM AudioWorklet — source-aware capture (v2).
 *
 * Input:  one input with 2 channels at the AudioContext rate (usually 48 kHz, sometimes 44.1 kHz):
 *           channel 0 = microphone, channel 1 = shared tab   (the recorder wires this with a ChannelMerger)
 *         Sources are never mixed: each keeps its own resampler state and its own frames.
 * Output (via port), per source, every 100 ms:
 *   { type: "frame", source: "mic"|"tab", seq, pcm: ArrayBuffer (Int16 little-endian, 1600 samples @ 16 kHz),
 *     rms, peak, clipped, level }
 *   seq is shared by all sources: frame k of every source covers the same 100 ms of the meeting clock.
 *   { type: "stats", sampleRate, ratio, quanta, glitches, glitchFrames }   about once a second
 *
 * Resampling: Kaiser-windowed sinc low-pass (cut-off 8 kHz; measured: flat to 6.5 kHz, ≥ 75 dB rejection of 9–12 kHz
 * input at 48 and 44.1 kHz — eval/lib/worklet.test.ts) so content
 * that would alias back into the speech band is suppressed), evaluated at the exact fractional input position through a
 * 64-phase table with linear phase interpolation. Works for any input rate. Latency ≈ 22 output samples (1.4 ms).
 * The previous worklet used a 4th-order Butterworth at 7 kHz + linear interpolation: only 11–25 dB of
 * alias rejection (measured), so sibilant energy at 8–12 kHz folded back into the 4–8 kHz speech band.
 *
 * Silence is produced when a source has no signal, so the meeting clock never stalls.
 * Serve this file at /worklets/pcm-worklet.js (Next.js: apps/web/public/worklets/).
 */
const TARGET_RATE = 16000;
const FRAME_SAMPLES = 1600;
const HALF_WIDTH_OUT = 22; // kernel half-width in OUTPUT samples (scaled by the rate ratio)
const PHASES = 64;
const KAISER_BETA = 6.8; // ≈ 70 dB side-lobe attenuation
const LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

function besselI0(x) {
  let sum = 1;
  let term = 1;
  const q = (x * x) / 4;
  for (let k = 1; k < 50; k++) {
    term *= q / (k * k);
    sum += term;
    if (term < sum * 1e-12) break;
  }
  return sum;
}

/** Polyphase table: row p holds h(i − p/PHASES) for i = −K+1 … K, each row normalised to unit DC gain. */
function buildTable(ratio) {
  const K = Math.max(2, Math.ceil(HALF_WIDTH_OUT * ratio));
  const taps = 2 * K;
  const table = new Float32Array((PHASES + 1) * taps);
  const i0b = besselI0(KAISER_BETA);
  const fc = 1 / Math.max(1, ratio); // cut-off relative to input Nyquist·2 (= 8 kHz when downsampling)
  for (let p = 0; p <= PHASES; p++) {
    const frac = p / PHASES;
    let sum = 0;
    for (let j = 0; j < taps; j++) {
      const t = j - K + 1 - frac; // distance (input samples) from the output position
      const x = fc * t;
      const sinc = x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x);
      const r = t / K;
      const w = Math.abs(r) >= 1 ? 0 : besselI0(KAISER_BETA * Math.sqrt(1 - r * r)) / i0b;
      const v = fc * sinc * w;
      table[p * taps + j] = v;
      sum += v;
    }
    for (let j = 0; j < taps; j++) table[p * taps + j] /= sum;
  }
  return { K, taps, table };
}

class SourceResampler {
  constructor(name, ratio, kernel) {
    this.name = name;
    this.ratio = ratio;
    this.k = kernel;
    // history buffer; buf[0] is input index `base`. Start with K−1 zeros so the first output is defined.
    this.buf = new Float32Array(4096);
    this.len = kernel.K - 1;
    this.base = -(kernel.K - 1);
    this.pos = 0; // absolute input position of the next output sample
    this.out = new Int16Array(FRAME_SAMPLES);
    this.n = 0;
    this.seq = 0;
    this.sumSq = 0;
    this.peak = 0;
    this.clipped = 0;
  }

  push(input) {
    if (this.len + input.length > this.buf.length) {
      const nb = new Float32Array((this.len + input.length) * 2);
      nb.set(this.buf.subarray(0, this.len));
      this.buf = nb;
    }
    for (let i = 0; i < input.length; i++) {
      const v = input[i];
      if (v >= 0.999 || v <= -0.999) this.clipped++;
      this.buf[this.len + i] = v;
    }
    this.len += input.length;
  }

  /** Produce every output sample whose kernel support is fully available; calls emit(frame) per full frame. */
  run(emit) {
    const { K, taps, table } = this.k;
    const last = this.base + this.len - 1; // last available input index
    while (Math.floor(this.pos) + K <= last) {
      const n0 = Math.floor(this.pos);
      const frac = (this.pos - n0) * PHASES;
      const p = Math.floor(frac);
      const a = frac - p;
      const r0 = p * taps;
      const r1 = r0 + taps;
      const start = n0 - K + 1 - this.base;
      let acc = 0;
      if (a === 0) for (let j = 0; j < taps; j++) acc += this.buf[start + j] * table[r0 + j];
      else for (let j = 0; j < taps; j++) acc += this.buf[start + j] * (table[r0 + j] + a * (table[r1 + j] - table[r0 + j]));
      this.write(acc, emit);
      this.pos += this.ratio;
    }
    // drop input no longer needed (keep K−1 samples of history before the next position)
    const keepFrom = Math.floor(this.pos) - K + 1;
    const drop = keepFrom - this.base;
    if (drop > 0) {
      this.buf.copyWithin(0, drop, this.len);
      this.len -= drop;
      this.base += drop;
    }
  }

  write(v, emit) {
    const c = v > 1 ? 1 : v < -1 ? -1 : v;
    this.sumSq += c * c;
    const a = c < 0 ? -c : c;
    if (a > this.peak) this.peak = a;
    this.out[this.n++] = Math.round(c < 0 ? c * 32768 : c * 32767);
    if (this.n === FRAME_SAMPLES) emit(this.frame(false));
  }

  frame(partial) {
    const n = this.n;
    const bytes = new ArrayBuffer(n * 2);
    if (LITTLE_ENDIAN) new Int16Array(bytes).set(this.out.subarray(0, n));
    else {
      const dv = new DataView(bytes);
      for (let i = 0; i < n; i++) dv.setInt16(i * 2, this.out[i], true); // linear16 is little-endian
    }
    const rms = n ? Math.sqrt(this.sumSq / n) : 0;
    const f = { type: "frame", source: this.name, seq: this.seq++, pcm: bytes, rms, peak: this.peak, clipped: this.clipped, last: partial };
    this.n = 0;
    this.sumSq = 0;
    this.peak = 0;
    this.clipped = 0;
    return f;
  }
}

class PcmProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const o = (options && options.processorOptions) || {};
    this.sources = Array.isArray(o.sources) && o.sources.length ? o.sources : ["mic"];
    this.channelOf = { mic: 0, tab: 1, ...(o.channelMap || {}) };
    this.ratio = sampleRate / TARGET_RATE;
    const kernel = buildTable(this.ratio);
    this.rs = this.sources.map((s) => new SourceResampler(s, this.ratio, kernel));
    this.silence = new Float32Array(128);
    this.quanta = 0;
    this.lastFrame = -1;
    this.glitches = 0;
    this.glitchFrames = 0;
    this.statsEvery = Math.round(sampleRate / 128);
    this.flushed = false;
    this.port.onmessage = (e) => {
      if (e.data && e.data.type === "flush") {
        for (const r of this.rs) if (r.n > 0) this.post(r.frame(true));
        this.flushed = true;
        this.port.postMessage({ type: "flushed", seq: this.rs[0] ? this.rs[0].seq : 0 });
      }
    };
  }

  post(f) {
    this.port.postMessage({ ...f, level: Math.min(1, f.rms * 4) }, [f.pcm]);
  }

  process(inputs) {
    if (this.flushed) return false;
    const input = inputs[0] || [];
    const len = input[0] ? input[0].length : 128;
    // audio-thread dropouts show up as jumps in currentFrame (global in AudioWorkletGlobalScope)
    if (typeof currentFrame === "number") {
      if (this.lastFrame >= 0 && currentFrame !== this.lastFrame + len) {
        this.glitches++;
        this.glitchFrames += Math.max(0, currentFrame - this.lastFrame - len);
      }
      this.lastFrame = currentFrame;
    }
    for (const r of this.rs) {
      let ch = this.channelOf[r.name];
      // a single-channel input (one source wired directly) feeds whichever source is configured
      if (input.length === 1) ch = 0;
      const data = input[ch] && input[ch].length ? input[ch] : this.silence.length === len ? this.silence : (this.silence = new Float32Array(len));
      r.push(data);
      r.run((f) => this.post(f));
    }
    if (++this.quanta % this.statsEvery === 0)
      this.port.postMessage({ type: "stats", sampleRate, ratio: this.ratio, quanta: this.quanta, glitches: this.glitches, glitchFrames: this.glitchFrames });
    return true;
  }
}

registerProcessor("vinxa-pcm", PcmProcessor);
