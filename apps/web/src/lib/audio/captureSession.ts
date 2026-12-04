import { VinxaRecorder, type MicProcessing, type SourceFrame } from "./recorder";
import type { AudioSource, SourceMode } from "@/lib/types";

/**
 * One capture session for the whole tab, kept outside React.
 *
 * Why: the browser only shows the tab-share picker (getDisplayMedia) inside a
 * user click. The Record click happens on the home page, but the socket opens
 * later on /meeting/[id]. So capture starts in the click and survives the
 * client-side navigation here; frames are buffered until the meeting page
 * attaches a sink, then flushed in order.
 *
 * Sources are captured separately (mic and tab are never mixed): every frame
 * carries its source and a sequence number on the shared meeting clock.
 */

/** 150 frames × 100 ms = 15 s per source, bounded. Older frames are dropped and counted. */
const MAX_BUFFERED_FRAMES_PER_SOURCE = 150;

export interface CaptureStatsSnapshot {
  sampleRate: number;
  glitches: number;
  /** Frames dropped before the socket attached (buffer overflow). */
  droppedBeforeAttach: number;
}

interface Session {
  mode: SourceMode;
  recorder: VinxaRecorder;
  ready: Promise<void>;
  buffer: SourceFrame[];
  dropped: number;
  sink: ((frame: SourceFrame) => void) | null;
  onLevel: ((level: number, source: AudioSource) => void) | null;
  onEnded: ((reason: string) => void) | null;
  stats: { sampleRate: number; glitches: number };
}

let current: Session | null = null;

/** Start capturing. MUST be called synchronously inside a click handler. */
export function beginCapture(mode: SourceMode, micProcessing: MicProcessing = "voice"): Promise<void> {
  void endCapture();
  const session: Session = {
    mode,
    recorder: null as unknown as VinxaRecorder,
    ready: Promise.resolve(),
    buffer: [],
    dropped: 0,
    sink: null,
    onLevel: null,
    onEnded: null,
    stats: { sampleRate: 0, glitches: 0 },
  };
  session.recorder = new VinxaRecorder({
    source: mode,
    workletUrl: "/worklets/pcm-worklet.js",
    micProcessing,
    onSourceFrame: (frame) => {
      if (session.sink) return session.sink(frame);
      session.buffer.push(frame);
      const n = session.buffer.filter((f) => f.source === frame.source).length;
      if (n > MAX_BUFFERED_FRAMES_PER_SOURCE) {
        session.buffer.splice(session.buffer.findIndex((f) => f.source === frame.source), 1);
        session.dropped++;
      }
    },
    onLevel: (level, source) => session.onLevel?.(level, source),
    onStats: (s) => (session.stats = { sampleRate: s.sampleRate, glitches: s.glitches }),
    onEnded: (reason) => session.onEnded?.(reason),
  });
  current = session;
  session.ready = session.recorder.start().catch((err) => {
    if (current === session) current = null;
    throw err;
  });
  return session.ready;
}

/** The capture started by the last click, if it is still running with this mode. */
export function getCapture(mode: SourceMode): Session | null {
  return current && current.mode === mode ? current : null;
}

/** Route frames to the socket. Buffered frames are flushed first, in order. */
export function attachCapture(
  session: Session,
  sink: (frame: SourceFrame) => void,
  onLevel: (level: number, source: AudioSource) => void,
  onEnded: (reason: string) => void,
): void {
  for (const frame of session.buffer.splice(0)) sink(frame);
  session.sink = sink;
  session.onLevel = onLevel;
  session.onEnded = onEnded;
}

/** Stop capture. Flushes the last partial frame through the sink before releasing devices. */
export async function endCapture(): Promise<void> {
  const session = current;
  current = null;
  if (!session) return;
  try {
    await session.ready;
  } catch {
    return; // never started
  }
  await session.recorder.stop();
}

/** Wall-clock recording time (timer display). */
export function captureElapsedMs(): number {
  return current?.recorder.elapsedMs ?? 0;
}

/**
 * Captured audio time on the meeting clock (= transcript timestamps). Use for
 * highlight offsets so a highlight lines up with the words spoken at that moment.
 */
export function captureClockMs(): number {
  return current?.recorder.capturedMs ?? 0;
}

export function captureStats(): CaptureStatsSnapshot | null {
  return current ? { ...current.stats, droppedBeforeAttach: current.dropped } : null;
}

export function captureSources(): AudioSource[] {
  return current?.recorder.sources ?? [];
}
