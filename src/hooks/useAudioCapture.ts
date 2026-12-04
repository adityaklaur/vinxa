import { useCallback, useEffect, useState } from "react";
import { CaptureError } from "@/lib/audio/recorder";
import { attachCapture, beginCapture, endCapture, getCapture } from "@/lib/audio/captureSession";
import type { SourceMode } from "@/lib/types";

/**
 * useAudioCapture — browser audio capture (blueprint section 04).
 *
 * The audio lifecycle lives OUTSIDE React (src/lib/audio): MediaStreams,
 * AudioContext, AudioWorklet, gain/mix nodes, track cleanup. The page only
 * receives PCM frames (100 ms, 16 kHz mono s16le) and a live level.
 *
 * Capture normally starts in the home page's Record click (`beginCapture`),
 * because the tab-share picker needs a user gesture. `start()` here attaches
 * to that running capture; if there is none (page refreshed), it starts one,
 * which works for the microphone, while tab modes need the "Try again" click.
 *
 * - Microphone: echo cancellation + noise suppression.
 * - Shared tab: the stream MUST carry an audio track or capture is refused.
 * - Tab + mic: both sources mixed through 0.5 gain nodes so the sum cannot clip.
 * - Stop flushes the last partial frame so the final words are not lost.
 */

export type CaptureStatus = "idle" | "active" | "error";

export interface AudioCapture {
  status: CaptureStatus;
  level: number;
  error: string | null;
  source: SourceMode | null;
  start: (
    mode: SourceMode,
    onFrame: (pcm: ArrayBuffer) => void,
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
  const [error, setError] = useState<string | null>(null);
  const [source, setSource] = useState<SourceMode | null>(null);

  // Release devices if the page unmounts mid-recording.
  useEffect(() => () => void endCapture(), []);

  const stop = useCallback(async () => {
    await endCapture();
    setLevel(0);
    setStatus("idle");
    setSource(null);
  }, []);

  const start = useCallback(
    async (mode: SourceMode, onFrame: (pcm: ArrayBuffer) => void, onSourceEnded: () => void) => {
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
        attachCapture(session, onFrame, setLevel, () => onSourceEnded());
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

  return { status, level, error, source, start, stop };
}
