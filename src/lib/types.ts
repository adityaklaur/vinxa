/** Shared types for the Vinxa Web frontend.
 *
 * These mirror the backend contracts in the blueprint (sections 06–09):
 * transcript segments with stable ids, evidence-linked notes, and the
 * meeting state machine. The frontend never invents values the backend
 * does not provide — speakers are "Speaker N" or "Unknown", never names.
 */

export type SourceMode = "mic" | "tab" | "tab+mic";

/** One captured audio source. Each is transcribed on its own stream. */
export type AudioSource = "mic" | "tab";

/** Recognition language. "hinglish" = Hindi–English code-switching. */
export type TranscriptionLanguage = "en" | "en-IN" | "hi" | "hinglish";

export const LANGUAGE_OPTIONS: { value: TranscriptionLanguage; label: string }[] = [
  { value: "en-IN", label: "English (India)" },
  { value: "en", label: "English" },
  { value: "hi", label: "Hindi" },
  { value: "hinglish", label: "Hinglish (Hindi + English)" },
];

/** tab+mic: is the microphone just you ("single") or a room of people ("diarize")? */
export type LocalSpeakerMode = "single" | "diarize";

/** A word with timing (ms on the meeting clock) and recognition confidence 0–1 (null = not provided). */
export interface Word {
  w: string;
  s: number;
  e: number;
  c: number | null;
  /** Speaker-attribution confidence; refined (post-meeting) transcripts only. */
  sc?: number | null;
}

export type RefinementStatus = "disabled" | "pending" | "running" | "done" | "failed";
export interface RefinementState {
  status: RefinementStatus;
  error?: string | null;
  audioExpiresAt?: string | null;
  finishedAt?: string | null;
}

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

/** One finalized transcript line. `id` is stable (e.g. "seg_mic_0007") and is
 * what notes evidence cites. `speaker` is a stable 0-based colour key or null
 * when unknown; `label` is the server's display label ("Speaker 2", "You",
 * "Unknown") — always prefer it over deriving a label from the number. */
export interface TranscriptSegment {
  id: string;
  startMs: number;
  endMs: number;
  speaker: number | null;
  text: string;
  label?: string;
  source?: AudioSource;
  words?: Word[];
  confidence?: number | null;
  /** The speaker attribution is a guess (short turn at a speaker change, unknown or low-confidence speaker). */
  speakerUncertain?: boolean;
  /** Corrected by a person; refinement never overwrites it. */
  edited?: boolean;
  origin?: "live" | "refined";
}

/** A replaceable live-draft line shown while someone is still talking. A
 * source can have several (one per speaker turn). */
export interface InterimLine {
  segmentId: string;
  startMs: number;
  speaker: number | null;
  text: string;
  label?: string;
  source?: AudioSource;
  words?: Word[];
}

/** Per-source server health, pushed every ~2 s while recording (counts only). */
export interface SourceDiagnostics {
  framesReceived: number;
  framesMissing: number;
  framesDuplicate: number;
  framesLate: number;
  sttState: string;
  sttReconnects: number;
  sttLagMs: { median: number | null; p95: number | null };
  echoSuppressedWords?: number;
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
  language?: string;
  vocabulary?: string[];
  refinement?: RefinementState;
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
  | { type: "ready"; protocol?: number; resumeFrom?: Partial<Record<AudioSource, number>> }
  | {
      type: "transcript";
      kind: "interim" | "final";
      segmentId: string;
      startMs: number;
      endMs: number;
      speaker: number | null;
      text: string;
      revision?: number;
      label?: string;
      source?: AudioSource;
      words?: Word[];
      confidence?: number | null;
      speakerUncertain?: boolean;
    }
  /** Protocol 2: complete replacement of one source's live rows. */
  | { type: "interim"; source: AudioSource; segments: InterimLine[] }
  | { type: "ack"; seq: Partial<Record<AudioSource, number>> }
  | { type: "stream.status"; source: AudioSource; state: string; detail?: string }
  | { type: "diagnostics"; sources: Partial<Record<AudioSource, SourceDiagnostics>> }
  | { type: "status"; status: string; message?: string }
  | { type: "error"; message: string; code?: string }
  | { type: "stopped"; transcriptComplete: boolean }
  | { type: "notes.ready"; meetingId: string }
  | { type: "notes.failed"; meetingId: string; message?: string };

/** Messages the browser sends to the gateway (blueprint section 05). */
export type ClientMessage =
  | {
      type: "start";
      meetingId: string;
      codec: "linear16";
      sampleRate: 16000;
      protocol?: 2;
      sources?: AudioSource[];
      resume?: boolean;
    }
  | { type: "stop"; lastFrameSeq: number }
  | { type: "highlight"; offsetMs: number; label?: string };

export type SocketStatus =
  | "idle"
  | "connecting"
  | "live"
  | "degraded"
  | "reconnecting"
  | "failed"
  | "closed";

/** Display label. Prefers the server's label ("You", "Speaker 2"); never invents a name. */
export function speakerLabel(speaker: number | null, label?: string): string {
  if (label) return label;
  if (speaker === null || speaker === undefined) return "Unknown";
  return `Speaker ${speaker + 1}`;
}
