/** Shared types for the Vinxa Web frontend.
 *
 * These mirror the backend contracts in the blueprint (sections 06–09):
 * transcript segments with stable ids, evidence-linked notes, and the
 * meeting state machine. The frontend never invents values the backend
 * does not provide — speakers are "Speaker N" or "Unknown", never names.
 */

export type SourceMode = "mic" | "tab" | "tab+mic";

export type MeetingStatus =
  | "created"
  | "connecting"
  | "recording"
  | "stopping"
  | "processing"
  | "ready"
  | "notes_failed"
  | "failed"
  | "interrupted";

/** One finalized transcript line. `id` is stable (e.g. "seg_07") and is
 * what notes evidence cites. `speaker` is the provider diarization id
 * (0-based) or null when unknown. */
export interface TranscriptSegment {
  id: string;
  startMs: number;
  endMs: number;
  speaker: number | null;
  text: string;
}

/** The replaceable live-draft line shown while the speaker is still talking. */
export interface InterimLine {
  segmentId: string;
  startMs: number;
  speaker: number | null;
  text: string;
}

export interface Highlight {
  id: string;
  offsetMs: number;
  label: string;
}

export interface NotesItem {
  text: string;
  evidence: string[];
}

export interface ActionItem {
  task: string;
  owner: string | null;
  dueDate: string | null;
  evidence: string[];
}

export interface MeetingNotes {
  summary: NotesItem[];
  decisions: NotesItem[];
  actionItems: ActionItem[];
  openQuestions: string[];
}

export interface Meeting {
  id: string;
  title: string;
  sourceMode: SourceMode;
  status: MeetingStatus;
  startedAt: string;
  endedAt: string | null;
  transcriptVersion: number;
  incomplete: boolean;
  durationMs: number;
}

export interface MeetingDetail extends Meeting {
  segments: TranscriptSegment[];
  notes: MeetingNotes | null;
  notesStatus: "none" | "processing" | "ready" | "failed";
  /** Highlights saved during recording (live mode). */
  highlights?: Highlight[];
}

export interface ShareLink {
  id: string;
  token: string;
  url: string;
  expiresAt: string | null;
}

export interface PublicNotes {
  title: string;
  meetingDate: string;
  durationMs?: number | null;
  notes: MeetingNotes;
  /** Only the transcript excerpts the notes cite (never the full transcript). */
  evidence?: TranscriptSegment[];
}

/** Events the gateway sends to the browser (blueprint section 05). */
export type ServerEvent =
  | { type: "ready" }
  | {
      type: "transcript";
      kind: "interim" | "final";
      segmentId: string;
      startMs: number;
      endMs: number;
      speaker: number | null;
      text: string;
      revision?: number;
    }
  | { type: "status"; status: string; message?: string }
  | { type: "error"; message: string; code?: string }
  | { type: "stopped"; transcriptComplete: boolean }
  | { type: "notes.ready"; meetingId: string }
  | { type: "notes.failed"; meetingId: string; message?: string };

/** Messages the browser sends to the gateway (blueprint section 05). */
export type ClientMessage =
  | { type: "start"; meetingId: string; codec: "linear16"; sampleRate: 16000 }
  | { type: "stop"; lastFrameSeq: number }
  | { type: "highlight"; offsetMs: number; label?: string };

export type SocketStatus =
  | "idle"
  | "connecting"
  | "live"
  | "degraded"
  | "failed"
  | "closed";

/** Display label for a diarization speaker id. Never invent a name. */
export function speakerLabel(speaker: number | null): string {
  if (speaker === null || speaker === undefined) return "Unknown";
  return `Speaker ${speaker + 1}`;
}
