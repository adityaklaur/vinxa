import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import type { Highlight, Meeting, Notes, Segment } from "@vinxa/contracts";
import type { Repo, ShareLink } from "./types.ts";

function check<T>(r: { data: T; error: { message: string } | null }): T {
  if (r.error) throw new Error(`db: ${r.error.message}`);
  return r.data;
}

const toMeeting = (r: any): Meeting => ({
  ...(r.vocabulary !== undefined ? { vocabulary: r.vocabulary ?? [] } : {}),
  ...(r.local_speaker_mode ? { localSpeakerMode: r.local_speaker_mode } : {}),
  ...(r.refinement ? { refinement: r.refinement } : {}),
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
/** Columns added by migration 003 (only written when the migration is applied). */
const richMeetingCols: Record<string, string> = {
  vocabulary: "vocabulary",
  localSpeakerMode: "local_speaker_mode",
  refinement: "refinement",
};

const segRow = (meetingId: string, s: Segment, rich: boolean) => ({
  meeting_id: meetingId,
  id: s.id,
  start_ms: s.startMs,
  end_ms: s.endMs,
  speaker_id: s.speakerId,
  speaker: s.speaker,
  text: s.text,
  ...(rich
    ? {
        source: s.source ?? null,
        speaker_key: s.speakerKey ?? null,
        words: s.words ?? null,
        confidence: s.confidence ?? null,
        speaker_confidence: s.speakerConfidence ?? null,
        speaker_uncertain: s.speakerUncertain ?? false,
        origin: s.origin ?? "live",
        edited: s.edited ?? false,
        original_text: s.originalText ?? null,
      }
    : {}),
});

const toSegment = (r: any): Segment => ({
  id: r.id,
  startMs: r.start_ms,
  endMs: r.end_ms,
  speaker: r.speaker,
  speakerId: r.speaker_id,
  text: r.text,
  ...(r.source ? { source: r.source } : {}),
  ...(r.speaker_key ? { speakerKey: r.speaker_key } : {}),
  ...(r.words ? { words: r.words } : {}),
  ...(r.confidence !== undefined && r.confidence !== null ? { confidence: r.confidence } : {}),
  ...(r.speaker_confidence !== undefined && r.speaker_confidence !== null ? { speakerConfidence: r.speaker_confidence } : {}),
  ...(r.speaker_uncertain ? { speakerUncertain: true } : {}),
  ...(r.origin ? { origin: r.origin } : {}),
  ...(r.edited ? { edited: true } : {}),
  ...(r.original_text ? { originalText: r.original_text } : {}),
});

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
  /** Resolves true when migration 003 is applied. Probed once; never throws. */
  readonly richTranscripts: Promise<boolean>;
  /** Legacy schema only: meeting fields that have no column yet, kept for the life of the process. */
  private extras = new Map<string, Partial<Meeting>>();

  constructor(url: string, secretKey: string) {
    this.sb = createClient(url, secretKey, { auth: { persistSession: false } });
    this.richTranscripts = Promise.all([
      this.sb.from("segments").select("source,words,superseded").limit(0),
      this.sb.from("meetings").select("vocabulary,refinement").limit(0),
    ])
      .then(([a, b]) => {
        const ok = !a.error && !b.error;
        if (!ok)
          console.warn(
            "[db] supabase/migrations/003_transcription_quality.sql is NOT applied: word timings, confidence, corrections history and post-meeting refinement are disabled until it is. Live transcription still works.",
          );
        return ok;
      })
      .catch(() => false);
  }

  private async rich() {
    return this.richTranscripts;
  }

  async createMeeting(m: Meeting) {
    const rich = await this.rich();
    if (!rich) this.extras.set(m.id, { vocabulary: m.vocabulary, localSpeakerMode: m.localSpeakerMode, refinement: m.refinement });
    check(
      await this.sb.from("meetings").insert({
        ...(rich ? { vocabulary: m.vocabulary ?? [], local_speaker_mode: m.localSpeakerMode ?? null, refinement: m.refinement ?? null } : {}),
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
    return r ? { ...toMeeting(r), ...(this.extras.get(id) ?? {}) } : null;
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
    const rich = await this.rich();
    const row: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(patch)) {
      if (meetingCols[k]) row[meetingCols[k]] = v;
      else if (richMeetingCols[k]) {
        if (rich) row[richMeetingCols[k]] = v;
        else this.extras.set(id, { ...(this.extras.get(id) ?? {}), [k]: v });
      }
    }
    if (Object.keys(row).length) check(await this.sb.from("meetings").update(row).eq("id", id));
  }
  async deleteMeeting(id: string) {
    this.extras.delete(id);
    check(await this.sb.from("meetings").delete().eq("id", id));
  }

  async addSegments(meetingId: string, segs: Segment[]) {
    if (!segs.length) return;
    const rich = await this.rich();
    check(
      await this.sb.from("segments").upsert(
        segs.map((s) => segRow(meetingId, s, rich)),
        { onConflict: "meeting_id,id", ignoreDuplicates: true },
      ),
    );
  }
  async getSegments(meetingId: string) {
    let q = this.sb.from("segments").select("*").eq("meeting_id", meetingId);
    if (await this.rich()) q = q.eq("superseded", false);
    const rows = check(await q.order("start_ms").limit(10000));
    return (rows ?? []).map(toSegment);
  }
  async updateSegment(meetingId: string, id: string, patch: Partial<Segment>) {
    const rich = await this.rich();
    const full = segRow(meetingId, { id, startMs: 0, endMs: 0, speaker: "", speakerId: null, text: "", ...patch } as Segment, rich);
    const keys: Record<string, string> = { startMs: "start_ms", endMs: "end_ms", speaker: "speaker", speakerId: "speaker_id", text: "text", speakerKey: "speaker_key", words: "words", confidence: "confidence", speakerConfidence: "speaker_confidence", speakerUncertain: "speaker_uncertain", edited: "edited", originalText: "original_text" };
    const row: Record<string, unknown> = {};
    for (const k of Object.keys(patch)) if (keys[k] && keys[k] in full) row[keys[k]] = (full as any)[keys[k]];
    if (!Object.keys(row).length) return (await this.getSegments(meetingId)).find((s) => s.id === id) ?? null;
    const r = check(await this.sb.from("segments").update(row).eq("meeting_id", meetingId).eq("id", id).select("*"));
    return r?.[0] ? toSegment(r[0]) : null;
  }
  async replaceSegments(meetingId: string, keepIds: Set<string>, added: Segment[]) {
    if (!(await this.rich())) return false;
    const current = await this.getSegments(meetingId);
    const drop = current.filter((s) => !keepIds.has(s.id)).map((s) => s.id);
    for (let i = 0; i < drop.length; i += 200)
      check(await this.sb.from("segments").update({ superseded: true }).eq("meeting_id", meetingId).in("id", drop.slice(i, i + 200)));
    await this.addSegments(meetingId, added);
    return true;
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
