/**
 * Builds the SYNTHETIC evaluation set with macOS `say` (text-to-speech), at 48 kHz like a browser AudioContext.
 *
 *   npx tsx eval/generate-dataset.ts [outDir=eval/data/synthetic]
 *
 * ⚠ Synthetic TTS speech is NOT real human speech. It is clean, perfectly articulated and every voice is very
 *   distinct, so absolute WER/DER here are optimistic. Its value is that it is reproducible and exactly annotated:
 *   it isolates errors introduced by OUR pipeline (resampling, mixing, echo, frame loss, transcript assembly,
 *   speaker bookkeeping) and lets baseline vs. improved be compared on identical input. Real-speech results
 *   need the consented recordings described in eval/README.md.
 *
 * Every scenario writes  <id>/reference.json  and one WAV per audio source (mic.wav and/or tab.wav, mono 48 kHz).
 * Reference turn times are exact: each utterance is synthesised, trimmed of leading/trailing silence and placed.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readWav, rms, writeWav } from "./lib/wav.ts";

const RATE = 48000;
const OUT = path.resolve(process.argv[2] ?? path.join(import.meta.dirname, "data/synthetic"));

type Source = "mic" | "tab";
interface Turn {
  voice: string;
  text: string;
  source?: Source; // default: the scenario's single source
  gapMs?: number; // silence after the previous turn ended; negative = interrupt/overlap
  levelDb?: number; // utterance RMS in dBFS (default −22)
}
interface Scenario {
  id: string;
  description: string;
  tags: string[];
  language: "en" | "en-IN" | "hi" | "multi";
  sourceMode: "mic" | "tab" | "tab+mic";
  keyterms: string[];
  turns: Turn[];
  noise?: { snrDb: number; kind: "pink" | "babble" };
  echo?: { delayMs: number; gainDb: number }; // tab audio leaking into the mic (laptop speakers, no headphones)
  network?: { dropAtMs: number; outageMs: number };
}

const TECH_TERMS = ["Vinxa", "Deepgram", "AudioWorklet", "WebSocket", "Jira", "Supabase", "Gemini", "TypeScript", "Azure DevOps", "Priya"];

const enInTech: Turn[] = [
  { voice: "Rishi", text: "Okay team, let's review the Vinxa sprint. Did the Deepgram integration go live yesterday?" },
  { voice: "Aman", text: "Yes, it is live. But the AudioWorklet was dropping frames when the WebSocket buffer filled up." },
  { voice: "Rishi", text: "Okay. Can you add a fix and raise a Jira ticket for it?" },
  { voice: "Aman", text: "Sure, I will raise the ticket and also update the Supabase schema." },
  { voice: "Rishi", text: "Great. What about the Gemini summary prompt?" },
  { voice: "Aman", text: "Priya is rewriting it in TypeScript. She will share it on Azure DevOps by Friday." },
  { voice: "Rishi", text: "Perfect, thanks." },
];

const SCENARIOS: Scenario[] = [
  {
    id: "en-single",
    description: "Single speaker, US English, technical vocabulary, microphone",
    tags: ["single-speaker", "english", "technical", "mic-only"],
    language: "en",
    sourceMode: "mic",
    keyterms: TECH_TERMS,
    turns: [
      { voice: "Samantha", text: "Today I want to walk through the release plan for the transcription service." },
      { voice: "Samantha", gapMs: 700, text: "We moved the audio pipeline to an AudioWorklet, and we stream raw PCM audio over a WebSocket." },
      { voice: "Samantha", gapMs: 700, text: "The API is written in TypeScript and the data lives in Supabase." },
      { voice: "Samantha", gapMs: 700, text: "Next week we will connect Jira and Azure DevOps, so action items become tickets automatically." },
    ],
  },
  {
    id: "en-in-tech",
    description: "Two Indian-English speakers with similar male voices, technical stand-up, microphone (in-room)",
    tags: ["indian-english", "two-speakers", "similar-voices", "technical", "mic-only"],
    language: "en-IN",
    sourceMode: "mic",
    keyterms: TECH_TERMS,
    turns: enInTech,
  },
  {
    id: "hi-single",
    description: "Single speaker, Hindi (Devanagari reference), microphone",
    tags: ["hindi", "single-speaker", "mic-only"],
    language: "hi",
    sourceMode: "mic",
    keyterms: [],
    turns: [
      { voice: "Lekha", text: "आज की बैठक में हम नए उत्पाद की योजना पर बात करेंगे।" },
      { voice: "Lekha", gapMs: 700, text: "सबसे पहले हमें ग्राहकों की प्रतिक्रिया को समझना होगा।" },
      { voice: "Lekha", gapMs: 700, text: "उसके बाद हम अगले महीने के लक्ष्य तय करेंगे।" },
      { voice: "Lekha", gapMs: 700, text: "सभी लोग अपनी रिपोर्ट शुक्रवार तक भेज दें।" },
    ],
  },
  {
    id: "hinglish-2spk",
    description: "Hinglish code-switching (Hindi turns with English terms) + an Indian-English speaker, microphone",
    tags: ["hinglish", "code-switching", "two-speakers", "mic-only"],
    language: "multi",
    sourceMode: "mic",
    keyterms: ["Supabase", "Jira", "dashboard"],
    turns: [
      { voice: "Lekha", text: "कल की मीटिंग में हमने pricing को final कर दिया था।" },
      { voice: "Rishi", text: "Okay, so should we update the dashboard before the launch?" },
      { voice: "Lekha", text: "हाँ, dashboard का design मैं आज शाम तक update कर दूँगी।" },
      { voice: "Rishi", text: "Great. Please also check the Supabase database backup." },
      { voice: "Lekha", text: "ठीक है, backup की report मैं Jira पर डाल दूँगी।" },
      { voice: "Rishi", text: "Perfect, let's close the meeting." },
    ],
  },
  {
    id: "4spk-rapid",
    description: "Four speakers (two similar en-IN voices), rapid turns, one-word answers, a long pause",
    tags: ["multi-speaker", "rapid-turns", "short-responses", "long-pause", "tab-only"],
    language: "en",
    sourceMode: "tab",
    keyterms: [],
    turns: [
      { voice: "Daniel", text: "Let's start. Is the deployment ready for Monday?" },
      { voice: "Karen", gapMs: 250, text: "Almost. The load tests passed this morning." },
      { voice: "Rishi", gapMs: 250, text: "Yes." },
      { voice: "Daniel", gapMs: 300, text: "Okay. And the security review?" },
      { voice: "Tara", gapMs: 300, text: "I finished it yesterday. A few small issues are still open." },
      { voice: "Karen", gapMs: 250, text: "Okay." },
      { voice: "Rishi", gapMs: 4000, text: "I can fix both issues today." },
      { voice: "Daniel", gapMs: 300, text: "Great, then we go ahead with Monday." },
      { voice: "Tara", gapMs: 250, text: "Sounds good." },
    ],
  },
  {
    id: "overlap-2spk",
    description: "Two speakers interrupting each other (≈0.8 s overlaps), shared tab",
    tags: ["overlapping-speech", "interruptions", "two-speakers", "tab-only"],
    language: "en",
    sourceMode: "tab",
    keyterms: [],
    turns: [
      { voice: "Samantha", text: "I think we should move the launch to next quarter, because the onboarding flow still needs work." },
      { voice: "Daniel", gapMs: -800, text: "Sorry to interrupt, but marketing has already announced the date." },
      { voice: "Samantha", gapMs: 300, text: "Then we need a smaller launch with only the core features." },
      { voice: "Daniel", gapMs: -700, text: "Right, I agree with that." },
      { voice: "Samantha", gapMs: 300, text: "Okay, I will draft the reduced scope tonight." },
    ],
  },
  {
    id: "noisy-2spk",
    description: "Indian-English + US speakers with babble noise at 10 dB SNR, microphone",
    tags: ["background-noise", "two-speakers", "indian-english", "mic-only"],
    language: "en-IN",
    sourceMode: "mic",
    keyterms: TECH_TERMS,
    noise: { snrDb: 10, kind: "babble" },
    turns: [
      { voice: "Rishi", text: "Can you hear me clearly? There is a lot of noise in the office today." },
      { voice: "Samantha", text: "Yes, I can hear you. Let's quickly go through the Supabase migration." },
      { voice: "Rishi", text: "The migration is done. I also updated the Gemini prompt for the summaries." },
      { voice: "Samantha", text: "Great. Please raise a Jira ticket for the remaining clean up." },
      { voice: "Rishi", text: "Sure, I will do it after lunch." },
    ],
  },
  ...(["echo", "clean"] as const).map((variant): Scenario => ({
    id: `tabmic-${variant}`,
    description:
      variant === "echo"
        ? "Tab + mic: local speaker on the mic, two remote speakers in the tab, remote audio leaking into the mic (−14 dB, 150 ms) as with laptop speakers"
        : "Tab + mic with headphones: local speaker on the mic, two remote speakers in the tab, no leakage",
    tags: ["tab+mic", "source-attribution", "three-speakers", ...(variant === "echo" ? ["echo"] : [])],
    language: "en-IN",
    sourceMode: "tab+mic",
    keyterms: ["WebSocket"],
    echo: variant === "echo" ? { delayMs: 150, gainDb: -14 } : undefined,
    turns: [
      { voice: "Daniel", source: "tab", text: "Can everyone hear me? Let's go over the migration plan." },
      { voice: "Aman", source: "mic", text: "Yes, I can hear you. I finished the database migration script yesterday." },
      { voice: "Karen", source: "tab", text: "Great. Did you test it against the staging environment?" },
      { voice: "Aman", source: "mic", text: "Not yet. I will test it today and share the results." },
      { voice: "Daniel", source: "tab", text: "Okay. Please also update the WebSocket documentation." },
      { voice: "Aman", source: "mic", gapMs: 300, text: "Sure, I will do that by Thursday." },
      { voice: "Karen", source: "tab", text: "Thanks, that is all from my side." },
    ],
  })),
  {
    id: "network-drop",
    description: "Same audio as en-in-tech; the client connection is cut for 3 s at 12 s (temporary network interruption)",
    tags: ["network-interruption", "indian-english", "two-speakers", "mic-only"],
    language: "en-IN",
    sourceMode: "mic",
    keyterms: TECH_TERMS,
    network: { dropAtMs: 12000, outageMs: 3000 },
    turns: enInTech,
  },
];

// ───────────────────────── synthesis ─────────────────────────

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vinxa-tts-"));
const cache = new Map<string, Float32Array>();

function synth(voice: string, text: string): Float32Array {
  const key = `${voice}|${text}`;
  if (cache.has(key)) return cache.get(key)!;
  const f = path.join(tmp, `${cache.size}.wav`);
  execFileSync("say", ["-v", voice, "-o", f, "--file-format=WAVE", `--data-format=LEI16@${RATE}`, text]);
  const w = readWav(f);
  if (w.sampleRate !== RATE) throw new Error(`say produced ${w.sampleRate} Hz`);
  const x = trim(w.channels[0]);
  cache.set(key, x);
  return x;
}

/** Trim silence using a 10 ms energy window (−50 dBFS threshold). */
function trim(x: Float32Array): Float32Array {
  const win = RATE / 100;
  const thr = 10 ** (-50 / 20);
  let a = 0;
  let b = x.length;
  const loud = (i: number) => rms(x.subarray(i, i + win)) > thr;
  while (a + win < b && !loud(a)) a += win;
  while (b - win > a && !loud(b - win)) b -= win;
  return x.slice(a, b);
}

const db = (d: number) => 10 ** (d / 20);

function scaleTo(x: Float32Array, levelDb: number): Float32Array {
  const g = db(levelDb) / Math.max(1e-9, rms(x));
  return x.map((v) => v * g);
}

/** Deterministic PRNG so the dataset is byte-identical between runs. */
function rng(seed: number) {
  return () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 2 ** 32 - 0.5;
  };
}

function build(s: Scenario) {
  const dir = path.join(OUT, s.id);
  fs.mkdirSync(dir, { recursive: true });
  const defaultSource: Source = s.sourceMode === "tab" ? "tab" : "mic";
  const placed: { turn: Turn; source: Source; start: number; audio: Float32Array }[] = [];
  let cursor = Math.round(0.8 * RATE); // lead-in silence
  let prevEnd = cursor;
  for (const t of s.turns) {
    const audio = scaleTo(synth(t.voice, t.text), t.levelDb ?? -22);
    const gap = Math.round(((t.gapMs ?? 600) / 1000) * RATE);
    const start = placed.length ? Math.max(0, prevEnd + gap) : cursor;
    placed.push({ turn: t, source: t.source ?? defaultSource, start, audio });
    prevEnd = Math.max(prevEnd, start + audio.length);
  }
  const total = prevEnd + Math.round(1.5 * RATE);
  const tracks: Record<Source, Float32Array> = { mic: new Float32Array(total), tab: new Float32Array(total) };
  for (const p of placed) tracks[p.source].set(p.audio.map((v, i) => v + tracks[p.source][p.start + i]), p.start);

  if (s.echo) {
    // remote audio played on laptop speakers → mic: delayed, attenuated, low-passed (room/speaker colouration)
    const d = Math.round((s.echo.delayMs / 1000) * RATE);
    const g = db(s.echo.gainDb);
    let lp = 0;
    for (let i = 0; i < total; i++) {
      lp += 0.35 * ((i >= d ? tracks.tab[i - d] : 0) - lp);
      tracks.mic[i] += g * lp;
    }
  }
  if (s.noise) {
    const target = defaultSource;
    const speechRms = db(-22);
    const n = new Float32Array(total);
    if (s.noise.kind === "babble") {
      // babble: other voices' speech, reversed (unintelligible), summed at random offsets
      const babble = ["Karen", "Daniel", "Tara", "Moira"].map((v, k) =>
        scaleTo(synth(v, "We should probably look at the numbers again before the next review call with the client team").reverse(), -22),
      );
      const r = rng(7);
      for (let k = 0; k < 6; k++) {
        const b = babble[k % babble.length];
        for (let pos = Math.floor((r() + 0.5) * RATE); pos < total; pos += b.length) for (let i = 0; i < b.length && pos + i < total; i++) n[pos + i] += b[i];
      }
    } else {
      const r = rng(11);
      let b0 = 0, b1 = 0, b2 = 0;
      for (let i = 0; i < total; i++) {
        const w = r();
        b0 = 0.99765 * b0 + w * 0.099046;
        b1 = 0.963 * b1 + w * 0.2965164;
        b2 = 0.57 * b2 + w * 1.0526913;
        n[i] = b0 + b1 + b2 + w * 0.1848;
      }
    }
    const g = speechRms / db(s.noise.snrDb) / Math.max(1e-9, rms(n));
    for (let i = 0; i < total; i++) tracks[target][i] += g * n[i];
  }

  const sources: Partial<Record<Source, string>> = {};
  for (const src of ["mic", "tab"] as Source[]) {
    const used = s.sourceMode === "tab+mic" || src === defaultSource;
    if (!used) continue;
    let peak = 0;
    for (const v of tracks[src]) peak = Math.max(peak, Math.abs(v));
    if (peak > 0.99) throw new Error(`${s.id}/${src}: would clip (peak ${peak.toFixed(2)})`);
    writeWav(path.join(dir, `${src}.wav`), RATE, [tracks[src]]);
    sources[src] = `${src}.wav`;
  }

  const ms = (samples: number) => Math.round((samples / RATE) * 1000);
  const reference = {
    id: s.id,
    synthetic: true,
    generator: "macOS say (TTS) — not real human speech",
    description: s.description,
    tags: s.tags,
    language: s.language,
    sourceMode: s.sourceMode,
    keyterms: s.keyterms,
    sampleRate: RATE,
    durationMs: ms(total),
    sources,
    echo: s.echo ?? null,
    noise: s.noise ?? null,
    network: s.network ?? null,
    turns: placed.map((p) => ({
      speaker: p.turn.voice,
      source: p.source,
      startMs: ms(p.start),
      endMs: ms(p.start + p.audio.length),
      text: p.turn.text,
    })),
  };
  fs.writeFileSync(path.join(dir, "reference.json"), JSON.stringify(reference, null, 2) + "\n");
  console.log(`${s.id.padEnd(16)} ${(reference.durationMs / 1000).toFixed(1).padStart(5)} s  ${placed.length} turns  sources=${Object.keys(sources).join("+")}`);
}

fs.mkdirSync(OUT, { recursive: true });
for (const s of SCENARIOS) build(s);
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\nwrote ${SCENARIOS.length} scenarios to ${OUT}`);
