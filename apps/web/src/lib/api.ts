import {
  toSegment,
  toMeeting,
  toMeetingDetail,
  toNotes,
  toPublicNotes,
  toShareLink,
  type WireMeeting,
  type WireMeetingDetail,
  type WireNotes,
  type WirePublicNotes,
  type WireShare,
  type WireSegment,
} from "./backend";
import { getAccessToken } from "./auth";
import {
  DEMO_NOTES,
  DEMO_SCRIPT,
  DEMO_SHARE_TOKEN,
  PAST_MEETINGS,
  scriptToSegments,
} from "./mock";
import type {
  Meeting,
  MeetingDetail,
  MeetingNotes,
  LocalSpeakerMode,
  PublicNotes,
  ShareLink,
  SourceMode,
  TranscriptSegment,
  TranscriptionLanguage,
} from "./types";

/**
 * Typed client for the blueprint's REST API (section 09).
 *
 * When NEXT_PUBLIC_API_URL is set, requests go to the real backend.
 * When it is empty, the app runs in demo mode against local fixtures
 * shaped exactly like the real responses — the UI is identical either way.
 */

const API_URL = (process.env.NEXT_PUBLIC_API_URL ?? "").replace(/\/$/, "");

export const appConfig = {
  apiUrl: API_URL,
  /** Defaults to <api>/ws with the ws/wss scheme. */
  wsUrl: (process.env.NEXT_PUBLIC_WS_URL || (API_URL ? `${API_URL.replace(/^http/, "ws")}/ws` : "")).replace(/\/$/, ""),
  get isDemoMode(): boolean {
    return this.apiUrl.length === 0;
  },
};

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export interface CreateMeetingInput {
  title: string;
  sourceMode: SourceMode;
  consentConfirmed: true;
  /** Recognition language. Omitted → the server default (DEFAULT_LANGUAGE). */
  language?: TranscriptionLanguage;
  /** Names, products and jargon to bias recognition toward. */
  vocabulary?: string[];
  localSpeakerMode?: LocalSpeakerMode;
  /** Post-meeting refinement; needs explicit consent to keep the audio temporarily. */
  refinement?: { enabled: boolean; retainAudioConsent: boolean };
}

export interface SegmentCorrectionInput {
  text?: string;
  /** An existing label ("You", "Speaker 2") or a new "Speaker N". */
  speaker?: string;
}

export interface ApiClient {
  createMeeting(input: CreateMeetingInput): Promise<{ meetingId: string; status: string }>;
  /** resume: re-attach to a recording whose connection dropped. */
  getTicket(meetingId: string, resume?: boolean): Promise<{ ticket: string; wsUrl?: string }>;
  correctSegment(meetingId: string, segmentId: string, input: SegmentCorrectionInput): Promise<{ segment: TranscriptSegment; notesStale: boolean }>;
  getMeeting(meetingId: string): Promise<MeetingDetail>;
  listMeetings(): Promise<Meeting[]>;
  retryNotes(meetingId: string): Promise<MeetingNotes>;
  createShare(meetingId: string): Promise<ShareLink>;
  revokeShare(meetingId: string, linkId: string): Promise<void>;
  getPublicNotes(token: string): Promise<PublicNotes>;
  deleteMeeting(meetingId: string): Promise<void>;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** ------------------------------------------------------------------ */
/** Real client: talks to the backend over HTTPS.                        */
/** ------------------------------------------------------------------ */

class RealApiClient implements ApiClient {
  private async request<T>(
    path: string,
    options: RequestInit,
    parse: (data: unknown) => T,
  ): Promise<T> {
    const headers: Record<string, string> = {
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...(options.headers as Record<string, string> | undefined),
    };
    const token = getAccessToken();
    if (token) headers.Authorization = `Bearer ${token}`;

    const res = await fetch(`${appConfig.apiUrl}${path}`, { ...options, headers });
    if (!res.ok) {
      let message = `Request failed (${res.status})`;
      try {
        const body = (await res.json()) as { message?: string; error?: string };
        message = body.message ?? body.error ?? message;
      } catch {
        // Keep the default message.
      }
      throw new ApiError(res.status, message);
    }
    if (res.status === 204) return undefined as T;
    const data: unknown = await res.json();
    return parse(data);
  }

  async createMeeting(input: CreateMeetingInput) {
    return this.request("/api/meetings", { method: "POST", body: JSON.stringify(input) }, (data) => {
      const d = data as { meetingId: string; status: string };
      return { meetingId: d.meetingId, status: d.status };
    });
  }

  async getTicket(meetingId: string, resume = false) {
    const init: RequestInit = resume ? { method: "POST", body: JSON.stringify({ resume: true }) } : { method: "POST" };
    return this.request(`/api/meetings/${meetingId}/ticket`, init, (data) => {
      const d = data as { ticket: string; wsUrl?: string };
      return { ticket: d.ticket, wsUrl: d.wsUrl };
    });
  }

  async correctSegment(meetingId: string, segmentId: string, input: SegmentCorrectionInput) {
    return this.request(
      `/api/meetings/${meetingId}/segments/${encodeURIComponent(segmentId)}`,
      { method: "PATCH", body: JSON.stringify(input) },
      (data) => {
        const d = data as { segment: WireSegment; notesStale: boolean };
        return { segment: toSegment(d.segment), notesStale: d.notesStale };
      },
    );
  }

  async getMeeting(meetingId: string) {
    return this.request(`/api/meetings/${meetingId}`, { method: "GET" }, (data) =>
      toMeetingDetail(data as WireMeetingDetail),
    );
  }

  async listMeetings() {
    return this.request("/api/meetings?limit=20", { method: "GET" }, (data) =>
      (data as { meetings: WireMeeting[] }).meetings.map(toMeeting),
    );
  }

  async retryNotes(meetingId: string) {
    return this.request(`/api/meetings/${meetingId}/notes/retry`, { method: "POST" }, (data) => {
      const d = data as { ok: boolean; notes: WireNotes | null };
      if (!d.ok || !d.notes || (d.notes.status !== "ready" && d.notes.status !== "empty"))
        throw new ApiError(502, d.notes?.error ?? "Notes could not be generated.");
      return toNotes(d.notes);
    });
  }

  async createShare(meetingId: string) {
    return this.request(
      `/api/meetings/${meetingId}/share`,
      { method: "POST", body: JSON.stringify({ ttlDays: 30 }) },
      (data) => toShareLink(data as WireShare),
    );
  }

  async revokeShare(meetingId: string, linkId: string) {
    await this.request(`/api/meetings/${meetingId}/share/${linkId}`, { method: "DELETE" }, () => undefined);
  }

  async getPublicNotes(token: string) {
    return this.request(`/api/public/notes/${encodeURIComponent(token)}`, { method: "GET" }, (data) =>
      toPublicNotes(data as WirePublicNotes),
    );
  }

  async deleteMeeting(meetingId: string) {
    await this.request(`/api/meetings/${meetingId}`, { method: "DELETE" }, () => undefined);
  }
}

/** ------------------------------------------------------------------ */
/** Mock client: demo mode. Same shapes, local data, small delays.      */
/** ------------------------------------------------------------------ */

interface MockMeetingRecord {
  detail: MeetingDetail;
  stopAt: number | null;
}

class MockApiClient implements ApiClient {
  private meetings = new Map<string, MockMeetingRecord>();

  constructor() {
    for (const past of PAST_MEETINGS) {
      this.meetings.set(past.id, { detail: past, stopAt: null });
    }
  }

  async createMeeting(input: CreateMeetingInput) {
    await delay(300);
    const id = `m_demo_${Math.random().toString(36).slice(2, 8)}`;
    const detail: MeetingDetail = {
      id,
      title: input.title || "Untitled meeting",
      sourceMode: input.sourceMode,
      language: input.language,
      status: "created",
      startedAt: new Date().toISOString(),
      endedAt: null,
      transcriptVersion: 1,
      incomplete: false,
      durationMs: 0,
      segments: [],
      notes: null,
      notesStatus: "none",
    };
    this.meetings.set(id, { detail, stopAt: null });
    return { meetingId: id, status: "created" };
  }

  async getTicket() {
    await delay(150);
    return { ticket: "mock-ticket" };
  }

  async correctSegment(meetingId: string, segmentId: string, input: SegmentCorrectionInput) {
    await delay(200);
    const record = this.meetings.get(meetingId);
    const seg = record?.detail.segments.find((s) => s.id === segmentId);
    if (!record || !seg) throw new ApiError(404, "Segment not found.");
    const label = input.speaker ?? seg.label;
    const m = /^Speaker (\d+)$/.exec(label ?? "");
    const updated: TranscriptSegment = {
      ...seg,
      text: input.text ?? seg.text,
      label,
      speaker: m ? Number(m[1]) - 1 : seg.speaker,
      edited: true,
      speakerUncertain: input.speaker ? false : seg.speakerUncertain,
      words: input.text ? undefined : seg.words,
    };
    record.detail = { ...record.detail, segments: record.detail.segments.map((s) => (s.id === segmentId ? updated : s)) };
    return { segment: updated, notesStale: true };
  }

  async getMeeting(meetingId: string) {
    await delay(200);
    const record = this.meetings.get(meetingId);
    if (!record) throw new ApiError(404, "Meeting not found.");
    // Notes become ready ~2.5 s after the recording stopped.
    if (
      record.detail.notesStatus === "processing" &&
      record.stopAt !== null &&
      Date.now() - record.stopAt > 2500
    ) {
      record.detail = {
        ...record.detail,
        notesStatus: "ready",
        notes: DEMO_NOTES,
        status: "ready",
        endedAt: record.detail.endedAt ?? new Date().toISOString(),
      };
    }
    return record.detail;
  }

  async listMeetings() {
    await delay(250);
    return [...this.meetings.values()]
      .map((r) => r.detail)
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  }

  async retryNotes(meetingId: string) {
    await delay(900);
    const record = this.meetings.get(meetingId);
    if (!record) throw new ApiError(404, "Meeting not found.");
    record.detail = { ...record.detail, notesStatus: "ready", notes: DEMO_NOTES, status: "ready" };
    return DEMO_NOTES;
  }

  async createShare(meetingId: string) {
    await delay(300);
    const record = this.meetings.get(meetingId);
    if (!record) throw new ApiError(404, "Meeting not found.");
    return {
      id: "sh_demo_1",
      token: DEMO_SHARE_TOKEN,
      url: `${typeof window !== "undefined" ? window.location.origin : ""}/s/${DEMO_SHARE_TOKEN}`,
      expiresAt: null,
    };
  }

  async revokeShare() {
    await delay(200);
  }

  async getPublicNotes(token: string) {
    await delay(350);
    if (token !== DEMO_SHARE_TOKEN) {
      throw new ApiError(404, "This link is invalid or has expired.");
    }
    return {
      title: "Launch pricing review",
      meetingDate: new Date().toISOString(),
      notes: DEMO_NOTES,
    };
  }

  async deleteMeeting(meetingId: string) {
    await delay(200);
    this.meetings.delete(meetingId);
  }

  /** Demo-only helpers used by the meeting page. */
  markStopped(meetingId: string, segments: MeetingDetail["segments"]): void {
    const record = this.meetings.get(meetingId);
    if (!record) return;
    record.detail = {
      ...record.detail,
      status: "processing",
      notesStatus: "processing",
      segments,
      endedAt: new Date().toISOString(),
      durationMs: Date.now() - new Date(record.detail.startedAt).getTime(),
    };
    record.stopAt = Date.now();
  }

  demoSegments(): MeetingDetail["segments"] {
    return scriptToSegments(DEMO_SCRIPT);
  }
}

export const mockApi = new MockApiClient();

export const api: ApiClient = appConfig.isDemoMode ? mockApi : new RealApiClient();
