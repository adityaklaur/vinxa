import { useCallback, useEffect, useState } from "react";
import { CaptureError, type SourceFrame } from "@/lib/audio/recorder";
import { attachCapture, beginCapture, endCapture, getCapture } from "@/lib/audio/captureSession";
import type { AudioSource, SourceMode } from "@/lib/types";

/**
 * useAudioCapture — browser audio capture (blueprint section 04).
 *
 * The audio lifecycle lives OUTSIDE React (src/lib/audio): MediaStreams,
 * AudioContext, AudioWorklet, channel routing, track cleanup. The page only
 * receives per-source PCM frames (100 ms, 16 kHz mono s16le, tagged mic/tab) and live levels.
 *
 * Capture normally starts in the home page's Record click (`beginCapture`),
 * because the tab-share picker needs a user gesture. `start()` here attaches
 * to that running capture; if there is none (page refreshed), it starts one,
 * which works for the microphone, while tab modes need the "Try again" click.
 *
 * - Microphone: echo cancellation + noise suppression ("voice", default) or raw.
 * - Shared tab: the stream MUST carry an audio track or capture is refused.
 * - Tab + mic: the two sources are NOT mixed. Each is captured, resampled and
 *   streamed separately (tagged frames), so the server can transcribe them on
 *   separate streams: your microphone is "You", the tab is diarized.
 * - Stop flushes the last partial frame so the final words are not lost.
 */

export type CaptureStatus = "idle" | "active" | "error";

export interface AudioCapture {
  status: CaptureStatus;
  level: number;
  /** Per-source level (0–1) — separate meters for mic and tab. */
  levels: Partial<Record<AudioSource, number>>;
  error: string | null;
  source: SourceMode | null;
  start: (
    mode: SourceMode,
    onFrame: (frame: SourceFrame) => void,
    onSourceEnded: () => void,
  ) => Promise<void>;
  stop: () => Promise<void>;
}

export function describeCaptureError(err: unknown, mode: SourceMode): string {
  if (err instanceof CaptureError) {
    switch (err.code) {
      case "no_tab_audio":
        return "That share has no audio. Pick a Chrome tab (not a window or the whole screen) and turn on “Also share tab audio”.";
      case "cancelled":
        return "Tab sharing was cancelled. Click Record again and choose the meeting tab.";
      case "permission_denied":
        return "Microphone permission was denied. Allow microphone access from the browser address bar, then try again.";
      case "no_microphone":
        return "No microphone was found. Connect a microphone and try again.";
      case "unsupported":
        return err.message;
    }
  }
  if (err instanceof DOMException) {
    if (err.name === "NotReadableError")
      return "The audio device is busy — another app may be using it. Close other recording apps and try again.";
    if (err.name === "InvalidStateError" && mode !== "mic")
      return "The browser needs a click to share a tab. Press “Try again”.";
  }
  return err instanceof Error ? err.message : "Audio capture could not start. Check the browser permissions and try again.";
}

export function useAudioCapture(): AudioCapture {
  const [status, setStatus] = useState<CaptureStatus>("idle");
  const [level, setLevel] = useState(0);
  const [levels, setLevels] = useState<Partial<Record<AudioSource, number>>>({});
  const [error, setError] = useState<string | null>(null);
  const [source, setSource] = useState<SourceMode | null>(null);

  // Release devices if the page unmounts mid-recording.
  useEffect(() => () => void endCapture(), []);

  const stop = useCallback(async () => {
    await endCapture();
    setLevel(0);
    setLevels({});
    setStatus("idle");
    setSource(null);
  }, []);

  const start = useCallback(
    async (mode: SourceMode, onFrame: (frame: SourceFrame) => void, onSourceEnded: () => void) => {
      setError(null);
      try {
        let session = getCapture(mode);
        if (!session) {
          await beginCapture(mode);
          session = getCapture(mode);
        } else {
          await session.ready;
        }
        if (!session) throw new Error("Audio capture could not start.");
        const latest: Partial<Record<AudioSource, number>> = {};
        attachCapture(
          session,
          onFrame,
          (l, source) => {
            latest[source] = l;
            setLevels({ ...latest });
            setLevel(Math.max(...Object.values(latest).map((v) => v ?? 0)));
          },
          () => onSourceEnded(),
        );
        setSource(mode);
        setStatus("active");
      } catch (err) {
        await endCapture();
        setStatus("error");
        setError(describeCaptureError(err, mode));
        throw new Error(describeCaptureError(err, mode));
      }
    },
    [],
  );

  return { status, level, levels, error, source, start, stop };
}
