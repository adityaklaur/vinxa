import { useCallback, useRef, useState } from "react";
import type { MeetingStatus } from "@/lib/types";

/**
 * useMeetingStatus — the meeting state machine (blueprint section 09).
 *
 *   created → connecting → recording → stopping → processing
 *     → ready / notes_failed
 *   permission/network errors → failed or interrupted
 *
 * Invalid transitions are rejected (and logged in development) so the UI
 * can never show, for example, "recording" after the meeting is ready.
 * Notes failure does not erase the transcript — the meeting stays on the
 * `notes_failed` state with a Retry action.
 */

const ALLOWED: Record<MeetingStatus, MeetingStatus[]> = {
  created: ["connecting", "failed"],
  connecting: ["recording", "failed"],
  recording: ["stopping", "failed", "interrupted"],
  stopping: ["processing", "failed", "interrupted"],
  processing: ["ready", "notes_failed", "failed"],
  ready: [],
  notes_failed: ["processing", "failed"],
  failed: ["connecting"],
  interrupted: ["connecting"],
};

export interface MeetingStatusMachine {
  status: MeetingStatus;
  transition: (next: MeetingStatus) => void;
  reset: (status?: MeetingStatus) => void;
}

export function useMeetingStatus(
  initial: MeetingStatus = "created",
): MeetingStatusMachine {
  const [status, setStatus] = useState<MeetingStatus>(initial);
  const statusRef = useRef<MeetingStatus>(initial);

  const transition = useCallback((next: MeetingStatus): void => {
    const current = statusRef.current;
    if (current === next) return;
    if (ALLOWED[current].includes(next)) {
      statusRef.current = next;
      setStatus(next);
      return;
    }
    if (process.env.NODE_ENV === "development") {
      console.warn(`[vinxa] Ignored invalid meeting transition: ${current} → ${next}`);
    }
  }, []);

  const reset = useCallback((next: MeetingStatus = "created") => {
    statusRef.current = next;
    setStatus(next);
  }, []);

  return { status, transition, reset };
}
