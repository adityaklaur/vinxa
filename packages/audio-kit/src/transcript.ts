import type { ServerMessage } from "@vinxa/contracts";

export interface TranscriptLine {
  id: string;
  startMs: number;
  endMs: number;
  speaker: string;
  text: string;
  final: boolean;
}

/** Applies server transcript events: finals append (deduped by id), the single interim row is replaced. */
export class TranscriptState {
  finals: TranscriptLine[] = [];
  interim: TranscriptLine | null = null;
  private ids = new Set<string>();

  apply(m: ServerMessage): boolean {
    if (m.type !== "transcript") return false;
    if (m.kind === "final") {
      if (this.ids.has(m.segmentId)) return false;
      this.ids.add(m.segmentId);
      this.finals.push({ id: m.segmentId, startMs: m.startMs, endMs: m.endMs, speaker: m.speaker, text: m.text, final: true });
    } else {
      this.interim = m.text ? { id: "interim", startMs: m.startMs, endMs: m.endMs, speaker: m.speaker, text: m.text, final: false } : null;
    }
    return true;
  }

  get lines(): TranscriptLine[] {
    return this.interim ? [...this.finals, this.interim] : this.finals;
  }
}

export const formatOffset = (ms: number) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const mm = String(Math.floor((s % 3600) / 60)).padStart(2, "0");
  const ss = String(s % 60).padStart(2, "0");
  return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
};
