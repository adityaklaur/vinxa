import type { AudioSource, ServerMessage, Word } from "@vinxa/contracts";

export interface TranscriptLine {
  id: string;
  startMs: number;
  endMs: number;
  /** Server label: "Speaker 1", "You", "Unknown", or "Pending" (live row whose speaker is not yet known). */
  speaker: string;
  speakerId: number | null;
  text: string;
  final: boolean;
  source?: AudioSource;
  /** Per-word timing and recognition confidence (protocol 2) — use it to highlight low-confidence words. */
  words?: Word[];
  confidence?: number | null;
  /** The speaker attribution is a guess (short turn at a speaker change, unknown speaker, low confidence). */
  speakerUncertain?: boolean;
}

/**
 * Applies server transcript events.
 *  - finals are inserted in time order (sources finalize independently, so they can arrive out of order) and
 *    de-duplicated by segment id;
 *  - protocol 2 `interim` events replace ALL live rows of one source (a source can have several live rows when
 *    the speaker changes mid-utterance); protocol 1 has a single live row.
 */
export class TranscriptState {
  finals: TranscriptLine[] = [];
  private interims = new Map<string, TranscriptLine[]>();
  private ids = new Set<string>();

  apply(m: ServerMessage): boolean {
    if (m.type === "interim") {
      this.interims.set(
        m.source,
        m.segments.map((r) => ({ id: r.id, startMs: r.startMs, endMs: r.endMs, speaker: r.speaker, speakerId: r.speakerId, text: r.text, final: false, source: r.source, words: r.words })),
      );
      return true;
    }
    if (m.type !== "transcript") return false;
    if (m.kind === "final") {
      if (this.ids.has(m.segmentId)) return false;
      this.ids.add(m.segmentId);
      const line: TranscriptLine = {
        id: m.segmentId,
        startMs: m.startMs,
        endMs: m.endMs,
        speaker: m.speaker,
        speakerId: m.speakerId,
        text: m.text,
        final: true,
        source: m.source,
        words: m.words,
        confidence: m.confidence,
        speakerUncertain: m.speakerUncertain,
      };
      let i = this.finals.length;
      while (i > 0 && this.finals[i - 1].startMs > line.startMs) i--;
      this.finals.splice(i, 0, line);
    } else {
      this.interims.set("legacy", m.text ? [{ id: "interim", startMs: m.startMs, endMs: m.endMs, speaker: m.speaker, speakerId: m.speakerId, text: m.text, final: false }] : []);
    }
    return true;
  }

  get interim(): TranscriptLine[] {
    return [...this.interims.values()].flat().sort((a, b) => a.startMs - b.startMs);
  }

  get lines(): TranscriptLine[] {
    const live = this.interim;
    return live.length ? [...this.finals, ...live] : this.finals;
  }
}

export const formatOffset = (ms: number) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const mm = String(Math.floor((s % 3600) / 60)).padStart(2, "0");
  const ss = String(s % 60).padStart(2, "0");
  return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
};
