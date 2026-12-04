/**
 * Turns one audio source's provider word stream (interim + final) into stable, speaker-labelled segments.
 * One TranscriptEngine per audio source (mic / tab); the gateway merges sources on the shared meeting clock.
 *
 * Rules (see TRANSCRIPTION_IMPROVEMENTS.md §5):
 *  - Speakers are decided PER WORD. A result is split wherever the speaker changes — interim rows included.
 *    (The old engine labelled a whole interim row with the majority speaker.)
 *  - Only finals become segments. Interim rows are a replaceable preview: each `ingest` returns the complete
 *    set of interim rows for this source (several when the speaker changes mid-result; empty = clear).
 *  - Duplicates are removed by identity (same word text at the same start time), not by an end-time watermark:
 *    provider word timings can overlap by a few ms across finals, and the old watermark silently dropped
 *    those words.
 *  - Provider speaker ids are namespaced by source and STT epoch (`tab:e0:1`) and mapped to meeting-wide labels
 *    by a SpeakerRegistry, so "speaker 0" of the mic stream can never collide with "speaker 0" of the tab.
 *  - A missing provider speaker is "Unknown"; nothing is invented.
 */
import type { AudioSource, InterimSegment, Segment, Word } from "@vinxa/contracts";

export interface SttWord {
  word: string;
  punctuated_word?: string;
  start: number; // seconds, provider stream time
  end: number; // seconds
  speaker?: number;
  speaker_confidence?: number;
  confidence?: number;
  language?: string;
}

export interface SttResult {
  isFinal: boolean;
  speechFinal: boolean;
  fromFinalize?: boolean;
  /** Window covered by this result, seconds of provider stream time (Deepgram `start`/`duration`). */
  start?: number;
  duration?: number;
  words: SttWord[];
  transcript: string;
}

/** Kept for older callers/tests: provider speaker id → display label. */
export const speakerLabel = (id: number | undefined | null, interim = false) =>
  id === undefined || id === null ? (interim ? "Pending" : "Unknown") : `Speaker ${id + 1}`;

// ───────────────────────── speaker registry ─────────────────────────

export interface SpeakerRef {
  label: string;
  speakerId: number | null;
  key: string | null;
}

/**
 * Meeting-wide speaker namespace. Keys are "<source>:e<epoch>:<providerId>" or "<source>:local".
 * Labels are assigned in order of first appearance: "Speaker 1", "Speaker 2", … ("You" for the local mic speaker).
 * The registry never merges two keys: telling whether tab speaker 0 after an STT reconnect is the same person as
 * before would be a guess, so a new epoch gets new labels (post-meeting refinement can reconcile them).
 */
export class SpeakerRegistry {
  private byKey = new Map<string, SpeakerRef>();
  private next = 1;
  private index = 0;

  constructor(initial: { key: string; label: string; speakerId: number | null }[] = []) {
    for (const r of initial) this.restore(r.key, r.label, r.speakerId);
  }

  private restore(key: string, label: string, speakerId: number | null) {
    this.byKey.set(key, { key, label, speakerId });
    const m = /^Speaker (\d+)$/.exec(label);
    if (m) this.next = Math.max(this.next, Number(m[1]) + 1);
    if (speakerId !== null) this.index = Math.max(this.index, speakerId + 1);
  }

  get(key: string | null, local = false): SpeakerRef {
    if (key === null) return { label: "Unknown", speakerId: null, key: null };
    let r = this.byKey.get(key);
    if (!r) {
      r = { key, label: local ? "You" : `Speaker ${this.next++}`, speakerId: this.index++ };
      this.byKey.set(key, r);
    }
    return r;
  }

  entries() {
    return [...this.byKey.values()];
  }
}

// ───────────────────────── engine ─────────────────────────

interface EngineWord {
  text: string;
  startMs: number;
  endMs: number;
  key: string | null; // namespaced speaker key
  conf: number | null;
  sc: number | null;
}

export interface EngineOptions {
  source: AudioSource;
  registry: SpeakerRegistry;
  /** Every mic word belongs to the single local participant ("You"); provider diarization is ignored. */
  singleLocalSpeaker?: boolean;
  /** Start the segment counter here (resume after a server-side rebuild). */
  startSeq?: number;
  lowSpeakerConfidence?: number;
}

const PAUSE_SPLIT_MS = 1500;
const MAX_WORDS_PER_SEGMENT = 45;
/** A turn this short at a speaker change is where streaming diarization errs most (measured: "Yes.", "Okay."). */
const SHORT_TURN_WORDS = 2;
const SHORT_TURN_MS = 1200;
const DEDUPE_MEMORY = 400;

export class TranscriptEngine {
  readonly source: AudioSource;
  readonly segments: Segment[] = [];
  private seq: number;
  private revision = 0;
  private epoch = 0;
  private epochOffsetMs = 0;
  private finalizedUntilMs = 0;
  private heardUntilMs = 0;
  private recent: string[] = []; // identities of finalized words, for dedupe
  private recentSet = new Set<string>();
  private lastFinalKey: string | null | undefined = undefined;

  constructor(private o: EngineOptions) {
    this.source = o.source;
    this.seq = o.startSeq ?? 0;
  }

  /** A new provider connection: its timestamps restart at 0 and its speaker ids are a fresh namespace. */
  newEpoch(offsetMs: number) {
    this.epoch++;
    this.epochOffsetMs = offsetMs;
  }

  get currentEpoch() {
    return this.epoch;
  }

  /** Meeting time (ms) up to which this source's audio has been finalized by the provider. */
  get finalizedThroughMs() {
    return this.finalizedUntilMs;
  }

  /** Meeting time (ms) up to which the provider has reported on this source's audio (interim OR final). */
  get heardThroughMs() {
    return Math.max(this.heardUntilMs, this.finalizedUntilMs);
  }

  private keyFor(w: SttWord): string | null {
    if (this.o.singleLocalSpeaker) return `${this.source}:local`;
    return w.speaker === undefined || w.speaker === null ? null : `${this.source}:e${this.epoch}:${w.speaker}`;
  }

  private toWords(r: SttResult): EngineWord[] {
    return r.words
      .map((w) => ({
        text: (w.punctuated_word || w.word || "").trim(),
        startMs: Math.round(w.start * 1000) + this.epochOffsetMs,
        endMs: Math.round(w.end * 1000) + this.epochOffsetMs,
        key: this.keyFor(w),
        conf: typeof w.confidence === "number" ? w.confidence : null,
        sc: typeof w.speaker_confidence === "number" ? w.speaker_confidence : null,
      }))
      .filter((w) => w.text);
  }

  private identity = (w: EngineWord) => `${w.startMs}|${w.text.toLowerCase()}`;

  private ref(key: string | null) {
    return this.o.registry.get(key, this.o.singleLocalSpeaker === true);
  }

  /** Split a word run wherever the speaker changes (and at long pauses / max length for finals). */
  private split(words: EngineWord[], final: boolean): EngineWord[][] {
    const runs: EngineWord[][] = [];
    let cur: EngineWord[] = [];
    for (const w of words) {
      const prev = cur[cur.length - 1];
      if (
        prev &&
        (w.key !== prev.key || (final && (w.startMs - prev.endMs > PAUSE_SPLIT_MS || cur.length >= MAX_WORDS_PER_SEGMENT)))
      ) {
        runs.push(cur);
        cur = [];
      }
      cur.push(w);
    }
    if (cur.length) runs.push(cur);
    return runs;
  }

  /** Feed one provider result. Returns new final segments and the complete interim row set for this source. */
  ingest(r: SttResult): { finals: Segment[]; interim: InterimSegment[]; revision: number } {
    this.revision++;
    if (r.start !== undefined && r.duration !== undefined)
      this.heardUntilMs = Math.max(this.heardUntilMs, Math.round((r.start + r.duration) * 1000) + this.epochOffsetMs);
    const words = this.toWords(r).filter((w) => !this.recentSet.has(this.identity(w)));

    if (!r.isFinal) {
      const interim = this.split(words, false).map((run, i): InterimSegment => {
        const sp = this.o.singleLocalSpeaker || run[0].key !== null ? this.ref(run[0].key) : { label: "Pending", speakerId: null };
        return {
          id: `interim:${this.source}:${i}`,
          source: this.source,
          startMs: run[0].startMs,
          endMs: run[run.length - 1].endMs,
          speaker: sp.label,
          speakerId: sp.speakerId,
          text: run.map((w) => w.text).join(" "),
          words: run.map(toWord),
        };
      });
      return { finals: [], interim, revision: this.revision };
    }

    if (r.start !== undefined && r.duration !== undefined)
      this.finalizedUntilMs = Math.max(this.finalizedUntilMs, Math.round((r.start + r.duration) * 1000) + this.epochOffsetMs);
    for (const w of words) {
      const id = this.identity(w);
      this.recent.push(id);
      this.recentSet.add(id);
      this.finalizedUntilMs = Math.max(this.finalizedUntilMs, w.endMs);
    }
    while (this.recent.length > DEDUPE_MEMORY) this.recentSet.delete(this.recent.shift()!);

    const finals = this.split(words, true).map((run) => this.makeSegment(run));
    this.segments.push(...finals);
    // A final replaces this source's preview; the next interim result opens new rows.
    return { finals, interim: [], revision: this.revision };
  }

  private makeSegment(run: EngineWord[]): Segment {
    const sp = this.ref(run[0].key);
    const confs = run.map((w) => w.conf).filter((c): c is number => c !== null);
    const scs = run.map((w) => w.sc).filter((c): c is number => c !== null);
    const startMs = run[0].startMs;
    const endMs = run[run.length - 1].endMs;
    const speakerConfidence = scs.length ? round3(mean(scs)) : null;
    const changed = this.lastFinalKey !== undefined && this.lastFinalKey !== run[0].key;
    const shortTurn = run.length <= SHORT_TURN_WORDS && endMs - startMs < SHORT_TURN_MS && changed && !this.o.singleLocalSpeaker;
    const lowSc = speakerConfidence !== null && speakerConfidence < (this.o.lowSpeakerConfidence ?? 0.6);
    this.lastFinalKey = run[0].key;
    return {
      id: `seg_${this.source}_${String(++this.seq).padStart(4, "0")}`,
      startMs,
      endMs,
      speaker: sp.label,
      speakerId: sp.speakerId,
      text: run.map((w) => w.text).join(" "),
      source: this.source,
      speakerKey: sp.key ?? undefined,
      words: run.map(toWord),
      confidence: confs.length ? round3(mean(confs)) : null,
      speakerConfidence,
      speakerUncertain: sp.key === null || shortTurn || lowSc,
      origin: "live",
    };
  }
}

const toWord = (w: EngineWord): Word => ({ w: w.text, s: w.startMs, e: w.endMs, c: w.conf === null ? null : round3(w.conf), ...(w.sc !== null ? { sc: round3(w.sc) } : {}) });
const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
const round3 = (x: number) => Math.round(x * 1000) / 1000;
