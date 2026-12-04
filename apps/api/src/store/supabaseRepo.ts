import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import type { Highlight, Meeting, Notes, Segment } from "@vinxa/contracts";
import type { Repo, ShareLink } from "./types.ts";

function check<T>(r: { data: T; error: { message: string } | null }): T {
  if (r.error) throw new Error(`db: ${r.error.message}`);
  return r.data;
}

const toMeeting = (r: any): Meeting => ({
  id: r.id,
  ownerId: r.owner_id,
  title: r.title,
  sourceMode: r.source_mode,
  language: r.language,
  status: r.status,
  startedAt: r.started_at,
  endedAt: r.ended_at,
  transcriptVersion: r.transcript_version,
  incomplete: r.incomplete,
  createdAt: r.created_at,
});

const meetingCols: Record<string, string> = {
  title: "title",
  sourceMode: "source_mode",
  language: "language",
  status: "status",
  startedAt: "started_at",
  endedAt: "ended_at",
  transcriptVersion: "transcript_version",
  incomplete: "incomplete",
};

const toShare = (r: any): ShareLink => ({
  id: r.id,
  meetingId: r.meeting_id,
  tokenHash: r.token_hash,
  expiresAt: r.expires_at,
  revokedAt: r.revoked_at,
  createdAt: r.created_at,
});

export class SupabaseRepo implements Repo {
  private sb: SupabaseClient;
  constructor(url: string, secretKey: string) {
    this.sb = createClient(url, secretKey, { auth: { persistSession: false } });
  }

  async createMeeting(m: Meeting) {
    check(
      await this.sb.from("meetings").insert({
        id: m.id,
        owner_id: m.ownerId,
        title: m.title,
        source_mode: m.sourceMode,
        language: m.language,
        status: m.status,
        started_at: m.startedAt,
        ended_at: m.endedAt,
        transcript_version: m.transcriptVersion,
        incomplete: m.incomplete,
        created_at: m.createdAt,
      }),
    );
  }
  async getMeeting(id: string) {
    const r = check(await this.sb.from("meetings").select("*").eq("id", id).maybeSingle());
    return r ? toMeeting(r) : null;
  }
  async listMeetings(ownerId: string, limit: number, offset: number) {
    const rows = check(
      await this.sb
        .from("meetings")
        .select("*")
        .eq("owner_id", ownerId)
        .order("created_at", { ascending: false })
        .range(offset, offset + limit - 1),
    );
    return (rows ?? []).map(toMeeting);
  }
  async updateMeeting(id: string, patch: Partial<Meeting>) {
    const row: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(patch)) if (meetingCols[k]) row[meetingCols[k]] = v;
    if (Object.keys(row).length) check(await this.sb.from("meetings").update(row).eq("id", id));
  }
  async deleteMeeting(id: string) {
    check(await this.sb.from("meetings").delete().eq("id", id));
  }

  async addSegments(meetingId: string, segs: Segment[]) {
    if (!segs.length) return;
    check(
      await this.sb.from("segments").upsert(
        segs.map((s) => ({
          meeting_id: meetingId,
          id: s.id,
          start_ms: s.startMs,
          end_ms: s.endMs,
          speaker_id: s.speakerId,
          speaker: s.speaker,
          text: s.text,
        })),
        { onConflict: "meeting_id,id", ignoreDuplicates: true },
      ),
    );
  }
  async getSegments(meetingId: string) {
    const rows = check(
      await this.sb.from("segments").select("*").eq("meeting_id", meetingId).order("start_ms").limit(10000),
    );
    return (rows ?? []).map(
      (r: any): Segment => ({
        id: r.id,
        startMs: r.start_ms,
        endMs: r.end_ms,
        speaker: r.speaker,
        speakerId: r.speaker_id,
        text: r.text,
      }),
    );
  }

  async saveNotes(n: Notes) {
    const { meetingId, transcriptVersion, status, error, evidenceIndex, updatedAt, ...content } = n;
    check(
      await this.sb.from("notes").upsert({
        meeting_id: meetingId,
        transcript_version: transcriptVersion,
        status,
        error: error ?? null,
        content,
        evidence_index: evidenceIndex,
        updated_at: updatedAt,
      }),
    );
  }
  async getNotes(meetingId: string) {
    const r: any = check(await this.sb.from("notes").select("*").eq("meeting_id", meetingId).maybeSingle());
    if (!r) return null;
    return {
      ...r.content,
      meetingId: r.meeting_id,
      transcriptVersion: r.transcript_version,
      status: r.status,
      error: r.error ?? undefined,
      evidenceIndex: r.evidence_index,
      updatedAt: r.updated_at,
    } as Notes;
  }

  async addHighlight(meetingId: string, h: Highlight) {
    check(
      await this.sb
        .from("highlights")
        .insert({ id: h.id, meeting_id: meetingId, offset_ms: h.offsetMs, label: h.label, created_at: h.createdAt }),
    );
  }
  async getHighlights(meetingId: string) {
    const rows = check(await this.sb.from("highlights").select("*").eq("meeting_id", meetingId).order("offset_ms"));
    return (rows ?? []).map(
      (r: any): Highlight => ({ id: r.id, offsetMs: r.offset_ms, label: r.label, createdAt: r.created_at }),
    );
  }

  async getSpeakerNames(meetingId: string) {
    const r: any = check(await this.sb.from("meetings").select("speaker_names").eq("id", meetingId).maybeSingle());
    return (r?.speaker_names ?? {}) as Record<string, string>;
  }
  async setSpeakerNames(meetingId: string, names: Record<string, string>) {
    check(await this.sb.from("meetings").update({ speaker_names: names }).eq("id", meetingId));
  }

  async createShare(s: ShareLink) {
    check(
      await this.sb.from("share_links").insert({
        id: s.id,
        meeting_id: s.meetingId,
        token_hash: s.tokenHash,
        expires_at: s.expiresAt,
        revoked_at: s.revokedAt,
        created_at: s.createdAt,
      }),
    );
  }
  async getShareByHash(tokenHash: string) {
    const r = check(await this.sb.from("share_links").select("*").eq("token_hash", tokenHash).maybeSingle());
    return r ? toShare(r) : null;
  }
  async getShare(id: string) {
    const r = check(await this.sb.from("share_links").select("*").eq("id", id).maybeSingle());
    return r ? toShare(r) : null;
  }
  async revokeShare(id: string) {
    check(await this.sb.from("share_links").update({ revoked_at: new Date().toISOString() }).eq("id", id));
  }
}
