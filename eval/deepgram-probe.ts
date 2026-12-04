/**
 * Talks to Deepgram DIRECTLY (no Vinxa server in between) so errors from the provider can be told apart from
 * errors our pipeline introduces, and so every query parameter we use can be validated against the live API.
 *
 *   npx tsx eval/deepgram-probe.ts --scenario en-in-tech [--source mic] [--mode stream|batch]
 *        [--params "model=nova-3&language=en-IN&diarize_model=latest"] [--keyterms] [--speed 1] [--json out.json]
 *
 * Audio goes through the shipped worklet first (48 kHz → 16 kHz), exactly as in the browser.
 * Needs DEEPGRAM_API_KEY in the environment (e.g. `--env-file=apps/api/.env`). The key is never printed.
 */
import fs from "node:fs";
import path from "node:path";
import WebSocket from "ws";
import { readWav } from "./lib/wav.ts";
import { runWorklet } from "./lib/worklet-sim.ts";

const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i];
  if (a.startsWith("--")) args.set(a.slice(2), process.argv[i + 1]?.startsWith("--") || i + 1 >= process.argv.length ? "true" : process.argv[++i]);
}
const KEY = process.env.DEEPGRAM_API_KEY;
if (!KEY) throw new Error("DEEPGRAM_API_KEY not set");
const dir = path.join(import.meta.dirname, "data/synthetic", args.get("scenario") ?? "en-in-tech");
const ref = JSON.parse(fs.readFileSync(path.join(dir, "reference.json"), "utf8"));
const source = (args.get("source") ?? Object.keys(ref.sources)[0]) as "mic" | "tab";
const mode = args.get("mode") ?? "stream";
const speed = Number(args.get("speed") ?? 1);

const wav = readWav(path.join(dir, ref.sources[source]));
const run = runWorklet(path.join(import.meta.dirname, "../packages/audio-kit/public/pcm-worklet.js"), wav.sampleRate, [wav.channels[0]], { sources: ["mic"] });
run.post({ type: "flush" });
const frames = run.messages.filter((m) => m.type === "frame").map((m) => Buffer.from(m.pcm as ArrayBuffer));
const pcm = Buffer.concat(frames);

const params = new URLSearchParams(args.get("params") ?? "model=nova-3&diarize_model=latest&punctuate=true&smart_format=true");
if (!params.has("encoding") && mode === "stream") params.set("encoding", "linear16"), params.set("sample_rate", "16000");
if (args.get("keyterms") === "true") for (const k of ref.keyterms) params.append("keyterm", k);

interface W {
  word: string;
  punctuated_word?: string;
  start: number;
  end: number;
  speaker?: number;
  speaker_confidence?: number;
  confidence: number;
  language?: string;
}
const finals: W[] = [];
const out: any = { scenario: ref.id, source, mode, params: params.toString().replace(/keyterm=[^&]*/g, "keyterm=…"), messages: [] };

if (mode === "batch") {
  // WAV wrapper so the batch API can sniff the container
  const h = Buffer.alloc(44);
  h.write("RIFF", 0, "ascii"); h.writeUInt32LE(36 + pcm.length, 4); h.write("WAVEfmt ", 8, "ascii");
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(16000, 24);
  h.writeUInt32LE(32000, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write("data", 36, "ascii"); h.writeUInt32LE(pcm.length, 40);
  const t = performance.now();
  const r = await fetch(`https://api.deepgram.com/v1/listen?${params}`, {
    method: "POST",
    headers: { Authorization: `Token ${KEY}`, "Content-Type": "audio/wav" },
    body: Buffer.concat([h, pcm]),
  });
  const body: any = await r.json();
  console.log(`HTTP ${r.status} in ${Math.round(performance.now() - t)} ms`);
  if (!r.ok) {
    console.log(JSON.stringify(body));
    process.exit(1);
  }
  out.messages.push({ metadata: { ...body.metadata, request_id: undefined } });
  finals.push(...(body.results.channels[0].alternatives[0].words as W[]));
  console.log("diarize_info:", JSON.stringify(body.metadata?.diarize_info ?? null), "models:", JSON.stringify(body.metadata?.model_info ? Object.values(body.metadata.model_info).map((m: any) => m.name + ":" + m.version) : null));
} else {
  const ws = new WebSocket(`wss://api.deepgram.com/v1/listen?${params}`, { headers: { Authorization: `Token ${KEY}` } });
  await new Promise<void>((res, rej) => {
    ws.once("open", () => res());
    ws.once("unexpected-response", (_q, r) => {
      let b = "";
      r.on("data", (c) => (b += c));
      r.on("end", () => rej(new Error(`Deepgram HTTP ${r.statusCode} ${r.headers["dg-error"] ?? ""} ${b}`)));
    });
    ws.once("error", rej);
  });
  const closed = new Promise<void>((r) => ws.on("close", () => r()));
  ws.on("message", (d) => {
    const m = JSON.parse(d.toString());
    if (m.type === "Results") {
      out.messages.push({ is_final: m.is_final, speech_final: m.speech_final, from_finalize: m.from_finalize, start: m.start, duration: m.duration, words: m.channel.alternatives[0].words });
      if (m.is_final) finals.push(...m.channel.alternatives[0].words);
    } else out.messages.push({ type: m.type, ...(m.type === "Metadata" ? { model_info: m.model_info } : m) });
  });
  const t0 = performance.now();
  for (let k = 0; k < frames.length; k++) {
    const wait = t0 + ((k + 1) * 100) / speed - performance.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    ws.send(frames[k]);
  }
  ws.send(JSON.stringify({ type: "Finalize" }));
  ws.send(JSON.stringify({ type: "CloseStream" }));
  await closed;
}

// print turns by raw provider speaker id, plus which reference speaker was actually talking at each word
const refAt = (ms: number) => ref.turns.find((t: any) => ms >= t.startMs - 150 && ms <= t.endMs + 150)?.speaker ?? "-";
let line = "";
let cur: number | undefined = -1;
for (const w of finals) {
  if (w.speaker !== cur) {
    if (line) console.log(line);
    cur = w.speaker;
    line = `[${w.start.toFixed(2)}] dg${w.speaker ?? "?"}:`;
  }
  const truth = refAt(((w.start + w.end) / 2) * 1000);
  line += ` ${w.punctuated_word ?? w.word}${w.speaker_confidence !== undefined ? `(${w.speaker_confidence.toFixed(2)})` : ""}<${truth}>`;
}
console.log(line);
const sample = finals[0];
console.log("\nword fields:", sample ? Object.keys(sample).join(",") : "(none)");
if (args.get("json")) fs.writeFileSync(args.get("json")!, JSON.stringify(out, null, 2));
