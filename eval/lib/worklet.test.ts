/**
 * Tests the shipped capture worklet (packages/audio-kit/public/pcm-worklet.js) byte-for-byte in a Node VM, and
 * measures its resampler against the previous one (eval/legacy/pcm-worklet.v1.js). Run:
 *   node --test --experimental-strip-types eval/lib/worklet.test.ts       (or: npx tsx --test eval/lib/worklet.test.ts)
 * Set PRINT_RESAMPLER=1 to print the measured numbers used in TRANSCRIPTION_IMPROVEMENTS.md.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { collectPcm, runWorklet } from "./worklet-sim.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const NEW = path.join(root, "packages/audio-kit/public/pcm-worklet.js");
const OLD = path.join(root, "eval/legacy/pcm-worklet.v1.js");

const sine = (hz: number, sr: number, sec: number, amp = 0.5) => {
  const a = new Float32Array(Math.round(sr * sec));
  for (let i = 0; i < a.length; i++) a[i] = amp * Math.sin((2 * Math.PI * hz * i) / sr);
  return a;
};
const concat = (xs: Int16Array[]) => {
  const out = new Float64Array(xs.reduce((n, x) => n + x.length, 0));
  let o = 0;
  for (const x of xs) for (let i = 0; i < x.length; i++) out[o++] = x[i] / 32768;
  return out;
};
/** RMS over the steady-state middle of the signal (skips filter warm-up and the padded tail). */
const midRms = (x: Float64Array) => {
  const a = Math.floor(x.length * 0.2);
  const b = Math.floor(x.length * 0.8);
  let s = 0;
  for (let i = a; i < b; i++) s += x[i] * x[i];
  return Math.sqrt(s / (b - a));
};
/** Least-squares fit of a sine at `hz` (16 kHz); returns residual power / signal power in dB (= −SNR). */
const residualDb = (x: Float64Array, hz: number) => {
  const a = Math.floor(x.length * 0.2);
  const b = Math.floor(x.length * 0.8);
  let ss = 0, cc = 0, sc = 0, xs = 0, xc = 0;
  for (let i = a; i < b; i++) {
    const s = Math.sin((2 * Math.PI * hz * i) / 16000);
    const c = Math.cos((2 * Math.PI * hz * i) / 16000);
    ss += s * s; cc += c * c; sc += s * c; xs += x[i] * s; xc += x[i] * c;
  }
  const det = ss * cc - sc * sc;
  const A = (xs * cc - xc * sc) / det;
  const B = (xc * ss - xs * sc) / det;
  let sig = 0, res = 0;
  for (let i = a; i < b; i++) {
    const fit = A * Math.sin((2 * Math.PI * hz * i) / 16000) + B * Math.cos((2 * Math.PI * hz * i) / 16000);
    sig += fit * fit;
    res += (x[i] - fit) ** 2;
  }
  return 10 * Math.log10(res / sig);
};
const db = (r: number) => 20 * Math.log10(r);

function measure(file: string, sr: number, hz: number, opts: Record<string, unknown> = {}) {
  const run = runWorklet(file, sr, [sine(hz, sr, 2)], opts);
  return concat(collectPcm(run.messages, opts.sources ? "mic" : undefined));
}

const report: Record<string, string> = {};

for (const sr of [48000, 44100]) {
  test(`@${sr} Hz: passband 1 kHz is preserved with high SNR (new ≥ old)`, () => {
    const n = measure(NEW, sr, 1000, { sources: ["mic"] });
    const o = measure(OLD, sr, 1000);
    const gainNew = db(midRms(n) / (0.5 / Math.SQRT2));
    const snrNew = -residualDb(n, 1000);
    const snrOld = -residualDb(o, 1000);
    report[`${sr} 1kHz gain new`] = gainNew.toFixed(2) + " dB";
    report[`${sr} 1kHz SNR new/old`] = `${snrNew.toFixed(1)} / ${snrOld.toFixed(1)} dB`;
    assert.ok(Math.abs(gainNew) < 0.1, `gain ${gainNew}`);
    assert.ok(snrNew > 60, `snr ${snrNew}`);
    assert.ok(snrNew >= snrOld - 1);
  });

  test(`@${sr} Hz: 6.5 kHz (upper speech band, fricatives) is kept`, () => {
    const g = db(midRms(measure(NEW, sr, 6500, { sources: ["mic"] })) / (0.5 / Math.SQRT2));
    report[`${sr} 6.5kHz gain new/old`] = `${g.toFixed(2)} / ${db(midRms(measure(OLD, sr, 6500)) / (0.5 / Math.SQRT2)).toFixed(2)} dB`;
    assert.ok(g > -1, `6.5 kHz attenuated by ${g} dB`);
  });

  for (const hz of [9000, 10000, 12000]) {
    test(`@${sr} Hz: ${hz} Hz input (aliases to ${16000 - hz} Hz) is rejected ≥ 55 dB`, () => {
      const rn = db(midRms(measure(NEW, sr, hz, { sources: ["mic"] })) / (0.5 / Math.SQRT2));
      const ro = db(midRms(measure(OLD, sr, hz)) / (0.5 / Math.SQRT2));
      report[`${sr} ${hz}Hz alias new/old`] = `${rn.toFixed(1)} / ${ro.toFixed(1)} dB`;
      assert.ok(rn < -55, `alias at ${rn} dB`);
      assert.ok(rn < ro - 20, "new resampler should reject aliasing far better than the old one");
    });
  }
}

test("two sources stay separate: a tone on ch1 (tab) never leaks into mic frames", () => {
  const sr = 48000;
  const tab = sine(440, sr, 1);
  const mic = new Float32Array(tab.length);
  const run = runWorklet(NEW, sr, [mic, tab], { sources: ["mic", "tab"] });
  const m = concat(collectPcm(run.messages, "mic"));
  const t = concat(collectPcm(run.messages, "tab"));
  assert.equal(midRms(m), 0);
  assert.ok(midRms(t) > 0.3);
});

test("frames: 1600 samples, shared seq clock per source, contiguous, with level metadata", () => {
  const sr = 48000;
  const x = sine(300, sr, 1.05);
  const run = runWorklet(NEW, sr, [x, x], { sources: ["mic", "tab"] });
  for (const src of ["mic", "tab"]) {
    const fr = run.messages.filter((m) => m.type === "frame" && m.source === src);
    assert.equal(fr.length, 10);
    fr.forEach((f, i) => {
      assert.equal(f.seq, i);
      assert.equal((f.pcm as ArrayBuffer).byteLength, 3200);
      assert.ok((f.rms as number) > 0.2 && (f.peak as number) <= 0.51 && f.clipped === 0);
    });
  }
  const flushed = run.post({ type: "flush" });
  const partial = flushed.filter((m) => m.type === "frame");
  assert.equal(partial.length, 2, "each source flushes its partial frame");
  assert.ok(partial.every((f) => f.seq === 10 && f.last === true && (f.pcm as ArrayBuffer).byteLength < 3200));
  assert.equal(flushed.at(-1)!.type, "flushed");
});

test("output is little-endian Int16, rounded and clamped (full-scale input does not wrap)", () => {
  const sr = 48000;
  const x = new Float32Array(sr).fill(1.5); // over-range DC
  const run = runWorklet(NEW, sr, [x], { sources: ["mic"] });
  const pcm = collectPcm(run.messages)[3];
  const bytes = new Uint8Array(pcm.buffer);
  assert.equal(bytes[0] | (bytes[1] << 8), 32767);
  assert.ok(pcm.every((v) => v === 32767));
  const f = run.messages.find((m) => m.type === "frame" && m.seq === 3)!;
  assert.ok((f.clipped as number) > 0);
});

test("long run: output sample count tracks input duration exactly (no drift) at 44.1 kHz", () => {
  const sr = 44100;
  const sec = 30;
  const run = runWorklet(NEW, sr, [new Float32Array(sr * sec)], { sources: ["mic"] });
  const frames = run.messages.filter((m) => m.type === "frame").length;
  assert.equal(frames, sec * 10 - 1 + 0, "≈ 10 frames/s; the last frame is completed only after the kernel delay");
});

test.after(() => {
  if (process.env.PRINT_RESAMPLER) console.log(JSON.stringify(report, null, 2));
});
