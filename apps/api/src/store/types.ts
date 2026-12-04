import type { Highlight, Meeting, Notes, Segment } from "@vinxa/contracts";

export interface ShareLink {
  id: string;
  meetingId: string;
  tokenHash: string;
  expiresAt: string | null;
  revokedAt: string | null;
  createdAt: string;
}

/** Persistence boundary. Every owner-scoped call takes ownerId — never skip it. */
export interface Repo {
  createMeeting(m: Meeting): Promise<void>;
  getMeeting(id: string): Promise<Meeting | null>;
  listMeetings(ownerId: string, limit: number, offset: number): Promise<Meeting[]>;
  updateMeeting(id: string, patch: Partial<Meeting>): Promise<void>;
  deleteMeeting(id: string): Promise<void>;

  /** Insert finalized segments; duplicates (same id) are ignored. */
  addSegments(meetingId: string, segs: Segment[]): Promise<void>;
  /** Current transcript (superseded segments excluded), ordered by start time. */
  getSegments(meetingId: string): Promise<Segment[]>;
  /** Patch one segment (user correction). Returns the updated segment, or null if it does not exist. */
  updateSegment(meetingId: string, id: string, patch: Partial<Segment>): Promise<Segment | null>;
  /**
   * Swap in a refined transcript: every current segment NOT in `keepIds` is marked superseded (kept for audit,
   * no longer returned), then `added` is inserted. Returns false if the store cannot do it (legacy schema).
   */
  replaceSegments(meetingId: string, keepIds: Set<string>, added: Segment[]): Promise<boolean>;
  /** Whether the store persists word timings / confidence / refinement state (Supabase: migration 003). */
  readonly richTranscripts: boolean | Promise<boolean>;

  saveNotes(n: Notes): Promise<void>;
  getNotes(meetingId: string): Promise<Notes | null>;

  addHighlight(meetingId: string, h: Highlight): Promise<void>;
  getHighlights(meetingId: string): Promise<Highlight[]>;

  getSpeakerNames(meetingId: string): Promise<Record<string, string>>;
  setSpeakerNames(meetingId: string, names: Record<string, string>): Promise<void>;

  createShare(s: ShareLink): Promise<void>;
  getShareByHash(tokenHash: string): Promise<ShareLink | null>;
  getShare(id: string): Promise<ShareLink | null>;
  revokeShare(id: string): Promise<void>;
}
