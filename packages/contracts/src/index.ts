/**
 * @vinxa/contracts — the single source of truth shared by the API and the web app.
 * Frontend: import types (and Zod schemas if you want runtime validation) from here.
 */
import { z } from "zod";

// ───────────────────────── Meetings ─────────────────────────

export const SourceMode = z.enum(["mic", "tab", "tab+mic"]);
export type SourceMode = z.infer<typeof SourceMode>;

export const MeetingStatus = z.enum([
  "created",
  "connecting",
  "recording",
  "stopping",
  "processing",
  "ready",
  "notes_failed",
  "failed",
  "interrupted",
]);
export type MeetingStatus = z.infer<typeof MeetingStatus>;

export const CreateMeetingRequest = z.object({
  title: z.string().trim().min(1).max(200).default("Untitled meeting"),
  sourceMode: SourceMode,
  consentConfirmed: z.literal(true),
  language: z.string().max(10).optional(), // e.g. "en", "hi", "multi" (stretch)
});
export type CreateMeetingRequest = z.infer<typeof CreateMeetingRequest>;

export interface Meeting {
  id: string;
  ownerId: string;
  title: string;
  sourceMode: SourceMode;
  language: string;
  status: MeetingStatus;
  startedAt: string | null;
  endedAt: string | null;
  transcriptVersion: number;
  incomplete: boolean;
  createdAt: string;
}

// ───────────────────────── Transcript ─────────────────────────

export interface Segment {
  id: string; // stable, e.g. "seg_0007"
  startMs: number;
  endMs: number;
  speaker: string; // "Speaker 1" | "Unknown"
  speakerId: number | null;
  text: string;
}

export interface Highlight {
  id: string;
  offsetMs: number;
  label: string | null;
  createdAt: string;
}

// ───────────────────────── Notes ─────────────────────────

export const EvidenceItem = z.object({
  text: z.string(),
  evidence: z.array(z.string()),
});
export const ActionItem = z.object({
  task: z.string(),
  owner: z.string().nullable(),
  dueDate: z.string().nullable(),
  evidence: z.array(z.string()),
});
export const NotesContent = z.object({
  summary: z.array(EvidenceItem),
  decisions: z.array(EvidenceItem),
  actionItems: z.array(ActionItem),
  openQuestions: z.array(EvidenceItem),
});
export type NotesContent = z.infer<typeof NotesContent>;
export type ActionItem = z.infer<typeof ActionItem>;

/** Evidence ID resolved to a clickable timestamp. */
export interface EvidenceRef {
  segmentId: string;
  startMs: number;
  speaker: string;
  excerpt: string;
}

export interface Notes extends NotesContent {
  meetingId: string;
  transcriptVersion: number;
  status: "pending" | "ready" | "failed" | "empty";
  error?: string;
  /** e.g. "anthropic:claude-opus-5-5", "openai:gpt-4.1-mini", or "heuristic" when no LLM key is set. */
  generator?: string;
  evidenceIndex: Record<string, EvidenceRef>;
  updatedAt: string;
}

// ───────────────────────── REST responses ─────────────────────────

export interface MeetingDetail {
  meeting: Meeting;
  segments: Segment[];
  notes: Notes | null;
  highlights: Highlight[];
  speakerNames: Record<string, string>; // "Speaker 1" -> "Asha"
}

export interface TicketResponse {
  ticket: string;
  wsUrl: string;
  expiresInSec: number;
}

export interface ShareResponse {
  linkId: string;
  token: string;
  url: string; // path, e.g. /s/<token>
  expiresAt: string | null;
}

/** What the public /api/public/notes/:token returns. No transcript, no owner info. */
export interface PublicNotes {
  title: string;
  startedAt: string | null;
  endedAt: string | null;
  durationMs: number | null;
  summary: NotesContent["summary"];
  decisions: NotesContent["decisions"];
  actionItems: NotesContent["actionItems"];
  openQuestions: NotesContent["openQuestions"];
  evidenceIndex: Record<string, EvidenceRef>;
}

// ───────────────────────── WebSocket protocol ─────────────────────────
// Client → server JSON (binary frames = 16 kHz mono s16le PCM, 100 ms each)

export const ClientStart = z.object({
  type: z.literal("start"),
  meetingId: z.string(),
  codec: z.literal("linear16"),
  sampleRate: z.literal(16000),
});
export const ClientStop = z.object({
  type: z.literal("stop"),
  lastFrameSeq: z.number().int().nonnegative().optional(),
});
export const ClientHighlight = z.object({
  type: z.literal("highlight"),
  offsetMs: z.number().int().nonnegative(),
  label: z.string().max(120).optional(),
});
export const ClientPing = z.object({ type: z.literal("ping"), t: z.number() });
export const ClientMessage = z.discriminatedUnion("type", [
  ClientStart,
  ClientStop,
  ClientHighlight,
  ClientPing,
]);
export type ClientMessage = z.infer<typeof ClientMessage>;

// Server → client JSON
export type ServerMessage =
  | { type: "ready"; meetingId: string; sttProvider: string }
  | {
      type: "transcript";
      kind: "interim" | "final";
      segmentId: string; // interim rows use "interim"
      startMs: number;
      endMs: number;
      speaker: string; // "Speaker 1" | "Unknown" | "Pending"
      speakerId: number | null; // 0-based diarization id, null when unknown
      text: string;
      revision: number;
    }
  | { type: "status"; status: MeetingStatus; detail?: string }
  | { type: "highlight.saved"; highlight: Highlight }
  | { type: "stopped"; transcriptComplete: boolean; segmentCount: number }
  | { type: "notes.ready"; meetingId: string }
  | { type: "notes.failed"; meetingId: string; error: string }
  | { type: "pong"; t: number }
  | { type: "error"; code: string; message: string };

export const AUDIO = {
  sampleRate: 16000,
  frameMs: 100,
  samplesPerFrame: 1600,
  bytesPerFrame: 3200,
  maxBufferedBytes: 64 * 1024, // ~2 s of PCM
} as const;
