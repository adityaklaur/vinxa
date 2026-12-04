import type { SttResult } from "../transcript.ts";

export interface SttStream {
  readonly provider: string;
  /** Resolves once the provider is ready to receive audio. */
  ready: Promise<void>;
  sendAudio(pcm: Buffer): void;
  /** Flush buffered audio, wait for the last final results, then close (bounded timeout). Returns true if drained cleanly. */
  finish(timeoutMs?: number): Promise<boolean>;
  /** Hard close without waiting. */
  abort(): void;
  onResult: (r: SttResult) => void;
  onError: (e: Error) => void;
}

export interface SttOptions {
  language: string; // "en" | "hi" | "multi" ...
}
