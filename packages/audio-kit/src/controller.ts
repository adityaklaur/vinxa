/**
 * One object that runs a whole recording: create meeting → capture → stream → stop → notes.
 * UI only needs to call start()/stop()/highlight() and render `snapshot` on every change.
 */
import type { MeetingStatus, SourceMode } from "@vinxa/contracts";
import { VinxaRecorder, CaptureError } from "./recorder.ts";
import { VinxaApi, VinxaSocket } from "./session.ts";
import { TranscriptState, type TranscriptLine } from "./transcript.ts";

export interface RecordingSnapshot {
  phase: "idle" | "starting" | "recording" | "stopping" | "processing" | "ready" | "notes_failed" | "error";
  meetingId: string | null;
  status: MeetingStatus | null;
  sttProvider: string | null;
  lines: TranscriptLine[];
  finalCount: number;
  level: number;
  elapsedMs: number;
  error: { code: string; message: string } | null;
  framesDropped: number;
  /** Measured interim arrival rate is NOT speech latency — see README "Latency". */
  connection: "idle" | "live" | "degraded" | "closed";
}

export interface StartOptions {
  title: string;
  source: SourceMode;
  consentConfirmed: true;
  language?: string;
  micDeviceId?: string;
}

export class VinxaRecording {
  private recorder: VinxaRecorder | null = null;
  private socket: VinxaSocket | null = null;
  private transcript = new TranscriptState();
  private tick: ReturnType<typeof setInterval> | null = null;
  private listeners = new Set<(s: RecordingSnapshot) => void>();
  snapshot: RecordingSnapshot = initial();

  constructor(
    private api: VinxaApi,
    private workletUrl = "/worklets/pcm-worklet.js",
  ) {}

  subscribe(fn: (s: RecordingSnapshot) => void) {
    this.listeners.add(fn);
    fn(this.snapshot);
    return () => void this.listeners.delete(fn);
  }

  private set(p: Partial<RecordingSnapshot>) {
    this.snapshot = { ...this.snapshot, ...p };
    this.listeners.forEach((l) => l(this.snapshot));
  }

  /** Call directly from the Record button's click handler (browser permission rules). */
  async start(o: StartOptions) {
    if (this.snapshot.phase === "starting" || this.snapshot.phase === "recording") return;
    this.transcript = new TranscriptState();
    this.set({ ...initial(), phase: "starting" });

    // Start capture first — getDisplayMedia must run inside the click gesture, before any network await.
    const pending: { pcm: ArrayBuffer; seq: number }[] = [];
    const rec = new VinxaRecorder({
      source: o.source,
      workletUrl: this.workletUrl,
      micDeviceId: o.micDeviceId,
      onFrame: (pcm, seq) => (this.socket ? this.socket.sendFrame(pcm, seq) : pending.length < 50 && pending.push({ pcm, seq })),
      onLevel: (level) => this.set({ level }),
      onEnded: (reason) => {
        if (this.snapshot.phase === "recording") {
          this.set({ error: { code: reason, message: reason === "tab_sharing_stopped" ? "Tab sharing stopped — recording ended." : "Audio source ended — recording ended." } });
          void this.stop();
        }
      },
    });
    this.recorder = rec;
    const captureP = rec.start();

    try {
      const { meetingId } = await this.api.createMeeting({
        title: o.title || "Untitled meeting",
        sourceMode: o.source,
        consentConfirmed: true,
        language: o.language,
      });
      this.set({ meetingId });
      await captureP;
      const { socket, sttProvider } = await VinxaSocket.open(this.api, meetingId);
      this.socket = socket;
      for (const f of pending.splice(0)) socket.sendFrame(f.pcm, f.seq);
      socket.on((m) => {
        if (this.transcript.apply(m)) this.set({ lines: this.transcript.lines, finalCount: this.transcript.finals.length });
        else if (m.type === "status") this.set({ status: m.status });
        else if (m.type === "error" && m.code !== "socket_closed") this.set({ error: { code: m.code, message: m.message } });
        else if (m.type === "error" && this.snapshot.phase === "recording") this.set({ connection: "closed", error: { code: m.code, message: "Connection lost. Stop and start a new recording." } });
      });
      this.tick = setInterval(
        () => this.set({ elapsedMs: rec.elapsedMs, framesDropped: socket.dropped, connection: socket.dropped ? "degraded" : socket.connected ? "live" : "closed" }),
        250,
      );
      this.set({ phase: "recording", sttProvider, connection: "live" });
    } catch (e: any) {
      await captureP.catch(() => {});
      await rec.stop();
      this.socket?.close();
      const err = e instanceof CaptureError ? { code: e.code, message: e.message } : { code: "start_failed", message: e?.message ?? String(e) };
      this.set({ phase: "error", error: err });
    }
  }

  highlight(label?: string) {
    if (this.recorder && this.socket) this.socket.highlight(this.recorder.elapsedMs, label);
  }

  async stop() {
    if (this.snapshot.phase !== "recording") return;
    this.set({ phase: "stopping" });
    if (this.tick) clearInterval(this.tick);
    await this.recorder?.stop(); // flushes the final partial frame through onFrame first
    this.set({ level: 0 });
    if (!this.socket) return this.set({ phase: "error" });
    const waiting = this.socket.stop();
    const off = this.socket.on((m) => m.type === "stopped" && this.set({ phase: "processing" }));
    const r = await waiting;
    off();
    this.set({ phase: r.notesReady ? "ready" : "notes_failed", connection: "closed", ...(r.error ? { error: { code: "notes_failed", message: r.error } } : {}) });
  }
}

const initial = (): RecordingSnapshot => ({
  phase: "idle",
  meetingId: null,
  status: null,
  sttProvider: null,
  lines: [],
  finalCount: 0,
  level: 0,
  elapsedMs: 0,
  error: null,
  framesDropped: 0,
  connection: "idle",
});
