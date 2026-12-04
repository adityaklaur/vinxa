/**
 * Browser audio capture (blueprint §04). Framework-agnostic; keep it outside React state (use a ref).
 *
 *   const rec = new VinxaRecorder({ source: "tab+mic", onFrame, onLevel, onEnded });
 *   button.onclick = () => rec.start();   // MUST be called directly from a click handler
 */
import type { SourceMode } from "@/lib/types";
export type CaptureSource = SourceMode;

export class CaptureError extends Error {
  constructor(
    public code: "unsupported" | "permission_denied" | "no_tab_audio" | "no_microphone" | "cancelled" | "unknown",
    message: string,
  ) {
    super(message);
  }
}

export interface RecorderOptions {
  source: CaptureSource;
  /** URL of pcm-worklet.js. Default: /worklets/pcm-worklet.js */
  workletUrl?: string;
  micDeviceId?: string;
  onFrame: (pcm: ArrayBuffer, seq: number) => void;
  /** 0..1 RMS level, ~10×/s — drive the audio meter with it. */
  onLevel?: (level: number) => void;
  /** A source ended on its own (user clicked "Stop sharing", mic unplugged…). */
  onEnded?: (reason: string) => void;
}

export function captureSupport() {
  const md = typeof navigator !== "undefined" ? navigator.mediaDevices : undefined;
  return {
    mic: !!md?.getUserMedia,
    tab: !!md?.getDisplayMedia,
    worklet: typeof AudioWorkletNode !== "undefined",
    secureContext: typeof window !== "undefined" && window.isSecureContext,
  };
}

export class VinxaRecorder {
  private ctx: AudioContext | null = null;
  private node: AudioWorkletNode | null = null;
  private streams: MediaStream[] = [];
  private startedAt = 0;
  private stopped = false;

  constructor(private opts: RecorderOptions) {}

  /** Elapsed recording time in ms — use for highlight offsets and the timer. */
  get elapsedMs() {
    return this.startedAt ? performance.now() - this.startedAt : 0;
  }

  async start(): Promise<void> {
    const sup = captureSupport();
    if (!sup.secureContext) throw new CaptureError("unsupported", "Recording needs HTTPS (or localhost).");
    if (!sup.worklet) throw new CaptureError("unsupported", "This browser lacks AudioWorklet. Use desktop Chrome or Edge.");
    const { source } = this.opts;

    // 1. Ask for the tab FIRST and synchronously inside the click gesture (getDisplayMedia requires it).
    const tabP =
      source === "mic"
        ? null
        : navigator.mediaDevices.getDisplayMedia({
            video: true, // required by the API; never processed or sent
            audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } as MediaTrackConstraints,
            // Chrome/Edge hints: prefer tabs and include tab audio by default
            preferCurrentTab: false,
            selfBrowserSurface: "exclude",
            systemAudio: "include",
            surfaceSwitching: "exclude",
          } as DisplayMediaStreamOptions);
    // The AudioContext must also be created during the gesture.
    this.ctx = new AudioContext({ latencyHint: "interactive" });

    try {
      let tab: MediaStream | null = null;
      if (tabP) {
        try {
          tab = await tabP;
        } catch (e: any) {
          throw e?.name === "NotAllowedError"
            ? new CaptureError("cancelled", "Tab sharing was cancelled or blocked.")
            : new CaptureError("unknown", e?.message ?? "Could not share the tab.");
        }
        if (!tab.getAudioTracks().length) {
          tab.getTracks().forEach((t) => t.stop());
          throw new CaptureError(
            "no_tab_audio",
            'No tab audio. Pick a "Chrome tab" (not a window or screen) and tick "Also share tab audio".',
          );
        }
        tab.getVideoTracks().forEach((t) => t.stop()); // we only need audio
        this.streams.push(tab);
      }

      let mic: MediaStream | null = null;
      if (source !== "tab") {
        try {
          mic = await navigator.mediaDevices.getUserMedia({
            audio: {
              echoCancellation: true,
              noiseSuppression: true,
              autoGainControl: true,
              ...(this.opts.micDeviceId ? { deviceId: { exact: this.opts.micDeviceId } } : {}),
            },
            video: false,
          });
        } catch (e: any) {
          throw e?.name === "NotAllowedError"
            ? new CaptureError("permission_denied", "Microphone permission was denied. Allow it from the address bar and retry.")
            : new CaptureError("no_microphone", e?.message ?? "No microphone found.");
        }
        this.streams.push(mic);
      }

      // 2. Graph: sources → gain (0.5 each when mixing) → worklet → zero-gain sink → destination
      const ctx = this.ctx;
      if (ctx.state === "suspended") await ctx.resume();
      await ctx.audioWorklet.addModule(this.opts.workletUrl ?? "/worklets/pcm-worklet.js");
      const node = new AudioWorkletNode(ctx, "vinxa-pcm", { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1, channelCountMode: "explicit" });
      this.node = node;
      const mixGain = tab && mic ? 0.5 : 1;
      for (const s of [tab, mic]) {
        if (!s) continue;
        const src = ctx.createMediaStreamSource(new MediaStream(s.getAudioTracks()));
        const g = ctx.createGain();
        g.gain.value = mixGain;
        src.connect(g).connect(node);
      }
      const sink = ctx.createGain();
      sink.gain.value = 0;
      node.connect(sink).connect(ctx.destination);

      node.port.onmessage = (e) => {
        if (e.data?.type !== "frame" || this.stopped) return;
        this.opts.onFrame(e.data.pcm, e.data.seq);
        this.opts.onLevel?.(e.data.level);
      };

      // 3. Lifecycle: a source ending (e.g. "Stop sharing") ends the recording visibly.
      for (const s of this.streams)
        for (const t of s.getAudioTracks())
          t.addEventListener("ended", () => this.opts.onEnded?.(s === tab ? "tab_sharing_stopped" : "microphone_ended"));
      ctx.addEventListener("statechange", () => {
        if (ctx.state === "suspended" && !this.stopped) void ctx.resume().catch(() => this.opts.onEnded?.("audio_interrupted"));
      });

      this.startedAt = performance.now();
    } catch (e) {
      await this.cleanup();
      throw e;
    }
  }

  /** Flushes the last partial frame (so the last words are not lost), then releases everything. */
  async stop(): Promise<void> {
    if (this.node && !this.stopped) {
      const node = this.node;
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, 300);
        const prev = node.port.onmessage;
        node.port.onmessage = (e) => {
          prev?.call(node.port, e);
          if (e.data?.type === "flushed") {
            clearTimeout(t);
            resolve();
          }
        };
        node.port.postMessage({ type: "flush" });
      });
    }
    this.stopped = true;
    await this.cleanup();
  }

  private async cleanup() {
    this.node?.port.close();
    this.node?.disconnect();
    this.streams.forEach((s) => s.getTracks().forEach((t) => t.stop()));
    this.streams = [];
    if (this.ctx && this.ctx.state !== "closed") await this.ctx.close().catch(() => {});
    this.node = null;
    this.ctx = null;
  }
}
