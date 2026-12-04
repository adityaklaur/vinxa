import crypto from "node:crypto";
import type { PublicNotes, ShareResponse } from "@vinxa/contracts";
import { repo } from "../store/index.ts";

export const hashToken = (t: string) => crypto.createHash("sha256").update(t).digest("hex");

/** 32 random bytes → URL-safe token. Only the SHA-256 is stored; the raw token is returned once. */
export async function createShareLink(meetingId: string, ttlDays: number | null): Promise<ShareResponse> {
  const token = crypto.randomBytes(32).toString("base64url");
  const id = crypto.randomUUID();
  const expiresAt = ttlDays ? new Date(Date.now() + ttlDays * 86_400_000).toISOString() : null;
  await repo.createShare({
    id,
    meetingId,
    tokenHash: hashToken(token),
    expiresAt,
    revokedAt: null,
    createdAt: new Date().toISOString(),
  });
  return { linkId: id, token, url: `/s/${token}`, expiresAt };
}

/** Public projection: title, times and notes only. No transcript, owner or meeting id. */
export async function resolvePublicNotes(token: string): Promise<PublicNotes | null> {
  if (!/^[A-Za-z0-9_-]{20,100}$/.test(token)) return null;
  const link = await repo.getShareByHash(hashToken(token));
  if (!link || link.revokedAt || (link.expiresAt && link.expiresAt < new Date().toISOString())) return null;
  const [meeting, notes] = await Promise.all([repo.getMeeting(link.meetingId), repo.getNotes(link.meetingId)]);
  if (!meeting || !notes || (notes.status !== "ready" && notes.status !== "empty")) return null;
  const names = await repo.getSpeakerNames(meeting.id);
  const rename = (s: string | null) => (s && names[s]) || s;
  return {
    title: meeting.title,
    startedAt: meeting.startedAt,
    endedAt: meeting.endedAt,
    durationMs:
      meeting.startedAt && meeting.endedAt ? Date.parse(meeting.endedAt) - Date.parse(meeting.startedAt) : null,
    summary: notes.summary,
    decisions: notes.decisions,
    actionItems: notes.actionItems.map((a) => ({ ...a, owner: rename(a.owner) })),
    openQuestions: notes.openQuestions,
    evidenceIndex: Object.fromEntries(
      Object.entries(notes.evidenceIndex).map(([k, v]) => [k, { ...v, speaker: rename(v.speaker) ?? v.speaker }]),
    ),
  };
}
