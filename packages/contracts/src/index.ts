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

/**
 * Transcription language modes (all supported by Deepgram Nova-3, verified against the live API):
 *   en       English (any accent)
 *   en-IN    Indian English
 *   hi       Hindi
 *   hinglish Hindi–English code-switching (Deepgram `language=multi`). "multi" is accepted as an alias.
 */
export const TranscriptionLanguage = z.enum(["en", "en-IN", "hi", "hinglish", "multi"]);
export type TranscriptionLanguage = z.infer<typeof TranscriptionLanguage>;

export const LANGUAGE_OPTIONS: { value: Exclude<TranscriptionLanguage, "multi">; label: string }[] = [
  { value: "en-IN", label: "English (India)" },
  { value: "en", label: "English" },
  { value: "hi", label: "Hindi" },
  { value: "hinglish", label: "Hinglish (Hindi + English)" },
];

/** One vocabulary entry: a name, product, project or technical term to bias recognition toward. */
export const VocabularyTerm = z
  .string()
  .trim()
  .min(1)
  .max(60)
  .regex(/^[^,;\n\r]+$/, "one term per entry (no commas, semicolons or line breaks)");
export const Vocabulary = z.array(VocabularyTerm).max(100);

/**
 * tab+mic only. "single": the microphone carries exactly one person (the user) → mic speech is labelled "You"
 * with certainty from the audio SOURCE, no diarization needed. "diarize": several people share the microphone
 * (e.g. a meeting room joined to a call) → the mic stream is diarized like any other.
 */
export const LocalSpeakerMode = z.enum(["single", "diarize"]);
export type LocalSpeakerMode = z.infer<typeof LocalSpeakerMode>;

export const RefinementRequest = z.object({
  /** Run high-accuracy batch transcription after the meeting (needs the audio to be kept temporarily). */
  enabled: z.boolean(),
  /** The owner explicitly agreed that audio is retained (encrypted, auto-deleted) until refinement finishes. */
  retainAudioConsent: z.boolean().default(false),
});

export const CreateMeetingRequest = z.object({
  title: z.string().trim().min(1).max(200).default("Untitled meeting"),
  sourceMode: SourceMode,
  consentConfirmed: z.literal(true),
  language: TranscriptionLanguage.optional(),
  /** Meeting-specific vocabulary (participant names, products, jargon). Merged with server defaults. */
  vocabulary: Vocabulary.optional(),
  localSpeakerMode: LocalSpeakerMode.optional(),
  refinement: RefinementRequest.optional(),
});
export type CreateMeetingRequest = z.infer<typeof CreateMeetingRequest>;

export type RefinementStatus = "disabled" | "pending" | "running" | "done" | "failed";
export interface RefinementState {
  status: RefinementStatus;
  /** Set when the owner opted in; the audio is deleted when refinement ends or at this time, whichever is first. */
  audioExpiresAt?: string | null;
  startedAt?: string | null;
  finishedAt?: string | null;
  error?: string | null;
  /** Summary of what changed between the live and the refined transcript (counts only, no content). */
  stats?: { liveWords: number; refinedWords: number; changedWords: number; speakersLive: number; speakersRefined: number; keptEditedSegments: number } | null;
}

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
  /** Meeting vocabulary sent to the recogniser as Deepgram keyterms. */
  vocabulary?: string[];
  localSpeakerMode?: LocalSpeakerMode;
  refinement?: RefinementState;
}

// ───────────────────────── Transcript ─────────────────────────

export const AudioSource = z.enum(["mic", "tab"]);
export type AudioSource = z.infer<typeof AudioSource>;

/** Compact word: text, start/end ms on the meeting clock, recognition confidence 0–1 (null = not provided). */
export interface Word {
  w: string;
  s: number;
  e: number;
  c: number | null;
  /** Diarization confidence 0–1. Only batch (refined) transcripts have it; streaming diarization does not. */
  sc?: number | null;
}

export interface Segment {
  id: string; // globally unique and stable, e.g. "seg_mic_0007", "seg_tab_0003", "seg_ref_0012" (legacy "seg_0007")
  startMs: number;
  endMs: number;
  /** Display label: "Speaker 1", "You", or "Unknown". Speaker labels are unique across audio sources. */
  speaker: string;
  /** 0-based index of the label in the meeting's speaker registry (stable colour key); null = unknown. */
  speakerId: number | null;
  text: string;
  /** Which captured audio source the words came from. Absent on transcripts recorded before source separation. */
  source?: AudioSource;
  /** Namespaced provider identity, e.g. "tab:e0:1" (source, STT epoch, provider speaker). Never shown to users. */
  speakerKey?: string;
  words?: Word[];
  /** Mean word recognition confidence (0–1). NOT a speaker-attribution confidence. */
  confidence?: number | null;
  /** Mean diarization confidence when the provider reports it (batch only), else null. */
  speakerConfidence?: number | null;
  /** True when the speaker attribution is doubtful (no provider speaker, low diarization confidence, or a very
   *  short turn at a speaker change — the case streaming diarization most often gets wrong). */
  speakerUncertain?: boolean;
  /** "live" = streaming transcript, "refined" = post-meeting batch transcript. */
  origin?: "live" | "refined";
  /** A user corrected this segment; refinement never overwrites it. */
  edited?: boolean;
  /** The recogniser's original text, kept when the user corrects the text. */
  originalText?: string;
}

/** User correction of one segment (text and/or speaker). */
export const SegmentCorrection = z
  .object({
    text: z.string().trim().min(1).max(5000).optional(),
    speaker: z.string().trim().min(1).max(60).optional(),
  })
  .refine((v) => v.text !== undefined || v.speaker !== undefined, "nothing to change");
export type SegmentCorrection = z.infer<typeof SegmentCorrection>;

/** Speaker labels the server can emit; renames map these to people's names. */
export const SPEAKER_LABEL_RE = /^(Speaker \d+|You|Unknown)$/;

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
  /** Which transcript the notes were generated from: the live stream (preliminary) or the refined batch pass. */
  basis?: "live" | "refined";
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
// Client → server JSON.
// Binary frames:
//   protocol 1 (legacy): raw 16 kHz mono s16le PCM, 100 ms each, one mixed source.
//   protocol 2: 8-byte header + PCM.  [0..1] "V2"  [2] source (0 = mic, 1 = tab)  [3] flags (bit0 = last/partial)
//               [4..7] seq (u32 LE).  Frame seq k carries meeting time [k·100 ms, (k+1)·100 ms) for EVERY source,
//               so seq is the synchronized meeting clock shared by all sources.

export const ClientStart = z.object({
  type: z.literal("start"),
  meetingId: z.string(),
  codec: z.literal("linear16"),
  sampleRate: z.literal(16000),
  protocol: z.union([z.literal(1), z.literal(2)]).optional(),
  /** protocol 2: which sources this client will send. */
  sources: z.array(AudioSource).min(1).max(2).optional(),
  /** Re-attach to a recording whose connection dropped (needs a ticket requested with {resume:true}). */
  resume: z.boolean().optional(),
});
export const ClientStop = z.object({
  type: z.literal("stop"),
  lastFrameSeq: z.number().int().nonnegative().optional(),
});
/** Capture-side health (levels, drops) for server logs/diagnostics. Never carries audio or text. */
export const ClientDiagnostics = z.object({
  type: z.literal("client.diagnostics"),
  sampleRate: z.number().optional(),
  droppedFrames: z.number().int().nonnegative().optional(),
  bufferedFrames: z.number().int().nonnegative().optional(),
  sources: z
    .record(z.string(), z.object({ rms: z.number(), peak: z.number(), clipPct: z.number(), frames: z.number().int(), status: z.string() }))
    .optional(),
});
/** Replace the recogniser vocabulary mid-meeting (Deepgram `Configure`). */
export const ClientVocabulary = z.object({ type: z.literal("vocabulary"), terms: Vocabulary });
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
  ClientDiagnostics,
  ClientVocabulary,
]);
export type ClientMessage = z.infer<typeof ClientMessage>;

/** One row of the live (not yet final) transcript. A source can have several when the speaker changes. */
export interface InterimSegment {
  id: string; // "interim:<source>:<n>" — replaced wholesale by the next `interim` event for that source
  source: AudioSource;
  startMs: number;
  endMs: number;
  speaker: string;
  speakerId: number | null;
  text: string;
  words: Word[];
}

export type StreamState = "connecting" | "live" | "reconnecting" | "failed" | "closed";

/** Per-source health, pushed every ~2 s while recording. Counts and timings only — no audio, no text. */
export interface SourceDiagnostics {
  framesReceived: number;
  /** Frames that never arrived (filled with silence to keep the meeting clock aligned). */
  framesMissing: number;
  framesDuplicate: number;
  framesLate: number;
  sttState: StreamState;
  sttReconnects: number;
  /** Provider processing lag: result arrival − wall-clock time its last audio was sent (ms). */
  sttLagMs: { median: number | null; p95: number | null };
  echoSuppressedWords?: number;
}

// Server → client JSON
export type ServerMessage =
  | {
      type: "ready";
      meetingId: string;
      sttProvider: string;
      protocol?: 1 | 2;
      sources?: AudioSource[];
      /** protocol 2: next frame seq the server expects per source (resend from here after a reconnect). */
      resumeFrom?: Partial<Record<AudioSource, number>>;
    }
  | {
      type: "transcript";
      kind: "interim" | "final";
      segmentId: string; // interim rows use "interim" (protocol 1 only; protocol 2 sends `interim` events)
      startMs: number;
      endMs: number;
      speaker: string; // "Speaker 1" | "You" | "Unknown" | "Pending"
      speakerId: number | null; // registry index, null when unknown
      text: string;
      revision: number;
      // protocol 2 extras (finals)
      source?: AudioSource;
      words?: Word[];
      confidence?: number | null;
      speakerUncertain?: boolean;
    }
  /** protocol 2: complete replacement of one source's live rows (empty array clears them). */
  | { type: "interim"; source: AudioSource; segments: InterimSegment[]; revision: number }
  /** protocol 2: highest contiguous frame seq received per source; the client may forget older frames. */
  | { type: "ack"; seq: Partial<Record<AudioSource, number>> }
  | { type: "stream.status"; source: AudioSource; state: StreamState; detail?: string }
  | { type: "diagnostics"; sources: Partial<Record<AudioSource, SourceDiagnostics>>; uptimeMs: number }
  | { type: "vocabulary.applied"; terms: number; live: boolean }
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
  maxBufferedBytes: 64 * 1024, // ~2 s of PCM in the socket's send buffer
  frameHeaderBytes: 8,
} as const;

export const SOURCE_CODE: Record<AudioSource, number> = { mic: 0, tab: 1 };
export const SOURCE_BY_CODE: AudioSource[] = ["mic", "tab"];

/** Encode a protocol-2 binary frame. */
export function encodeFrame(source: AudioSource, seq: number, pcm: ArrayBuffer | Uint8Array, last = false): Uint8Array {
  const body = pcm instanceof Uint8Array ? pcm : new Uint8Array(pcm);
  const out = new Uint8Array(AUDIO.frameHeaderBytes + body.byteLength);
  const dv = new DataView(out.buffer);
  out[0] = 0x56; // "V"
  out[1] = 0x32; // "2"
  out[2] = SOURCE_CODE[source];
  out[3] = last ? 1 : 0;
  dv.setUint32(4, seq >>> 0, true);
  out.set(body, AUDIO.frameHeaderBytes);
  return out;
}

/** Decode a protocol-2 binary frame; null if it is not one (wrong magic, unknown source, odd PCM length). */
export function decodeFrame(buf: Uint8Array): { source: AudioSource; seq: number; last: boolean; pcm: Uint8Array } | null {
  if (buf.byteLength < AUDIO.frameHeaderBytes || buf[0] !== 0x56 || buf[1] !== 0x32) return null;
  const source = SOURCE_BY_CODE[buf[2]];
  if (!source) return null;
  const pcm = buf.subarray(AUDIO.frameHeaderBytes);
  if (pcm.byteLength % 2 !== 0) return null;
  const seq = new DataView(buf.buffer, buf.byteOffset, buf.byteLength).getUint32(4, true);
  return { source, seq, last: (buf[3] & 1) === 1, pcm };
}
