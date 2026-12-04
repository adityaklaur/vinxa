/**
 * Vinxa transcription evaluation runner.
 *
 *   npx tsx eval/run.ts --api http://localhost:8090 --label improved [--pipeline v2|legacy] [--only id,id] [--data dir]
 *
 * For every scenario in the dataset it reproduces what the browser does, end to end, against a RUNNING API:
 *   48 kHz source WAVs → the real AudioWorklet code (in a Node VM) → 100 ms 16 kHz PCM frames →
 *   REST create meeting → WebSocket (real-time pacing) → STT → transcript engine → persisted segments.
 * Then it scores the persisted transcript (what notes are generated from) against the exact reference.
 *
 *   --pipeline legacy  reproduces the ORIGINAL client: tab+mic mixed to mono at 0.5 gain each, legacy worklet,
 *                      no language / no keyterms in the create request (exactly what the old web app sent),
 *                      raw un-tagged frames, no reconnect.
 *   --pipeline v2      the improved client: per-source frames, language + keyterms, sequence numbers, resume.
 *
 * Nothing here is mocked: when the API runs with a Deepgram key these are real recognitions. When it runs in
 * mock-STT mode the scores are meaningless and the runner refuses to report them unless --allow-mock is given.
 */
import fs from "node:fs";
import path from "node:path";
import WebSocket from "ws";
import { cer, cpWer, der, median, p95, wer, type SpeakerSpan } from "./lib/metrics.ts";
import { readWav } from "./lib/wav.ts";
import { collectPcm, runWorklet } from "./lib/worklet-sim.ts";

const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i];
  if (a.startsWith("--")) args.set(a.slice(2), process.argv[i + 1]?.startsWith("--") || i + 1 >= process.argv.length ? "true" : process.argv[++i]);
}
const API = (args.get("api") ?? "http://localhost:8090").replace(/\/$/, "");
const PIPELINE = (args.get("pipeline") ?? "v2") as "v2" | "legacy";
const LABEL = args.get("label") ?? PIPELINE;
const DATA = path.resolve(args.get("data") ?? path.join(import.meta.dirname, "data/synthetic"));
const ONLY = args.get("only")?.split(",");
const ROOT = path.resolve(import.meta.dirname, "..");
const LEGACY_WORKLET = path.join(import.meta.dirname, "legacy/pcm-worklet.v1.js");
const WORKLET = path.join(ROOT, "packages/audio-kit/public/pcm-worklet.js");
const OUT_DIR = path.resolve(args.get("out") ?? path.join(import.meta.dirname, "results"));
const REFINE = args.get("refine") === "true";

interface RefTurn {
  speaker: string;
  source: "mic" | "tab";
  startMs: number;
  endMs: number;
  text: string;
}
interface Reference {
  id: string;
  synthetic: boolean;
  description: string;
  tags: string[];
  language: string;
  sourceMode: "mic" | "tab" | "tab+mic";
  keyterms: string[];
  sampleRate: number;
  durationMs: number;
  sources: Partial<Record<"mic" | "tab", string>>;
  network: { dropAtMs: number; outageMs: number } | null;
  turns: RefTurn[];
}
interface HypSegment {
  id: string;
  startMs: number;
  endMs: number;
  speaker: string;
  text: string;
  source?: "mic" | "tab";
  words?: { w: string; s: number; e: number; c?: number }[];
}

const SOURCE_ID = { mic: 0, tab: 1 } as const;

const j = async (p: string, init: RequestInit = {}) => {
  const r = await fetch(API + p, { ...init, headers: { "content-type": "application/json", ...(init.headers ?? {}) } });
  const body = r.status === 204 ? null : await r.json().catch(() => null);
  if (!r.ok) throw new Error(`${init.method ?? "GET"} ${p} → ${r.status} ${JSON.stringify(body)}`);
  return body as any;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ───────────────────────── audio → frames ─────────────────────────

interface Frame {
  source: "mic" | "tab";
  seq: number;
  pcm: Buffer;
}

function framesFor(ref: Reference, dir: string): Frame[] {
  const load = (s: "mic" | "tab") => (ref.sources[s] ? readWav(path.join(dir, ref.sources[s]!)) : null);
  const mic = load("mic");
  const tab = load("tab");
  const rate = (mic ?? tab)!.sampleRate;
  const len = Math.max(mic?.channels[0].length ?? 0, tab?.channels[0].length ?? 0);
  const pad = (x: Float32Array | undefined) => {
    const o = new Float32Array(len);
    if (x) o.set(x);
    return o;
  };
  const out: Frame[] = [];
  if (PIPELINE === "legacy") {
    // Original recorder: every source → GainNode(0.5 if both) → ONE mono worklet input.
    const g = mic && tab ? 0.5 : 1;
    const m = pad(mic?.channels[0]);
    const t = pad(tab?.channels[0]);
    const mixed = new Float32Array(len);
    for (let i = 0; i < len; i++) mixed[i] = g * m[i] + g * t[i];
    const run = runWorklet(LEGACY_WORKLET, rate, [mixed]);
    run.post({ type: "flush" });
    collectPcm(run.messages).forEach((pcm, seq) => out.push({ source: tab && !mic ? "tab" : "mic", seq, pcm: Buffer.from(pcm.buffer) }));
    return out;
  }
  // Improved recorder: channel 0 = mic, channel 1 = tab, kept separate through the worklet.
  const sources = (["mic", "tab"] as const).filter((s) => ref.sources[s]);
  const run = runWorklet(WORKLET, rate, [pad(mic?.channels[0]), pad(tab?.channels[0])], { sources });
  run.post({ type: "flush" });
  for (const m of run.messages)
    if (m.type === "frame") out.push({ source: m.source as "mic" | "tab", seq: m.seq as number, pcm: Buffer.from(m.pcm as ArrayBuffer) });
  return out;
}

const header = (f: Frame) => {
  const h = Buffer.alloc(8);
  h.write("V2", 0, "ascii");
  h.writeUInt8(SOURCE_ID[f.source], 2);
  h.writeUInt8(0, 3);
  h.writeUInt32LE(f.seq, 4);
  return Buffer.concat([h, f.pcm]);
};

// ───────────────────────── one scenario ─────────────────────────

interface LagSample {
  kind: "interim" | "final";
  lagMs: number;
}

async function runScenario(ref: Reference, dir: string) {
  const frames = framesFor(ref, dir);
  const createBody: Record<string, unknown> = { title: `eval ${ref.id} (${LABEL})`, sourceMode: ref.sourceMode, consentConfirmed: true };
  if (PIPELINE === "v2") {
    createBody.language = ref.language;
    createBody.vocabulary = ref.keyterms;
    if (REFINE) createBody.refinement = { enabled: true, retainAudioConsent: true };
  }
  const { meetingId } = await j("/api/meetings", { method: "POST", body: JSON.stringify(createBody) });

  const lags: LagSample[] = [];
  const errors: string[] = [];
  let t0 = 0;
  let connected = false;
  let ws: WebSocket;
  let acked: Record<string, number> = {};
  let resumes = 0;
  let sttProvider = "";
  let lastDiag: any = null;
  const doneP: { resolve: (m: any) => void; p: Promise<any> } = {} as any;
  doneP.p = new Promise((r) => (doneP.resolve = r));
  let stoppedAt = 0;
  let stopToNotesMs: number | null = null;

  const onMessage = (d: WebSocket.RawData) => {
    const m = JSON.parse(d.toString());
    const now = performance.now();
    if (m.type === "transcript" && m.text) lags.push({ kind: m.kind, lagMs: now - (t0 + m.endMs) });
    if (m.type === "interim" && Array.isArray(m.segments) && m.segments.length) {
      const end = Math.max(...m.segments.map((s: any) => s.endMs));
      lags.push({ kind: "interim", lagMs: now - (t0 + end) });
    }
    if (m.type === "ack") acked = m.seq ?? acked;
    if (m.type === "diagnostics") lastDiag = m;
    if (m.type === "error") errors.push(`${m.code}: ${m.message}`);
    if (m.type === "notes.ready" || m.type === "notes.failed") {
      if (stoppedAt) stopToNotesMs = performance.now() - stoppedAt;
      doneP.resolve(m);
    }
  };

  const open = async (resume: boolean) => {
    const { wsUrl } = await j(`/api/meetings/${meetingId}/ticket`, { method: "POST", body: JSON.stringify(resume ? { resume: true } : {}) });
    const sock = new WebSocket(wsUrl.replace(/^wss?:\/\/[^/]+/, API.replace(/^http/, "ws")));
    sock.on("message", onMessage);
    sock.on("error", () => {});
    await new Promise<void>((res, rej) => {
      sock.once("open", () => res());
      sock.once("unexpected-response", (_q, r) => rej(new Error(`ws ${r.statusCode}`)));
      sock.once("error", rej);
    });
    const ready = new Promise<any>((res, rej) => {
      const h = (d: WebSocket.RawData) => {
        const m = JSON.parse(d.toString());
        if (m.type === "ready") sock.off("message", h), res(m);
        if (m.type === "error") sock.off("message", h), rej(new Error(m.message));
      };
      sock.on("message", h);
      setTimeout(() => rej(new Error("ready timeout")), 15000);
    });
    const start =
      PIPELINE === "v2"
        ? { type: "start", meetingId, codec: "linear16", sampleRate: 16000, protocol: 2, sources: [...new Set(frames.map((f) => f.source))], resume }
        : { type: "start", meetingId, codec: "linear16", sampleRate: 16000 };
    sock.send(JSON.stringify(start));
    const r = await ready;
    sttProvider = r.sttProvider;
    ws = sock;
    connected = true;
    sock.on("close", () => (connected = false));
    return r;
  };

  const first = await open(false);
  if (/mock/.test(first.sttProvider) && args.get("allow-mock") !== "true") throw new Error("API is in MOCK STT mode — scores would be meaningless");

  // real-time pacing: frame seq k is sent at t0 + (k+1)·100 ms (when a live recorder would have it complete)
  t0 = performance.now();
  const bySeq = new Map<number, Frame[]>();
  for (const f of frames) bySeq.set(f.seq, [...(bySeq.get(f.seq) ?? []), f]);
  const maxSeq = Math.max(...bySeq.keys());
  const drop = ref.network;
  let dropped = false;
  let lostFrames = 0;
  const RING = 150; // client keeps ≤ 15 s of frames for resume (bounded)
  const ring: Frame[] = [];
  let reconnecting: Promise<void> | null = null;
  let gaveUp = false;

  for (let seq = 0; seq <= maxSeq; seq++) {
    const due = t0 + (seq + 1) * 100;
    const wait = due - performance.now();
    if (wait > 0) await sleep(wait);
    const fs_ = bySeq.get(seq) ?? [];
    if (PIPELINE === "v2") for (const f of fs_) ring.push(f), ring.length > RING * 2 && ring.shift();

    if (drop && !dropped && seq * 100 >= drop.dropAtMs) {
      dropped = true;
      ws!.terminate(); // abrupt network loss: no close frame
      connected = false;
      if (PIPELINE === "v2") {
        reconnecting = (async () => {
          await sleep(drop.outageMs);
          try {
            const r = await open(true);
            resumes++;
            const next: Record<string, number> = r.resumeFrom ?? {};
            for (const f of ring) if (f.seq >= (next[f.source] ?? 0)) ws!.send(header(f));
          } catch (e: any) {
            errors.push(`resume failed: ${e.message}`);
            gaveUp = true;
          }
          reconnecting = null;
        })();
      } else {
        gaveUp = true; // legacy client: "Connection lost. Stop and start a new recording."
      }
    }
    if (!connected || reconnecting) {
      if (gaveUp || PIPELINE === "legacy") lostFrames += fs_.length;
      continue;
    }
    for (const f of fs_) {
      if (ws!.bufferedAmount > 64 * 1024) {
        lostFrames++;
        continue;
      }
      ws!.send(PIPELINE === "v2" ? header(f) : f.pcm);
    }
  }
  if (reconnecting) await reconnecting;

  let notes: any = null;
  if (connected) {
    stoppedAt = performance.now();
    ws!.send(JSON.stringify(PIPELINE === "v2" ? { type: "stop", lastFrameSeq: maxSeq } : { type: "stop" }));
    notes = await Promise.race([doneP.p, sleep(90_000).then(() => ({ type: "timeout" }))]);
    ws!.close();
  }

  // Authoritative transcript = what the server persisted (what notes/share/ask use). Wait for processing to end.
  let detail: any;
  for (let i = 0; i < (REFINE ? 240 : 60); i++) {
    detail = await j(`/api/meetings/${meetingId}`);
    const settled = ["ready", "notes_failed", "failed", "interrupted"].includes(detail.meeting.status);
    const refining = REFINE && ["pending", "running"].includes(detail.meeting.refinement?.status);
    if (settled && !refining) break;
    await sleep(1000);
  }
  const hyp: HypSegment[] = detail.segments;
  return { meetingId, sttProvider, hyp, lags, errors, frames, lostFrames, resumes, stopToNotesMs, notesType: notes?.type ?? null, lastDiag, detail };
}

// ───────────────────────── scoring ─────────────────────────

/** Hypothesis speech spans for DER: word-level when the server provides words, else segment-level. */
function hypSpans(hyp: HypSegment[]): SpeakerSpan[] {
  return hyp.flatMap((s) =>
    s.words?.length ? s.words.map((w) => ({ speaker: s.speaker, startMs: w.s, endMs: w.e })) : [{ speaker: s.speaker, startMs: s.startMs, endMs: s.endMs }],
  );
}

function score(ref: Reference, hyp: HypSegment[]) {
  const refSorted = [...ref.turns].sort((a, b) => a.startMs - b.startMs);
  const hypSorted = [...hyp].sort((a, b) => a.startMs - b.startMs);
  const refText = refSorted.map((t) => t.text).join(" ");
  const hypText = hypSorted.map((s) => s.text).join(" ");
  const w = wer(refText, hypText);
  const c = cer(refText, hypText);
  const refSpans = ref.turns.map((t) => ({ speaker: t.speaker, startMs: t.startMs, endMs: t.endMs }));
  const d = der(refSpans, hypSpans(hyp), 250);
  const cp = cpWer(
    ref.turns.map((t) => ({ speaker: t.speaker, text: t.text })),
    hyp.map((s) => ({ speaker: s.speaker, text: s.text })),
  );

  // Source attribution (tab+mic only): is the local (mic) participant's speech attributed to the local speaker,
  // and is remote speech NOT attributed to them (echo duplicates)? Uses the cpWER speaker mapping.
  let local: null | { localWordsRef: number; localWordsAttributed: number; attribution: number; echoDuplicateWords: number } = null;
  if (ref.sourceMode === "tab+mic") {
    const localRef = [...new Set(ref.turns.filter((t) => t.source === "mic").map((t) => t.speaker))];
    const localHyp = new Set(localRef.map((s) => cp.mapping[s]).filter(Boolean) as string[]);
    const localRefText = ref.turns.filter((t) => t.source === "mic").map((t) => t.text).join(" ");
    const localHypText = hyp.filter((s) => localHyp.has(s.speaker)).map((s) => s.text).join(" ");
    const lw = wer(localRefText, localHypText);
    // words in local-labelled segments that lie inside remote-only reference time = echo/misattribution
    const remoteOnly = (ms: number) =>
      ref.turns.some((t) => t.source === "tab" && ms >= t.startMs && ms <= t.endMs) &&
      !ref.turns.some((t) => t.source === "mic" && ms >= t.startMs - 300 && ms <= t.endMs + 300);
    let echoWords = 0;
    for (const s of hyp)
      if (localHyp.has(s.speaker)) {
        const ws = s.words?.length ? s.words : s.text.split(/\s+/).map((x, i, a) => ({ w: x, s: s.startMs + ((s.endMs - s.startMs) * i) / a.length, e: 0 }));
        echoWords += ws.filter((x) => remoteOnly(x.s)).length;
      }
    local = { localWordsRef: lw.refLen, localWordsAttributed: lw.hits, attribution: lw.refLen ? lw.hits / lw.refLen : 0, echoDuplicateWords: echoWords };
  }
  return { wer: w, cer: c, der: d, cpWer: cp, local };
}

// cost model (USD/min, Deepgram pay-as-you-go list prices read from deepgram.com/pricing on 2026-12-04; promo pricing)
const PRICE = { streamMono: 0.0048, streamMulti: 0.0058, diarizeStream: 0.002, keyterm: 0.0013, batchMono: 0.0043, batchMulti: 0.0052 };
/** streams: one entry per provider stream, true when that stream is diarized (v2 tab+mic: the mic is not). */
function costPerHour(ref: Reference, streams: boolean[], keyterms: boolean, refine: boolean) {
  const multi = ref.language === "multi" || ref.language === "hinglish";
  const base = (multi ? PRICE.streamMulti : PRICE.streamMono) + (keyterms ? PRICE.keyterm : 0);
  const batchMin = refine ? (multi ? PRICE.batchMulti : PRICE.batchMono) + (keyterms ? PRICE.keyterm : 0) : 0;
  return +(60 * streams.reduce((sum, diarized) => sum + base + (diarized ? PRICE.diarizeStream : 0) + batchMin, 0)).toFixed(3);
}

// ───────────────────────── main ─────────────────────────

const scenarios = fs
  .readdirSync(DATA)
  .filter((d) => fs.existsSync(path.join(DATA, d, "reference.json")))
  .filter((d) => !ONLY || ONLY.includes(d))
  .sort();
const health = await j("/health");
console.log(`API ${API}  health=${JSON.stringify(health)}  pipeline=${PIPELINE}  label=${LABEL}  scenarios=${scenarios.length}\n`);

const results = await Promise.all(
  scenarios.map(async (id) => {
    const dir = path.join(DATA, id);
    const ref: Reference = JSON.parse(fs.readFileSync(path.join(dir, "reference.json"), "utf8"));
    try {
      const r = await runScenario(ref, dir);
      const s = score(ref, r.hyp);
      const interim = r.lags.filter((l) => l.kind === "interim").map((l) => l.lagMs);
      const fin = r.lags.filter((l) => l.kind === "final").map((l) => l.lagMs);
      // v2 tab+mic defaults to localSpeakerMode "single": the mic stream is not diarized (it is "You").
      const srcs = PIPELINE === "v2" ? [...new Set(r.frames.map((f) => f.source))] : ["mixed"];
      const streams = srcs.map((src) => !(src === "mic" && srcs.length > 1));
      return {
        id,
        tags: ref.tags,
        synthetic: ref.synthetic,
        meetingId: r.meetingId,
        sttProvider: r.sttProvider,
        wer: +s.wer.rate.toFixed(4),
        werCounts: { sub: s.wer.sub, del: s.wer.del, ins: s.wer.ins, ref: s.wer.refLen },
        cer: +s.cer.rate.toFixed(4),
        der: +s.der.der.toFixed(4),
        derParts: { missedMs: s.der.missedMs, falseAlarmMs: s.der.falseAlarmMs, confusionMs: s.der.confusionMs, refSpeechMs: s.der.refSpeechMs },
        cpWer: +s.cpWer.rate.toFixed(4),
        speakersRef: new Set(ref.turns.map((t) => t.speaker)).size,
        speakersHyp: new Set(r.hyp.map((h) => h.speaker)).size,
        localAttribution: s.local,
        interimLagMs: { n: interim.length, median: round(median(interim)), p95: round(p95(interim)) },
        finalLagMs: { n: fin.length, median: round(median(fin)), p95: round(p95(fin)) },
        framesSent: r.frames.length,
        framesLost: r.lostFrames,
        framesLostPct: +((100 * r.lostFrames) / r.frames.length).toFixed(2),
        resumes: r.resumes,
        serverDiagnostics: r.lastDiag,
        stopToNotesMs: round(r.stopToNotesMs),
        notes: r.notesType,
        errors: r.errors,
        costPerMeetingHourUsd: costPerHour(ref, streams, PIPELINE === "v2" && ref.keyterms.length > 0, REFINE),
        hypothesis: r.hyp.map((h) => `[${(h.startMs / 1000).toFixed(1)}s] ${h.speaker}${h.source ? `(${h.source})` : ""}: ${h.text}`),
      };
    } catch (e: any) {
      return { id, error: e.message };
    }
  }),
);

function round(x: number | null) {
  return x === null ? null : Math.round(x);
}

fs.mkdirSync(OUT_DIR, { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const file = path.join(OUT_DIR, `${LABEL}-${stamp}.json`);
fs.writeFileSync(file, JSON.stringify({ label: LABEL, pipeline: PIPELINE, api: API, health, refine: REFINE, createdAt: new Date().toISOString(), results }, null, 2));

const pct = (x: number | undefined) => (x === undefined ? "—" : (100 * x).toFixed(1) + "%");
console.log("| scenario | WER | CER | DER | cpWER | spk ref/hyp | local attr. | echo dup words | interim p50/p95 ms | final p50/p95 ms | lost frames | stop→notes ms |");
console.log("|---|---|---|---|---|---|---|---|---|---|---|---|");
for (const r of results as any[]) {
  if (r.error) {
    console.log(`| ${r.id} | ERROR: ${r.error} |`);
    continue;
  }
  console.log(
    `| ${r.id} | ${pct(r.wer)} | ${pct(r.cer)} | ${pct(r.der)} | ${pct(r.cpWer)} | ${r.speakersRef}/${r.speakersHyp} | ${r.localAttribution ? pct(r.localAttribution.attribution) : "—"} | ${r.localAttribution?.echoDuplicateWords ?? "—"} | ${r.interimLagMs.median}/${r.interimLagMs.p95} | ${r.finalLagMs.median}/${r.finalLagMs.p95} | ${r.framesLostPct}% | ${r.stopToNotesMs ?? "—"} |`,
  );
}
const ok = (results as any[]).filter((r) => !r.error);
const all = (k: string) => ok.map((r) => r[k]).filter((x) => typeof x === "number");
const allInterim = ok.map((r) => r.interimLagMs.p95).filter((x: any) => x !== null);
console.log(
  `\nmean WER ${pct(avg(all("wer")))} · mean DER ${pct(avg(all("der")))} · mean cpWER ${pct(avg(all("cpWer")))} · worst interim p95 ${Math.max(...allInterim)} ms`,
);
console.log(`saved ${path.relative(process.cwd(), file)}`);
function avg(xs: number[]) {
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : undefined;
}
process.exit(0);
