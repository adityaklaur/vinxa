import { useCallback, useEffect, useRef, useState } from "react";
import { serverEventSchema } from "@/lib/contracts";
import { MockSession, DEMO_SCRIPT } from "@/lib/mock";
import { speakerIdFromLabel } from "@/lib/backend";
import type { ClientMessage, ServerEvent, SocketStatus } from "@/lib/types";

/**
 * useMeetingSocket — browser ↔ gateway WebSocket (blueprint section 05).
 *
 * Flow: fetch a short-lived single-use ticket from the API, open WSS,
 * send `start`, wait for `ready`, then stream binary PCM frames. The
 * gateway pushes JSON transcript/status events back.
 *
 * Backpressure: frames are dropped (and counted) once more than ~2 s of
 * PCM (64 KB) is buffered — the UI shows a degraded state instead of
 * buffering without limit. On an unexpected close during recording the
 * hook reports `failed`; the MVP does not pretend seamless recovery —
 * the user stops and starts a new recording (blueprint section 05).
 *
 * In demo mode (no backend configured) a MockSession emits events shaped
 * exactly like the real gateway, so the same code path runs end to end.
 */

const MAX_BUFFERED_BYTES = 64 * 1024; // ~2 s of 16 kHz mono PCM
const RECOVER_BUFFERED_BYTES = 16 * 1024;

export interface MeetingSocket {
  status: SocketStatus;
  droppedFrames: number;
  lastError: string | null;
  connect: (meetingId: string, ticket?: string) => void;
  sendFrame: (pcm: ArrayBuffer) => void;
  sendStop: (lastFrameSeq: number) => void;
  sendHighlight: (offsetMs: number, label?: string) => void;
  disconnect: () => void;
}

/** The API sends `speaker: "Speaker 2"` plus `speakerId: 1`; the UI uses the numeric id. */
function normalize(raw: Record<string, unknown>): unknown {
  if (raw.type === "transcript") {
    const id = typeof raw.speakerId === "number" ? raw.speakerId : speakerIdFromLabel(raw.speaker as string);
    return { ...raw, speaker: id };
  }
  if (raw.type === "notes.failed" && typeof raw.error === "string") return { ...raw, message: raw.error };
  return raw;
}

export interface UseMeetingSocketOptions {
  /** When true, use the simulated session instead of a real socket. */
  demoMode: boolean;
  wsUrl: string;
  onEvent: (event: ServerEvent) => void;
  /** Live audio-level (0–1) for the meter, in demo mode. */
  onLevel?: (level: number) => void;
}

export function useMeetingSocket({
  demoMode,
  wsUrl,
  onEvent,
  onLevel,
}: UseMeetingSocketOptions): MeetingSocket {
  const [status, setStatus] = useState<SocketStatus>("idle");
  const [droppedFrames, setDroppedFrames] = useState(0);
  const [lastError, setLastError] = useState<string | null>(null);

  const wsRef = useRef<WebSocket | null>(null);
  const mockRef = useRef<MockSession | null>(null);
  const seqRef = useRef(0);
  const onEventRef = useRef(onEvent);
  onEventRef.current = onEvent;
  const onLevelRef = useRef(onLevel);
  onLevelRef.current = onLevel;

  const disconnect = useCallback(() => {
    if (mockRef.current) {
      mockRef.current.destroy();
      mockRef.current = null;
    }
    if (wsRef.current) {
      try {
        wsRef.current.close();
      } catch {
        // Already closed.
      }
      wsRef.current = null;
    }
    setStatus((prev) => (prev === "idle" ? prev : "closed"));
  }, []);

  useEffect(() => disconnect, [disconnect]);

  const connect = useCallback(
    (meetingId: string, ticket?: string) => {
      setLastError(null);
      setDroppedFrames(0);
      seqRef.current = 0;
      setStatus("connecting");

      if (demoMode) {
        const session = new MockSession(
          DEMO_SCRIPT,
          (event) => onEventRef.current(event),
          (level) => onLevelRef.current?.(level),
        );
        mockRef.current = session;
        // Small delay so the UI visibly passes through "connecting".
        setTimeout(() => session.start(), 400);
        setStatus("live");
        return;
      }

      if (!ticket) {
        setStatus("failed");
        setLastError("No connection ticket. Please start the meeting again.");
        return;
      }
      const url = `${wsUrl}?ticket=${encodeURIComponent(ticket)}`; // e.g. ws://localhost:8080/ws?ticket=…
      const ws = new WebSocket(url);
      ws.binaryType = "arraybuffer";
      wsRef.current = ws;

      ws.onopen = () => {
        const start: ClientMessage = {
          type: "start",
          meetingId,
          codec: "linear16",
          sampleRate: 16000,
        };
        ws.send(JSON.stringify(start));
      };

      ws.onmessage = (event: MessageEvent) => {
        try {
          const parsed = serverEventSchema.parse(normalize(JSON.parse(String(event.data))));
          if (parsed.type === "ready") setStatus("live");
          onEventRef.current(parsed);
        } catch {
          // Ignore malformed gateway messages; the transcript state machine
          // only advances on validated events.
        }
      };

      ws.onerror = () => {
        setStatus("failed");
        setLastError("The live connection failed. Your finalized transcript is kept — stop and start a new recording to continue.");
      };

      ws.onclose = (event) => {
        wsRef.current = null;
        setStatus((prev) => {
          // A clean close after stop is expected; anything else is a failure.
          if (prev === "live" || prev === "connecting" || prev === "degraded") {
            if (!event.wasClean) {
              setLastError(
                "The live connection closed unexpectedly. Your finalized transcript is kept — stop and start a new recording to continue.",
              );
              return "failed";
            }
          }
          return prev === "closed" ? prev : "closed";
        });
      };
    },
    [demoMode, wsUrl],
  );

  const sendFrame = useCallback((pcm: ArrayBuffer) => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    if (ws.bufferedAmount > MAX_BUFFERED_BYTES) {
      // Backpressure: drop the frame and surface a degraded state.
      setDroppedFrames((n) => n + 1);
      setStatus((prev) => (prev === "live" ? "degraded" : prev));
      return;
    }
    if (ws.bufferedAmount < RECOVER_BUFFERED_BYTES) {
      setStatus((prev) => (prev === "degraded" ? "live" : prev));
    }
    ws.send(pcm);
    seqRef.current += 1;
  }, []);

  const sendStop = useCallback((lastFrameSeq: number) => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      const stop: ClientMessage = { type: "stop", lastFrameSeq };
      ws.send(JSON.stringify(stop));
    }
    if (mockRef.current) {
      mockRef.current.stop();
    }
  }, []);

  const sendHighlight = useCallback((offsetMs: number, label?: string) => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      const msg: ClientMessage = { type: "highlight", offsetMs: Math.round(offsetMs), label };
      ws.send(JSON.stringify(msg));
    }
  }, []);

  return { status, droppedFrames, lastError, connect, sendFrame, sendStop, sendHighlight, disconnect };
}
