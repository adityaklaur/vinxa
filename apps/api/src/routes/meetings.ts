import crypto from "node:crypto";
import { Router } from "express";
import { z } from "zod";
import { CreateMeetingRequest, type Meeting, type MeetingDetail, type TicketResponse } from "@vinxa/contracts";
import { config } from "../config.ts";
import { issueTicket, ownedMeeting, requireOwner } from "../auth.ts";
import { repo } from "../store/index.ts";
import { runNotesJob } from "../services/jobs.ts";
import { createShareLink } from "../services/share.ts";
import { notesToMarkdown } from "../services/markdown.ts";
import { exportActions } from "../services/webhook.ts";

export const meetings = Router();
meetings.use(requireOwner);

// POST /api/meetings  {title, sourceMode, consentConfirmed:true, language?}
meetings.post("/", async (req, res) => {
  const body = CreateMeetingRequest.safeParse(req.body);
  if (!body.success)
    return res.status(400).json({ error: "invalid_request", detail: body.error.issues.map((i) => i.message) });
  const m: Meeting = {
    id: crypto.randomUUID(),
    ownerId: req.ownerId!,
    title: body.data.title,
    sourceMode: body.data.sourceMode,
    language: body.data.language ?? "en",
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
  await repo.deleteMeeting(m.id);
  res.status(204).end();
});

// POST /api/meetings/:id/ticket — 60 s single-use WebSocket ticket
meetings.post("/:id/ticket", async (req, res) => {
  const m = await ownedMeeting(req, res);
  if (!m) return;
  if (!["created", "failed", "interrupted"].includes(m.status))
    return res.status(409).json({ error: "bad_state", status: m.status });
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
    .object({ names: z.record(z.string().regex(/^(Speaker \d+|Unknown)$/), z.string().trim().max(60)) })
    .safeParse(req.body);
  if (!body.success) return res.status(400).json({ error: "invalid_request" });
  const names = Object.fromEntries(Object.entries(body.data.names).filter(([, v]) => v));
  await repo.setSpeakerNames(m.id, names);
  res.json({ speakerNames: names });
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
