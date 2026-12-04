import { VinxaRecorder } from "./recorder";
import type { SourceMode } from "@/lib/types";

/**
 * One capture session for the whole tab, kept outside React.
 *
 * Why: the browser only shows the tab-share picker (getDisplayMedia) inside a
 * user click. The Record click happens on the home page, but the socket opens
 * later on /meeting/[id]. So capture starts in the click and survives the
 * client-side navigation here; frames are buffered (up to ~5 s) until the
 * meeting page attaches a sink, then flushed in order.
 */

const MAX_BUFFERED_FRAMES = 50; // 50 × 100 ms = 5 s

interface Session {
  mode: SourceMode;
  recorder: VinxaRecorder;
  ready: Promise<void>;
  buffer: ArrayBuffer[];
  sink: ((pcm: ArrayBuffer) => void) | null;
  onLevel: ((level: number) => void) | null;
  onEnded: ((reason: string) => void) | null;
}

let current: Session | null = null;

/** Start capturing. MUST be called synchronously inside a click handler. */
export function beginCapture(mode: SourceMode): Promise<void> {
  void endCapture();
  const session: Session = {
    mode,
    recorder: null as unknown as VinxaRecorder,
    ready: Promise.resolve(),
    buffer: [],
    sink: null,
    onLevel: null,
    onEnded: null,
  };
  session.recorder = new VinxaRecorder({
    source: mode,
    workletUrl: "/worklets/pcm-worklet.js",
    onFrame: (pcm) => {
      if (session.sink) session.sink(pcm);
      else if (session.buffer.length < MAX_BUFFERED_FRAMES) session.buffer.push(pcm);
    },
    onLevel: (level) => session.onLevel?.(level),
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
  sink: (pcm: ArrayBuffer) => void,
  onLevel: (level: number) => void,
  onEnded: (reason: string) => void,
): void {
  for (const pcm of session.buffer.splice(0)) sink(pcm);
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

export function captureElapsedMs(): number {
  return current?.recorder.elapsedMs ?? 0;
}
