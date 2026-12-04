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
  /** Replace the vocabulary mid-stream (Deepgram `Configure`). Returns false if unsupported or not connected. */
  configure?(keyterms: string[]): boolean;
  onResult: (r: SttResult) => void;
  onError: (e: Error) => void;
  /** The provider connection ended. `unexpected` = not caused by finish()/abort(); the caller may reconnect. */
  onClose: (unexpected: boolean, detail: string) => void;
  /** Provider processing lag sample (ms): result arrival − when its last audio was sent. */
  onLag: (ms: number) => void;
}

export interface SttOptions {
  language: string; // "en" | "en-IN" | "hi" | "hinglish"
  keyterms: string[];
  diarize: boolean;
  /** Label used in logs only (never the meeting content). */
  tag?: string;
}
