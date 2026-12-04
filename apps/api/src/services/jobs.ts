import { repo } from "../store/index.ts";
import { generateNotes } from "./notes.ts";

const inFlight = new Map<string, Promise<boolean>>();

/**
 * Generate notes for the meeting's frozen transcript version. Idempotent per (meetingId, transcriptVersion):
 * concurrent callers share one LLM call. Returns true on success. Notes failure never erases the transcript.
 */
export function runNotesJob(meetingId: string, force = false): Promise<boolean> {
  const run = async () => {
    const meeting = await repo.getMeeting(meetingId);
    if (!meeting) return false;
    const existing = await repo.getNotes(meetingId);
    if (!force && existing?.status === "ready" && existing.transcriptVersion === meeting.transcriptVersion) return true;

    await repo.updateMeeting(meetingId, { status: "processing" });
    const [segs, names] = await Promise.all([repo.getSegments(meetingId), repo.getSpeakerNames(meetingId)]);
    const t0 = Date.now();
    try {
      const notes = await generateNotes(meeting, segs, names);
      await repo.saveNotes(notes);
      await repo.updateMeeting(meetingId, { status: "ready" });
      console.log(`[notes] ${meetingId} v${meeting.transcriptVersion} ${notes.generator ?? notes.status} in ${Date.now() - t0}ms`);
      return true;
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      console.error(`[notes] ${meetingId} failed: ${error}`);
      await repo.saveNotes({
        meetingId,
        transcriptVersion: meeting.transcriptVersion,
        status: "failed",
        error,
        summary: [],
        decisions: [],
        actionItems: [],
        openQuestions: [],
        evidenceIndex: {},
        updatedAt: new Date().toISOString(),
      });
      await repo.updateMeeting(meetingId, { status: "notes_failed" });
      return false;
    }
  };
  const key = meetingId;
  const existing = inFlight.get(key);
  if (existing) return existing;
  const p = run().finally(() => inFlight.delete(key));
  inFlight.set(key, p);
  return p;
}
