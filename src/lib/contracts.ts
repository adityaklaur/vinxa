import { z } from "zod";

/**
 * Zod contracts shared between the frontend and the backend.
 * Every payload the app accepts from the API or the gateway is validated
 * against these schemas before it is rendered or stored.
 */

export const sourceModeSchema = z.enum(["mic", "tab", "tab+mic"]);

export const meetingStatusSchema = z.enum([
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

export const segmentSchema = z.object({
  id: z.string(),
  startMs: z.number().int().nonnegative(),
  endMs: z.number().int().nonnegative(),
  speaker: z.number().int().nullable(),
  text: z.string(),
});

export const notesItemSchema = z.object({
  text: z.string(),
  evidence: z.array(z.string()),
});

export const actionItemSchema = z.object({
  task: z.string(),
  owner: z.string().nullable(),
  dueDate: z.string().nullable(),
  evidence: z.array(z.string()),
});

export const meetingNotesSchema = z.object({
  summary: z.array(notesItemSchema),
  decisions: z.array(notesItemSchema),
  actionItems: z.array(actionItemSchema),
  openQuestions: z.array(z.string()),
});

export const meetingSchema = z.object({
  id: z.string(),
  title: z.string(),
  sourceMode: sourceModeSchema,
  status: meetingStatusSchema,
  startedAt: z.string(),
  endedAt: z.string().nullable(),
  transcriptVersion: z.number().int(),
  incomplete: z.boolean(),
  durationMs: z.number().int().nonnegative(),
});

export const meetingDetailSchema = meetingSchema.extend({
  segments: z.array(segmentSchema),
  notes: meetingNotesSchema.nullable(),
  notesStatus: z.enum(["none", "processing", "ready", "failed"]),
});

export const createMeetingRequestSchema = z.object({
  title: z.string().min(1).max(200),
  sourceMode: sourceModeSchema,
  consentConfirmed: z.literal(true),
});

export const createMeetingResponseSchema = z.object({
  meetingId: z.string(),
  status: meetingStatusSchema,
});

export const ticketResponseSchema = z.object({
  ticket: z.string(),
  wsUrl: z.string().optional(),
});

export const shareLinkSchema = z.object({
  id: z.string(),
  token: z.string(),
  url: z.string(),
  expiresAt: z.string().nullable(),
});

export const publicNotesSchema = z.object({
  title: z.string(),
  meetingDate: z.string(),
  notes: meetingNotesSchema,
});

/** Gateway → browser events (blueprint section 05). */
export const serverEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("ready") }),
  z.object({
    type: z.literal("transcript"),
    kind: z.enum(["interim", "final"]),
    segmentId: z.string(),
    startMs: z.number().int().nonnegative(),
    endMs: z.number().int().nonnegative(),
    speaker: z.number().int().nullable(),
    text: z.string(),
    revision: z.number().int().optional(),
  }),
  z.object({
    type: z.literal("status"),
    status: z.string(),
    message: z.string().optional(),
  }),
  z.object({
    type: z.literal("error"),
    message: z.string(),
    code: z.string().optional(),
  }),
  z.object({
    type: z.literal("stopped"),
    transcriptComplete: z.boolean(),
  }),
  z.object({ type: z.literal("notes.ready"), meetingId: z.string() }),
  z.object({
    type: z.literal("notes.failed"),
    meetingId: z.string(),
    message: z.string().optional(),
  }),
]);

/** Browser → gateway messages (blueprint section 05). */
export const clientMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("start"),
    meetingId: z.string(),
    codec: z.literal("linear16"),
    sampleRate: z.literal(16000),
  }),
  z.object({ type: z.literal("stop"), lastFrameSeq: z.number().int() }),
  z.object({ type: z.literal("highlight"), offsetMs: z.number().int(), label: z.string().optional() }),
]);
