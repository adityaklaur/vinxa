import { useCallback, useEffect, useRef, useState } from "react";
import { serverEventSchema } from "@/lib/contracts";
import { MockSession, DEMO_SCRIPT } from "@/lib/mock";
import { speakerIdFromLabel } from "@/lib/backend";
import { encodeFrame } from "@/lib/audio/frame";
import type { SourceFrame } from "@/lib/audio/recorder";
import type { AudioSource, ClientMessage, ServerEvent, SocketStatus, SourceDiagnostics } from "@/lib/types";

/**
 * useMeetingSocket — browser ↔ gateway WebSocket (blueprint section 05), protocol 2.
 *
 * Flow: fetch a short-lived single-use ticket from the API, open WSS, send
 * `start {protocol: 2, sources}`, wait for `ready`, then stream binary frames.
 * Each frame carries an 8-byte header (source + sequence number), so mic and
 * tab audio stay separate and the server can detect gaps and duplicates.
 *
 * Reliability:
 * - Frames stay in a BOUNDED per-source queue (30 s) until the server
 *   acknowledges them (`ack`, ~1/s). If the network is slower than real time
 *   frames wait in the queue instead of being dropped; only an outage longer
 *   than the queue evicts the oldest frames (counted in `droppedFrames`; the
 *   server fills the gap with silence so timestamps stay aligned).
 * - If the socket drops while recording, the hook reconnects with backoff
 *   using a resume ticket; the server replies `ready.resumeFrom` and the hook
 *   resends from exactly there — no duplicated and no silently lost audio.
 *   The server keeps the recording alive for WS_RESUME_GRACE_SEC (45 s).
 *
 * In demo mode (no backend configured) a MockSession emits events shaped
 * exactly like the real gateway, so the same code path runs end to end.
 */

const MAX_BUFFERED_BYTES = 64 * 1024; // socket send buffer high-water mark (~2 s of two-source PCM)
const MAX_QUEUED_PER_SOURCE = 300; // 30 s of audio per source
const RECONNECT_DELAYS = [250, 500, 1000, 2000, 4000, 8000, 8000, 8000, 8000]; // ≈ 39 s < 45 s server grace

export interface SocketStats {
  queued: number;
  unacked: number;
  reconnects: number;
}

export interface MeetingSocket {
  status: SocketStatus;
  droppedFrames: number;
  lastError: string | null;
  stats: SocketStats;
  diagnostics: Partial<Record<AudioSource, SourceDiagnostics>> | null;
  /** getTicket(resume) must return a fresh single-use ticket (resume=true after a drop). */
  connect: (meetingId: string, sources: AudioSource[], getTicket: (resume: boolean) => Promise<string>) => void;
  sendFrame: (frame: SourceFrame) => void;
  /** Waits (≤ 15 s) until every queued frame is sent, then asks the server to finalize. */
  sendStop: () => Promise<void>;
  sendHighlight: (offsetMs: number, label?: string) => void;
  sendDiagnostics: (d: Record<string, unknown>) => void;
  disconnect: () => void;
}

/**
 * Wire → view: the API sends `speaker: "Speaker 2"` plus `speakerId: 1`. The UI
 * keeps the label (it may be "You") and uses the id only as a colour key.
 */
function normalize(raw: Record<string, unknown>): unknown {
  if (raw.type === "transcript") {
    const id = typeof raw.speakerId === "number" ? raw.speakerId : speakerIdFromLabel(raw.speaker as string);
    return { ...raw, speaker: id, label: raw.speaker };
  }
  if (raw.type === "interim" && Array.isArray(raw.segments)) {
    return {
      type: "interim",
      source: raw.source,
      segments: (raw.segments as Record<string, unknown>[]).map((r) => ({
        segmentId: r.id,
        startMs: r.startMs,
        speaker: typeof r.speakerId === "number" ? r.speakerId : null,
        label: r.speaker,
        text: r.text,
        source: r.source,
        words: r.words,
      })),
    };
  }
  if (raw.type === "notes.failed" && typeof raw.error === "string") return { ...raw, message: raw.error };
  return raw;
}

interface QueuedFrame {
  source: AudioSource;
  seq: number;
  bytes: Uint8Array;
  sent: boolean;
}

export interface UseMeetingSocketOptions {
  /** When true, use the simulated session instead of a real socket. */
  demoMode: boolean;
  wsUrl: string;
  onEvent: (event: ServerEvent) => void;
  /** Live audio-level (0–1) for the meter, in demo mode. */
  onLevel?: (level: number) => void;
}

export function useMeetingSocket({ demoMode, wsUrl, onEvent, onLevel }: UseMeetingSocketOptions): MeetingSocket {
  const [status, setStatus] = useState<SocketStatus>("idle");
  const [droppedFrames, setDroppedFrames] = useState(0);
  const [lastError, setLastError] = useState<string | null>(null);
  const [stats, setStats] = useState<SocketStats>({ queued: 0, unacked: 0, reconnects: 0 });
  const [diagnostics, setDiagnostics] = useState<MeetingSocket["diagnostics"]>(null);

  const wsRef = useRef<WebSocket | null>(null);
  const mockRef = useRef<MockSession | null>(null);
  const queueRef = useRef<QueuedFrame[]>([]);
  const lastSeqRef = useRef(-1);
  const liveRef = useRef(false); // socket open AND `ready` received
  const closedByUsRef = useRef(false);
  const reconnectsRef = useRef(0);
  const droppedRef = useRef(0);
  const sessionRef = useRef<{ meetingId: string; sources: AudioSource[]; getTicket: (resume: boolean) => Promise<string> } | null>(null);
  const onEventRef = useRef(onEvent);
  onEventRef.current = onEvent;
  const onLevelRef = useRef(onLevel);
  onLevelRef.current = onLevel;

  const flush = useCallback(() => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN || !liveRef.current) return;
    for (const f of queueRef.current) {
      if (f.sent) continue;
      if (ws.bufferedAmount > MAX_BUFFERED_BYTES) break;
      ws.send(f.bytes);
      f.sent = true;
    }
  }, []);

  // Pump the queue and publish stats.
  useEffect(() => {
    const t = setInterval(() => {
      flush();
      let queued = 0;
      let unacked = 0;
      for (const f of queueRef.current) f.sent ? unacked++ : queued++;
      setStats((prev) =>
        prev.queued === queued && prev.unacked === unacked && prev.reconnects === reconnectsRef.current
          ? prev
          : { queued, unacked, reconnects: reconnectsRef.current },
      );
      setStatus((prev) => (prev === "live" && queued > 20 ? "degraded" : prev === "degraded" && queued <= 5 ? "live" : prev));
    }, 100);
    return () => clearInterval(t);
  }, [flush]);

  const disconnect = useCallback(() => {
    closedByUsRef.current = true;
    liveRef.current = false;
    if (mockRef.current) {
      mockRef.current.destroy();
      mockRef.current = null;
    }
    if (wsRef.current) {
      try {
        wsRef.current.close(1000);
      } catch {
        // Already closed.
      }
      wsRef.current = null;
    }
    setStatus((prev) => (prev === "idle" ? prev : "closed"));
  }, []);

  useEffect(() => disconnect, [disconnect]);

  const openSocket = useCallback(
    (resume: boolean): Promise<void> =>
      new Promise((resolve, reject) => {
        const session = sessionRef.current;
        if (!session) return reject(new Error("no session"));
        session
          .getTicket(resume)
          .then((ticket) => {
            const ws = new WebSocket(`${wsUrl}?ticket=${encodeURIComponent(ticket)}`);
            ws.binaryType = "arraybuffer";
            wsRef.current = ws;
            let settled = false;

            ws.onopen = () => {
              const start: ClientMessage = {
                type: "start",
                meetingId: session.meetingId,
                codec: "linear16",
                sampleRate: 16000,
                protocol: 2,
                sources: session.sources,
                ...(resume ? { resume: true } : {}),
              };
              ws.send(JSON.stringify(start));
            };

            ws.onmessage = (event: MessageEvent) => {
              if (typeof event.data !== "string") return;
              let parsed: ServerEvent;
              try {
                parsed = serverEventSchema.parse(normalize(JSON.parse(event.data))) as ServerEvent;
              } catch {
                return; // ignore malformed or unknown gateway messages
              }
              if (parsed.type === "ready") {
                // resend from exactly where the server is
                const from = parsed.resumeFrom ?? {};
                queueRef.current = queueRef.current.filter((f) => f.seq >= (from[f.source] ?? 0));
                for (const f of queueRef.current) f.sent = false;
                liveRef.current = true;
                setStatus("live");
                setLastError(null);
                flush();
                if (!settled) (settled = true), resolve();
                if (resume) return; // the page already handled the first `ready`
              }
              if (parsed.type === "ack") {
                const seq = parsed.seq;
                queueRef.current = queueRef.current.filter((f) => !(f.sent && f.seq <= (seq[f.source] ?? -1)));
                return;
              }
              if (parsed.type === "diagnostics") {
                setDiagnostics(parsed.sources);
                return;
              }
              onEventRef.current(parsed);
            };

            ws.onerror = () => {
              if (!settled) (settled = true), reject(new Error("connect failed"));
            };

            ws.onclose = () => {
              if (wsRef.current === ws) wsRef.current = null;
              liveRef.current = false;
              if (!settled) {
                settled = true;
                reject(new Error("closed before ready"));
                return;
              }
              if (closedByUsRef.current) {
                setStatus("closed");
                return;
              }
              void reconnect();
            };
          })
          .catch(reject);
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [wsUrl, flush],
  );

  const reconnect = useCallback(async () => {
    setStatus("reconnecting");
    setLastError("Connection lost — reconnecting. Audio is buffered and will be sent when it is back.");
    for (const delay of RECONNECT_DELAYS) {
      await new Promise((r) => setTimeout(r, delay));
      if (closedByUsRef.current) return;
      if (typeof navigator !== "undefined" && navigator.onLine === false) continue;
      try {
        await openSocket(true);
        reconnectsRef.current += 1;
        return;
      } catch (err) {
        if (err instanceof Error && /409|not_resumable/.test(err.message)) break;
      }
    }
    if (closedByUsRef.current) return;
    setStatus("failed");
    setLastError(
      "The live connection could not be restored. Your finalized transcript is kept — the server finalizes the recording on its own.",
    );
  }, [openSocket]);

  const connect = useCallback(
    (meetingId: string, sources: AudioSource[], getTicket: (resume: boolean) => Promise<string>) => {
      setLastError(null);
      setDroppedFrames(0);
      droppedRef.current = 0;
      queueRef.current = [];
      lastSeqRef.current = -1;
      closedByUsRef.current = false;
      reconnectsRef.current = 0;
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

      sessionRef.current = { meetingId, sources, getTicket };
      openSocket(false).catch((err: unknown) => {
        setStatus("failed");
        setLastError(err instanceof Error && err.message !== "connect failed" ? err.message : "Could not connect to the Vinxa server.");
      });
    },
    [demoMode, openSocket],
  );

  const sendFrame = useCallback(
    (frame: SourceFrame) => {
      const q = queueRef.current;
      q.push({ source: frame.source, seq: frame.seq, bytes: encodeFrame(frame.source, frame.seq, frame.pcm, frame.last), sent: false });
      lastSeqRef.current = Math.max(lastSeqRef.current, frame.seq);
      let n = 0;
      for (const f of q) if (f.source === frame.source) n++;
      if (n > MAX_QUEUED_PER_SOURCE) {
        q.splice(
          q.findIndex((f) => f.source === frame.source),
          1,
        );
        droppedRef.current += 1;
        setDroppedFrames(droppedRef.current);
      }
      flush();
    },
    [flush],
  );

  const sendStop = useCallback(async () => {
    if (mockRef.current) {
      mockRef.current.stop();
      return;
    }
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline && queueRef.current.some((f) => !f.sent)) {
      flush();
      await new Promise((r) => setTimeout(r, 50));
    }
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      const stop: ClientMessage = { type: "stop", lastFrameSeq: Math.max(lastSeqRef.current, 0) };
      ws.send(JSON.stringify(stop));
    }
  }, [flush]);

  const sendHighlight = useCallback((offsetMs: number, label?: string) => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      const msg: ClientMessage = { type: "highlight", offsetMs: Math.round(offsetMs), label };
      ws.send(JSON.stringify(msg));
    }
  }, []);

  /** Capture-side health (levels, counts) — never audio or text. */
  const sendDiagnostics = useCallback((d: Record<string, unknown>) => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN && liveRef.current)
      ws.send(JSON.stringify({ type: "client.diagnostics", droppedFrames: droppedRef.current, ...d }));
  }, []);

  return { status, droppedFrames, lastError, stats, diagnostics, connect, sendFrame, sendStop, sendHighlight, sendDiagnostics, disconnect };
}
