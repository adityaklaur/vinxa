/**
 * Turns provider word streams (interim + final) into stable, speaker-labelled lines.
 * Blueprint §06: only finalized words become segments; interim text is a replaceable preview.
 */
import type { Segment } from "@vinxa/contracts";

export interface SttWord {
  word: string;
  punctuated_word?: string;
  start: number; // seconds
  end: number; // seconds
  speaker?: number;
  confidence?: number;
}

export interface SttResult {
  isFinal: boolean;
  speechFinal: boolean;
  words: SttWord[];
  transcript: string;
}

export interface InterimPreview {
  startMs: number;
  endMs: number;
  speaker: string;
  speakerId: number | null;
  text: string;
}

const PAUSE_SPLIT_MS = 1500;
const MAX_WORDS_PER_LINE = 45;

export const speakerLabel = (id: number | undefined | null, interim = false) =>
  id === undefined || id === null ? (interim ? "Pending" : "Unknown") : `Speaker ${id + 1}`;

export class TranscriptEngine {
  private seq = 0;
  /** End time (ms) of the last finalized word — anything starting before it is a duplicate. */
  private watermarkMs = -1;
  private revision = 0;
  readonly segments: Segment[] = [];

  /** epochOffsetMs shifts provider timestamps (used if a stream is ever restarted mid-meeting). */
  constructor(private epochOffsetMs = 0, startSeq = 0) {
    this.seq = startSeq;
  }

  /** Feed one provider result. Returns new finalized segments and the current interim preview (or null to clear). */
  ingest(r: SttResult): { finals: Segment[]; interim: InterimPreview | null; revision: number } {
    this.revision++;
    const words = r.words
      .map((w) => ({
        text: (w.punctuated_word || w.word || "").trim(),
        startMs: Math.round(w.start * 1000) + this.epochOffsetMs,
        endMs: Math.round(w.end * 1000) + this.epochOffsetMs,
        speaker: w.speaker,
      }))
      .filter((w) => w.text);

    if (!r.isFinal) {
      const fresh = words.filter((w) => w.startMs >= this.watermarkMs - 10);
      if (!fresh.length) return { finals: [], interim: null, revision: this.revision };
      const sp = majority(fresh.map((w) => w.speaker));
      return {
        finals: [],
        interim: {
          startMs: fresh[0].startMs,
          endMs: fresh[fresh.length - 1].endMs,
          speaker: speakerLabel(sp, true),
          speakerId: sp ?? null,
          text: fresh.map((w) => w.text).join(" "),
        },
        revision: this.revision,
      };
    }

    const fresh = words.filter((w) => w.startMs >= this.watermarkMs - 10);
    const finals: Segment[] = [];
    let cur: typeof fresh = [];
    const flush = () => {
      if (!cur.length) return;
      const sp = cur[0].speaker;
      finals.push({
        id: `seg_${String(++this.seq).padStart(4, "0")}`,
        startMs: cur[0].startMs,
        endMs: cur[cur.length - 1].endMs,
        speaker: speakerLabel(sp),
        speakerId: sp ?? null,
        text: cur.map((w) => w.text).join(" "),
      });
      cur = [];
    };
    for (const w of fresh) {
      const prev = cur[cur.length - 1];
      if (
        prev &&
        (w.speaker !== prev.speaker || w.startMs - prev.endMs > PAUSE_SPLIT_MS || cur.length >= MAX_WORDS_PER_LINE)
      )
        flush();
      cur.push(w);
    }
    flush();
    if (fresh.length) this.watermarkMs = fresh[fresh.length - 1].endMs;
    this.segments.push(...finals);
    // A final result replaces the preview; the next interim result will open a new one.
    return { finals, interim: null, revision: this.revision };
  }
}

function majority(ids: (number | undefined)[]): number | undefined {
  const counts = new Map<number, number>();
  for (const id of ids) if (id !== undefined) counts.set(id, (counts.get(id) ?? 0) + 1);
  let best: number | undefined;
  let n = 0;
  for (const [id, c] of counts) if (c > n) (best = id), (n = c);
  return best;
}
