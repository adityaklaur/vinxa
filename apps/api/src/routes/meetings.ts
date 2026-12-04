import crypto from "node:crypto";
import { Router } from "express";
import { z } from "zod";
import {
  CreateMeetingRequest,
  SegmentCorrection,
  SPEAKER_LABEL_RE,
  Vocabulary,
  type Meeting,
  type MeetingDetail,
  type Segment,
  type TicketResponse,
} from "@vinxa/contracts";
import { config } from "../config.ts";
import { issueTicket, ownedMeeting, requireOwner } from "../auth.ts";
import { repo } from "../store/index.ts";
import { runNotesJob } from "../services/jobs.ts";
import { createShareLink } from "../services/share.ts";
import { notesToMarkdown } from "../services/markdown.ts";
import { exportActions } from "../services/webhook.ts";
import { normalizeLanguage } from "../services/stt/deepgramConfig.ts";
import { deleteRetainedAudio } from "../services/retention.ts";
import { runRefinement } from "../services/refine.ts";
import { canResume } from "../ws/gateway.ts";

export const meetings = Router();
meetings.use(requireOwner);

// POST /api/meetings  {title, sourceMode, consentConfirmed:true, language?, vocabulary?, localSpeakerMode?, refinement?}
meetings.post("/", async (req, res) => {
  const body = CreateMeetingRequest.safeParse(req.body);
  if (!body.success)
    return res.status(400).json({ error: "invalid_request", detail: body.error.issues.map((i) => i.message) });
  const r = body.data.refinement;
  if (r?.enabled && !r.retainAudioConsent)
    return res.status(400).json({ error: "invalid_request", detail: ["refinement needs retainAudioConsent: true (audio is kept until refinement finishes)"] });
  const refine = !!r?.enabled && config.refinementEnabled && !!config.deepgramKey;
  const m: Meeting = {
    id: crypto.randomUUID(),
    ownerId: req.ownerId!,
    title: body.data.title,
    sourceMode: body.data.sourceMode,
    language: normalizeLanguage(body.data.language, config.defaultLanguage),
    vocabulary: body.data.vocabulary ?? [],
    ...(body.data.sourceMode === "tab+mic" ? { localSpeakerMode: body.data.localSpeakerMode ?? "single" } : {}),
    refinement: refine
      ? { status: "pending", audioExpiresAt: new Date(Date.now() + config.audioRetentionHours * 3600_000).toISOString() }
      : { status: "disabled" },
    status: "created",
    startedAt: null,
    endedAt: null,
    transcriptVersion: 0,
    incomplete: false,
    createdAt: new Date().toISOString(),
  };
  await repo.createMeeting(m);
  res.status(201).json({ meetingId: m.id, status: m.status, meeting: m });
});

// GET /api/meetings?limit=&offset=
meetings.get("/", async (req, res) => {
  const limit = Math.min(Number(req.query.limit ?? 20) || 20, 100);
  const offset = Math.max(Number(req.query.offset ?? 0) || 0, 0);
  res.json({ meetings: await repo.listMeetings(req.ownerId!, limit, offset) });
});

// GET /api/meetings/:id — state, finalized segments, latest notes (poll this after a refresh)
meetings.get("/:id", async (req, res) => {
  const m = await ownedMeeting(req, res);
  if (!m) return;
  const [segments, notes, highlights, speakerNames] = await Promise.all([
    repo.getSegments(m.id),
    repo.getNotes(m.id),
    repo.getHighlights(m.id),
    repo.getSpeakerNames(m.id),
  ]);
  const out: MeetingDetail = { meeting: m, segments, notes, highlights, speakerNames };
  res.json(out);
});

// DELETE /api/meetings/:id — cascade delete
meetings.delete("/:id", async (req, res) => {
  const m = await ownedMeeting(req, res);
  if (!m) return;
  deleteRetainedAudio(m.id);
  await repo.deleteMeeting(m.id);
  res.status(204).end();
});

// POST /api/meetings/:id/ticket  {resume?: true} — 60 s single-use WebSocket ticket
// resume: re-attach to a live recording whose connection dropped (allowed while the server still holds it).
meetings.post("/:id/ticket", async (req, res) => {
  const m = await ownedMeeting(req, res);
  if (!m) return;
  const resume = req.body?.resume === true;
  if (resume ? !canResume(m.id, req.ownerId!) : !["created", "failed", "interrupted"].includes(m.status))
    return res.status(409).json({ error: resume ? "not_resumable" : "bad_state", status: m.status });
  const ticket = issueTicket(m.id, req.ownerId!);
  const out: TicketResponse = { ticket, wsUrl: `${config.publicWsUrl}?ticket=${ticket}`, expiresInSec: 60 };
  res.json(out);
});

// POST /api/meetings/:id/notes/retry
meetings.post("/:id/notes/retry", async (req, res) => {
  const m = await ownedMeeting(req, res);
  if (!m) return;
  if (["created", "connecting", "recording", "stopping"].includes(m.status))
    return res.status(409).json({ error: "bad_state", status: m.status });
  const ok = await runNotesJob(m.id, true);
  res.status(ok ? 200 : 502).json({ ok, notes: await repo.getNotes(m.id) });
});

// POST /api/meetings/:id/share  {ttlDays?: number|null}
meetings.post("/:id/share", async (req, res) => {
  const m = await ownedMeeting(req, res);
  if (!m) return;
  const notes = await repo.getNotes(m.id);
  if (!notes || (notes.status !== "ready" && notes.status !== "empty"))
    return res.status(409).json({ error: "notes_not_ready" });
  const ttl = z.object({ ttlDays: z.number().int().min(1).max(365).nullable().optional() }).safeParse(req.body ?? {});
  const share = await createShareLink(m.id, ttl.success ? (ttl.data.ttlDays ?? 30) : 30);
  res.status(201).json({ ...share, absoluteUrl: `${config.publicWebUrl}${share.url}` });
});

// DELETE /api/meetings/:id/share/:linkId — revoke
meetings.delete("/:id/share/:linkId", async (req, res) => {
  const m = await ownedMeeting(req, res);
  if (!m) return;
  const link = await repo.getShare(String(req.params.linkId));
  if (!link || link.meetingId !== m.id) return res.status(404).json({ error: "not_found" });
  await repo.revokeShare(link.id);
  res.status(204).end();
});

// PUT /api/meetings/:id/speakers  {names: {"Speaker 1": "Asha"}}  (P1 rename; original IDs unchanged)
meetings.put("/:id/speakers", async (req, res) => {
  const m = await ownedMeeting(req, res);
  if (!m) return;
  const body = z
    .object({ names: z.record(z.string().regex(SPEAKER_LABEL_RE), z.string().trim().max(60)) })
    .safeParse(req.body);
  if (!body.success) return res.status(400).json({ error: "invalid_request" });
  const names = Object.fromEntries(Object.entries(body.data.names).filter(([, v]) => v));
  await repo.setSpeakerNames(m.id, names);
  res.json({ speakerNames: names });
});

// PATCH /api/meetings/:id/segments/:segId  {text?, speaker?} — user correction (persisted; used by notes).
// speaker: an existing label ("Speaker 2", "You", "Unknown") or a new "Speaker N". Corrected segments are locked:
// post-meeting refinement never overwrites them. Notes are marked stale (transcriptVersion bump); regenerate them
// with POST /notes/retry.
meetings.patch("/:id/segments/:segId", async (req, res) => {
  const m = await ownedMeeting(req, res);
  if (!m) return;
  if (["connecting", "recording", "stopping"].includes(m.status)) return res.status(409).json({ error: "bad_state", status: m.status });
  const body = SegmentCorrection.safeParse(req.body);
  if (!body.success) return res.status(400).json({ error: "invalid_request", detail: body.error.issues.map((i) => i.message) });
  const segs = await repo.getSegments(m.id);
  const seg = segs.find((s) => s.id === String(req.params.segId));
  if (!seg) return res.status(404).json({ error: "not_found" });
  const patch: Partial<Segment> = { edited: true };
  if (body.data.text !== undefined && body.data.text !== seg.text) {
    patch.text = body.data.text;
    patch.originalText = seg.originalText ?? seg.text;
    patch.words = undefined; // word timings no longer match the corrected text
    patch.confidence = null;
  }
  if (body.data.speaker !== undefined && body.data.speaker !== seg.speaker) {
    if (!SPEAKER_LABEL_RE.test(body.data.speaker)) return res.status(400).json({ error: "invalid_speaker", detail: ["use an existing label or 'Speaker N'"] });
    const existing = segs.find((s) => s.speaker === body.data.speaker);
    const maxId = Math.max(-1, ...segs.map((s) => s.speakerId ?? -1));
    patch.speaker = body.data.speaker;
    patch.speakerId = body.data.speaker === "Unknown" ? null : (existing?.speakerId ?? maxId + 1);
    patch.speakerUncertain = false; // a human decided
    patch.speakerKey = `user:${body.data.speaker}`;
  }
  const updated = await repo.updateSegment(m.id, seg.id, patch);
  await repo.updateMeeting(m.id, { transcriptVersion: m.transcriptVersion + 1 });
  res.json({ segment: updated, transcriptVersion: m.transcriptVersion + 1, notesStale: true });
});

// PUT /api/meetings/:id/vocabulary  {terms: string[]} — stored with the meeting; used for refinement and future
// recordings. While recording, the client sends {type:"vocabulary"} over the WebSocket instead (applied live).
meetings.put("/:id/vocabulary", async (req, res) => {
  const m = await ownedMeeting(req, res);
  if (!m) return;
  const body = z.object({ terms: Vocabulary }).safeParse(req.body);
  if (!body.success) return res.status(400).json({ error: "invalid_request", detail: body.error.issues.map((i) => i.message) });
  await repo.updateMeeting(m.id, { vocabulary: body.data.terms });
  res.json({ vocabulary: body.data.terms });
});

// POST /api/meetings/:id/refine — retry a failed refinement (only while the retained audio still exists).
meetings.post("/:id/refine", async (req, res) => {
  const m = await ownedMeeting(req, res);
  if (!m) return;
  if (!m.refinement || m.refinement.status === "disabled") return res.status(409).json({ error: "refinement_not_enabled" });
  if (["running", "done"].includes(m.refinement.status)) return res.status(409).json({ error: "bad_state", refinement: m.refinement.status });
  if (["created", "connecting", "recording", "stopping"].includes(m.status)) return res.status(409).json({ error: "bad_state", status: m.status });
  await repo.updateMeeting(m.id, { refinement: { ...m.refinement, status: "pending", error: null } });
  const ok = await runRefinement(m.id);
  res.status(ok ? 200 : 502).json({ ok, meeting: await repo.getMeeting(m.id) });
});

// POST /api/meetings/:id/highlights  {offsetMs, label?}  (also available over the WebSocket while recording)
meetings.post("/:id/highlights", async (req, res) => {
  const m = await ownedMeeting(req, res);
  if (!m) return;
  const body = z.object({ offsetMs: z.number().int().min(0), label: z.string().max(120).optional() }).safeParse(req.body);
  if (!body.success) return res.status(400).json({ error: "invalid_request" });
  const h = { id: crypto.randomUUID(), offsetMs: body.data.offsetMs, label: body.data.label ?? null, createdAt: new Date().toISOString() };
  await repo.addHighlight(m.id, h);
  res.status(201).json(h);
});

// GET /api/meetings/:id/markdown — "Copy notes"
meetings.get("/:id/markdown", async (req, res) => {
  const m = await ownedMeeting(req, res);
  if (!m) return;
  const [notes, names] = await Promise.all([repo.getNotes(m.id), repo.getSpeakerNames(m.id)]);
  if (!notes) return res.status(409).json({ error: "notes_not_ready" });
  res.type("text/markdown").send(notesToMarkdown(m, notes, names));
});

// POST /api/meetings/:id/actions/export  {indexes?: number[]}  (stretch: Jira / Azure DevOps via webhook)
meetings.post("/:id/actions/export", async (req, res) => {
  const m = await ownedMeeting(req, res);
  if (!m) return;
  if (!config.actionWebhookUrl) return res.status(501).json({ error: "webhook_not_configured" });
  const notes = await repo.getNotes(m.id);
  if (!notes || notes.status !== "ready") return res.status(409).json({ error: "notes_not_ready" });
  const body = z.object({ indexes: z.array(z.number().int().min(0)).optional() }).safeParse(req.body ?? {});
  const picked = body.success && body.data.indexes ? body.data.indexes.map((i) => notes.actionItems[i]).filter(Boolean) : notes.actionItems;
  const names = await repo.getSpeakerNames(m.id);
  const result = await exportActions(m, picked, names);
  res.status(result.ok ? 200 : 502).json(result);
});
