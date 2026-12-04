/**
 * Runs a real AudioWorklet processor file (e.g. packages/audio-kit/public/pcm-worklet.js) inside a Node VM,
 * feeding it 128-sample render quanta exactly like the browser's audio thread does. Lets the evaluation and the
 * unit tests exercise the shipped worklet code byte-for-byte, without a browser.
 */
import fs from "node:fs";
import vm from "node:vm";

export interface WorkletMessage {
  type: string;
  [k: string]: unknown;
}

export interface WorkletRun {
  messages: WorkletMessage[];
  /** Posts a message to the processor (as node.port.postMessage would) and returns what it posted back. */
  post(msg: unknown): WorkletMessage[];
}

/**
 * @param inputs  per input-channel Float32 sample arrays, all the same length, at `sampleRate`
 * @param processorOptions  passed as `options.processorOptions` to the processor constructor
 */
export function runWorklet(
  file: string,
  sampleRate: number,
  inputs: Float32Array[],
  processorOptions: Record<string, unknown> = {},
  quantum = 128,
): WorkletRun {
  const messages: WorkletMessage[] = [];
  let Proc: any = null;
  class AudioWorkletProcessor {
    port: { postMessage: (m: any, transfer?: unknown[]) => void; onmessage: ((e: { data: unknown }) => void) | null };
    constructor() {
      this.port = { postMessage: (m) => messages.push(m), onmessage: null };
    }
  }
  const ctx = vm.createContext({
    sampleRate,
    currentTime: 0,
    currentFrame: 0,
    AudioWorkletProcessor,
    registerProcessor: (_name: string, cls: unknown) => (Proc = cls),
    console,
  });
  vm.runInContext(fs.readFileSync(file, "utf8"), ctx, { filename: file });
  if (!Proc) throw new Error(`${file} did not call registerProcessor`);
  const proc = new Proc({ processorOptions, numberOfInputs: 1, numberOfOutputs: 1 });

  const n = inputs[0]?.length ?? 0;
  for (let off = 0; off < n; off += quantum) {
    const len = Math.min(quantum, n - off);
    // browsers always deliver full 128-frame quanta; pad the final one with silence
    const block = inputs.map((ch) => {
      const b = new Float32Array(quantum);
      b.set(ch.subarray(off, off + len));
      return b;
    });
    ctx.currentFrame = off;
    ctx.currentTime = off / sampleRate;
    proc.process([block], [[new Float32Array(quantum)]], {});
  }
  return {
    messages,
    post(msg) {
      const before = messages.length;
      proc.port.onmessage?.({ data: msg });
      return messages.slice(before);
    },
  };
}

/** Concatenate the Int16 PCM of `frame` messages (optionally only those for one source). */
export function collectPcm(messages: WorkletMessage[], source?: string): Int16Array[] {
  const out: Int16Array[] = [];
  for (const m of messages) {
    if (m.type !== "frame") continue;
    if (source !== undefined && m.source !== source) continue;
    out.push(new Int16Array(m.pcm as ArrayBuffer));
  }
  return out;
}
