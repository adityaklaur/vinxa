/**
 * Zero-setup repository: keeps everything in memory and snapshots it to a JSON file,
 * so the backend runs before Supabase credentials exist. Fine for a demo; use Supabase for deploys.
 */
import fs from "node:fs";
import path from "node:path";
import type { Highlight, Meeting, Notes, Segment } from "@vinxa/contracts";
import type { Repo, ShareLink } from "./types.ts";

type StoredSegment = Segment & { superseded?: boolean };

interface DB {
  meetings: Record<string, Meeting>;
  segments: Record<string, StoredSegment[]>;
  notes: Record<string, Notes>;
  highlights: Record<string, Highlight[]>;
  speakerNames: Record<string, Record<string, string>>;
  shares: Record<string, ShareLink>;
}

export class FileRepo implements Repo {
  readonly richTranscripts = true;
  private db: DB;
  private file: string;
  private timer: NodeJS.Timeout | null = null;

  constructor(dir: string) {
    fs.mkdirSync(dir, { recursive: true });
    this.file = path.join(dir, "vinxa-db.json");
    this.db = fs.existsSync(this.file)
      ? JSON.parse(fs.readFileSync(this.file, "utf8"))
      : { meetings: {}, segments: {}, notes: {}, highlights: {}, speakerNames: {}, shares: {} };
  }

  private persist() {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      const tmp = this.file + ".tmp";
      fs.writeFileSync(tmp, JSON.stringify(this.db));
      fs.renameSync(tmp, this.file);
    }, 250);
  }

  async createMeeting(m: Meeting) {
    this.db.meetings[m.id] = m;
    this.persist();
  }
  async getMeeting(id: string) {
    return this.db.meetings[id] ?? null;
  }
  async listMeetings(ownerId: string, limit: number, offset: number) {
    return Object.values(this.db.meetings)
      .filter((m) => m.ownerId === ownerId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(offset, offset + limit);
  }
  async updateMeeting(id: string, patch: Partial<Meeting>) {
    const m = this.db.meetings[id];
    if (m) Object.assign(m, patch);
    this.persist();
  }
  async deleteMeeting(id: string) {
    delete this.db.meetings[id];
    delete this.db.segments[id];
    delete this.db.notes[id];
    delete this.db.highlights[id];
    delete this.db.speakerNames[id];
    for (const [k, s] of Object.entries(this.db.shares)) if (s.meetingId === id) delete this.db.shares[k];
    this.persist();
  }

  async addSegments(meetingId: string, segs: Segment[]) {
    const list = (this.db.segments[meetingId] ??= []);
    const seen = new Set(list.map((s) => s.id));
    for (const s of segs) if (!seen.has(s.id)) list.push(s);
    list.sort((a, b) => a.startMs - b.startMs);
    this.persist();
  }
  async getSegments(meetingId: string) {
    return (this.db.segments[meetingId] ?? []).filter((s) => !s.superseded).map(({ superseded: _, ...s }) => ({ ...s }));
  }
  async updateSegment(meetingId: string, id: string, patch: Partial<Segment>) {
    const s = (this.db.segments[meetingId] ?? []).find((x) => x.id === id && !x.superseded);
    if (!s) return null;
    Object.assign(s, patch, { id: s.id });
    (this.db.segments[meetingId] ?? []).sort((a, b) => a.startMs - b.startMs);
    this.persist();
    const { superseded: _, ...out } = s;
    return { ...out };
  }
  async replaceSegments(meetingId: string, keepIds: Set<string>, added: Segment[]) {
    const list = (this.db.segments[meetingId] ??= []);
    for (const s of list) if (!s.superseded && !keepIds.has(s.id)) s.superseded = true;
    const seen = new Set(list.map((s) => s.id));
    for (const s of added) if (!seen.has(s.id)) list.push({ ...s });
    list.sort((a, b) => a.startMs - b.startMs);
    this.persist();
    return true;
  }

  async saveNotes(n: Notes) {
    this.db.notes[n.meetingId] = n;
    this.persist();
  }
  async getNotes(meetingId: string) {
    return this.db.notes[meetingId] ?? null;
  }

  async addHighlight(meetingId: string, h: Highlight) {
    (this.db.highlights[meetingId] ??= []).push(h);
    this.persist();
  }
  async getHighlights(meetingId: string) {
    return [...(this.db.highlights[meetingId] ?? [])];
  }

  async getSpeakerNames(meetingId: string) {
    return { ...(this.db.speakerNames[meetingId] ?? {}) };
  }
  async setSpeakerNames(meetingId: string, names: Record<string, string>) {
    this.db.speakerNames[meetingId] = names;
    this.persist();
  }

  async createShare(s: ShareLink) {
    this.db.shares[s.id] = s;
    this.persist();
  }
  async getShareByHash(tokenHash: string) {
    return Object.values(this.db.shares).find((s) => s.tokenHash === tokenHash) ?? null;
  }
  async getShare(id: string) {
    return this.db.shares[id] ?? null;
  }
  async revokeShare(id: string) {
    const s = this.db.shares[id];
    if (s) s.revokedAt = new Date().toISOString();
    this.persist();
  }
}
