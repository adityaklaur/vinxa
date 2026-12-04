import type {
  MeetingDetail,
  Meeting,
  MeetingNotes,
  MeetingStatus,
  PublicNotes,
  RefinementState,
  ShareLink,
  SourceMode,
  TranscriptSegment,
  Highlight,
  Word,
  AudioSource,
} from "./types";

/**
 * Adapters between the Vinxa API (apps/api, contracts in packages/contracts)
 * and the frontend's view types. Keeping them here means the components
 * never have to know the wire format.
 */

// ── Wire types (subset of @vinxa/contracts) ──
export interface WireMeeting {
  id: string;
  title: string;
  sourceMode: SourceMode;
  status: MeetingStatus;
  startedAt: string | null;
  endedAt: string | null;
  transcriptVersion: number;
  incomplete: boolean;
  createdAt: string;
  language?: string;
  vocabulary?: string[];
  refinement?: RefinementState;
}
export interface WireSegment {
  id: string;
  startMs: number;
  endMs: number;
  speaker: string;
  speakerId: number | null;
  text: string;
  source?: AudioSource;
  words?: Word[];
  confidence?: number | null;
  speakerUncertain?: boolean;
  edited?: boolean;
  origin?: "live" | "refined";
}
interface WireItem {
  text: string;
  evidence: string[];
}
export interface WireEvidenceRef {
  segmentId: string;
  startMs: number;
  speaker: string;
  excerpt: string;
}
export interface WireNotes {
  status: "pending" | "ready" | "failed" | "empty";
  error?: string;
  generator?: string;
  summary: WireItem[];
  decisions: WireItem[];
  actionItems: { task: string; owner: string | null; dueDate: string | null; evidence: string[] }[];
  openQuestions: WireItem[];
  evidenceIndex: Record<string, WireEvidenceRef>;
}
export interface WireMeetingDetail {
  meeting: WireMeeting;
  segments: WireSegment[];
  notes: WireNotes | null;
  highlights: { id: string; offsetMs: number; label: string | null }[];
  speakerNames: Record<string, string>;
}
export interface WireShare {
  linkId: string;
  token: string;
  url: string;
  expiresAt: string | null;
}
export interface WirePublicNotes {
  title: string;
  startedAt: string | null;
  endedAt: string | null;
  durationMs: number | null;
  summary: WireItem[];
  decisions: WireItem[];
  actionItems: WireNotes["actionItems"];
  openQuestions: WireItem[];
  evidenceIndex: Record<string, WireEvidenceRef>;
}

// ── Mappers ──
/** "Speaker 2" → 1; anything else → null. */
export function speakerIdFromLabel(label: string | null | undefined): number | null {
  const m = /^Speaker (\d+)$/.exec(label ?? "");
  return m ? Number(m[1]) - 1 : null;
}

function durationOf(m: WireMeeting): number {
  if (!m.startedAt) return 0;
  const end = m.endedAt ? Date.parse(m.endedAt) : Date.now();
  return Math.max(0, end - Date.parse(m.startedAt));
}

export function toMeeting(m: WireMeeting): Meeting {
  return {
    id: m.id,
    title: m.title,
    sourceMode: m.sourceMode,
    status: m.status,
    startedAt: m.startedAt ?? m.createdAt,
    endedAt: m.endedAt,
    transcriptVersion: m.transcriptVersion,
    incomplete: m.incomplete,
    durationMs: durationOf(m),
    language: m.language,
    vocabulary: m.vocabulary,
    refinement: m.refinement,
  };
}

/** Server labels ("Speaker 2", "You", "Unknown") are kept as-is — they are what corrections refer to. */
export function toSegment(s: WireSegment): TranscriptSegment {
  return {
    id: s.id,
    startMs: s.startMs,
    endMs: s.endMs,
    speaker: s.speakerId ?? speakerIdFromLabel(s.speaker),
    text: s.text,
    label: s.speaker,
    source: s.source,
    words: s.words,
    confidence: s.confidence,
    speakerUncertain: s.speakerUncertain,
    edited: s.edited,
    origin: s.origin,
  };
}

function rename(names: Record<string, string>, owner: string | null) {
  return owner ? (names[owner] ?? owner) : owner;
}

export function toNotes(n: WireNotes | WirePublicNotes, names: Record<string, string> = {}): MeetingNotes {
  return {
    summary: n.summary,
    decisions: n.decisions,
    actionItems: n.actionItems.map((a) => ({ ...a, owner: rename(names, a.owner) })),
    openQuestions: n.openQuestions.map((q) => q.text),
  };
}

function notesStatus(d: WireMeetingDetail): MeetingDetail["notesStatus"] {
  const n = d.notes;
  if (n) {
    if (n.status === "ready" || n.status === "empty") return "ready";
    if (n.status === "failed") return "failed";
  }
  if (["stopping", "processing"].includes(d.meeting.status)) return "processing";
  return "none";
}

export function toMeetingDetail(d: WireMeetingDetail): MeetingDetail {
  const status = notesStatus(d);
  return {
    ...toMeeting(d.meeting),
    segments: d.segments.map(toSegment),
    notes: status === "ready" && d.notes ? toNotes(d.notes, d.speakerNames) : null,
    notesStatus: status,
    highlights: d.highlights.map(
      (h, i): Highlight => ({ id: h.id, offsetMs: h.offsetMs, label: h.label ?? `Highlight ${i + 1}` }),
    ),
  };
}

export function toShareLink(s: WireShare): ShareLink {
  const origin = typeof window !== "undefined" ? window.location.origin : "";
  return { id: s.linkId, token: s.token, url: `${origin}${s.url}`, expiresAt: s.expiresAt };
}

export function toPublicNotes(p: WirePublicNotes): PublicNotes {
  return {
    title: p.title,
    meetingDate: p.startedAt ?? "",
    durationMs: p.durationMs,
    notes: toNotes(p),
    // Only the excerpts the notes cite are public — never the full transcript.
    evidence: Object.values(p.evidenceIndex)
      .map((e) => ({
        id: e.segmentId,
        startMs: e.startMs,
        endMs: e.startMs,
        speaker: speakerIdFromLabel(e.speaker),
        label: e.speaker,
        text: e.excerpt,
      }))
      .sort((a, b) => a.startMs - b.startMs),
  };
}

