// Synced from vinxa/packages/audio-kit/src/recorder.ts — keep the two in step (scripts/sync-frontend.mjs).
/**
 * Browser audio capture (blueprint §04). Framework-agnostic; keep it outside React state (use a ref).
 *
 *   const rec = new VinxaRecorder({ source: "tab+mic", onSourceFrame, onLevel, onEnded });
 *   button.onclick = () => rec.start();   // MUST be called directly from a click handler
 *
 * Sources are NEVER mixed. The microphone and the shared tab are wired into separate channels of one
 * AudioWorklet (ChannelMerger: ch0 = mic, ch1 = tab); the worklet resamples each to 16 kHz independently and
 * emits per-source 100 ms frames that share one sequence clock (seq k = meeting time [k·100, (k+1)·100) ms).
 * The server transcribes each source on its own stream, so the local user ("You") is identified by the audio
 * source rather than guessed by diarization, and remote talkers are diarized on clean tab audio.
 */
import type { AudioSource, SourceMode } from "@/lib/types";

export type CaptureSource = SourceMode;

/**
 * Microphone processing (getUserMedia constraints).
 *  - "voice" (default): echo cancellation + noise suppression + auto gain — browser defaults for calls. Echo
 *    cancellation matters in tab+mic mode with speakers: without it the remote audio leaks into the mic.
 *  - "raw": everything off. Best fidelity for a headset or a quiet room; recognisers are trained on
 *    unprocessed speech and aggressive noise suppression can clip word onsets. Not suitable with speakers.
 * The applied settings are reported in `onStats` (track.getSettings()) because browsers may ignore requests.
 */
export type MicProcessing = "voice" | "raw";

export const sourcesFor = (mode: CaptureSource): AudioSource[] => (mode === "mic" ? ["mic"] : mode === "tab" ? ["tab"] : ["mic", "tab"]);

export interface SourceFrame {
  source: AudioSource;
  seq: number;
  /** 16 kHz mono s16le, 1600 samples (fewer for the final flushed frame). */
  pcm: ArrayBuffer;
  rms: number;
  peak: number;
  clipped: number;
  last: boolean;
}

export interface CaptureStats {
  sampleRate: number;
  /** Audio-thread dropouts observed in the worklet (render quanta that never ran). */
  glitches: number;
  glitchFrames: number;
  mic?: { settings: MediaTrackSettings; label: string };
  tab?: { settings: MediaTrackSettings; label: string };
}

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
  micProcessing?: MicProcessing;
  /** Per-source frames (protocol 2). */
  onSourceFrame?: (f: SourceFrame) => void;
  /**
   * Legacy single-stream callback (protocol 1): receives ONE source only — the mic, or the tab in tab-only
   * mode. Kept for backward compatibility; tab+mic with protocol 1 would lose the tab, so use onSourceFrame.
   */
  onFrame?: (pcm: ArrayBuffer, seq: number) => void;
  /** 0..1 level, ~10×/s per source — drive the audio meters with it. */
  onLevel?: (level: number, source: AudioSource) => void;
  onStats?: (s: CaptureStats) => void;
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
  private captured = 0;
  private stats: CaptureStats = { sampleRate: 0, glitches: 0, glitchFrames: 0 };
  readonly sources: AudioSource[];

  constructor(private opts: RecorderOptions) {
    this.sources = sourcesFor(opts.source);
  }

  /** Elapsed wall-clock recording time in ms — use for the timer. */
  get elapsedMs() {
    return this.startedAt ? performance.now() - this.startedAt : 0;
  }

  /**
   * Captured audio time in ms on the MEETING clock (frames produced × 100 ms). Use this for highlight offsets:
   * it is the same clock as transcript timestamps, unlike wall-clock time (which drifts from it when the audio
   * thread stalls or the page is throttled).
   */
  get capturedMs() {
    return this.captured * 100;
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
        const voice = (this.opts.micProcessing ?? "voice") === "voice";
        try {
          mic = await navigator.mediaDevices.getUserMedia({
            audio: {
              echoCancellation: voice,
              noiseSuppression: voice,
              autoGainControl: voice,
              channelCount: 1,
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

      // 2. Graph: mic → merger ch0, tab → merger ch1 → worklet (2 discrete channels) → zero-gain sink → destination.
      //    Each merger input downmixes its source to mono ("speakers" rules: stereo tab audio → (L+R)/2).
      //    No gain staging: each source keeps its full level (the old graph mixed both at 0.5 into one channel).
      const ctx = this.ctx;
      if (ctx.state === "suspended") await ctx.resume();
      await ctx.audioWorklet.addModule(this.opts.workletUrl ?? "/worklets/pcm-worklet.js");
      const node = new AudioWorkletNode(ctx, "vinxa-pcm", {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        channelCount: 2,
        channelCountMode: "explicit",
        channelInterpretation: "discrete",
        processorOptions: { sources: this.sources },
      });
      this.node = node;
      const merger = ctx.createChannelMerger(2);
      if (mic) ctx.createMediaStreamSource(new MediaStream(mic.getAudioTracks())).connect(merger, 0, 0);
      if (tab) ctx.createMediaStreamSource(new MediaStream(tab.getAudioTracks())).connect(merger, 0, 1);
      merger.connect(node);
      const sink = ctx.createGain();
      sink.gain.value = 0;
      node.connect(sink).connect(ctx.destination);

      const legacySource: AudioSource = this.sources[0];
      node.port.onmessage = (e) => {
        const d = e.data;
        if (d?.type === "stats") {
          this.stats = { ...this.stats, sampleRate: d.sampleRate, glitches: d.glitches, glitchFrames: d.glitchFrames };
          return this.opts.onStats?.(this.stats);
        }
        if (d?.type !== "frame" || this.stopped) return;
        if (d.source === this.sources[0]) this.captured = d.seq + 1;
        this.opts.onSourceFrame?.({ source: d.source, seq: d.seq, pcm: d.pcm, rms: d.rms, peak: d.peak, clipped: d.clipped, last: !!d.last });
        if (this.opts.onFrame && d.source === legacySource) this.opts.onFrame(d.pcm, d.seq);
        this.opts.onLevel?.(d.level, d.source);
      };
      const describe = (s: MediaStream | null) => {
        const t = s?.getAudioTracks()[0];
        return t ? { settings: t.getSettings(), label: t.label } : undefined;
      };
      this.stats = { ...this.stats, sampleRate: ctx.sampleRate, mic: describe(mic), tab: describe(tab) };
      this.opts.onStats?.(this.stats);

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
