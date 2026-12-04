/**
 * One object that runs a whole recording: create meeting → capture → stream → stop → notes.
 * UI only needs to call start()/stop()/highlight() and render `snapshot` on every change.
 */
import type { AudioSource, LocalSpeakerMode, MeetingStatus, SourceDiagnostics, SourceMode, StreamState, TranscriptionLanguage } from "@vinxa/contracts";
import { VinxaRecorder, CaptureError, sourcesFor, type CaptureStats, type MicProcessing, type SourceFrame } from "./recorder.ts";
import { VinxaApi, VinxaSocket, type SocketStats } from "./session.ts";
import { TranscriptState, type TranscriptLine } from "./transcript.ts";

export interface RecordingSnapshot {
  phase: "idle" | "starting" | "recording" | "stopping" | "processing" | "ready" | "notes_failed" | "error";
  meetingId: string | null;
  status: MeetingStatus | null;
  sttProvider: string | null;
  lines: TranscriptLine[];
  finalCount: number;
  /** Max level across sources (0..1). */
  level: number;
  /** Per-source level (0..1) for separate mic / tab meters. */
  levels: Partial<Record<AudioSource, number>>;
  elapsedMs: number;
  error: { code: string; message: string } | null;
  framesDropped: number;
  /** "reconnecting": the socket dropped; audio is queued (bounded) and resent after the automatic resume. */
  connection: "idle" | "live" | "degraded" | "reconnecting" | "closed";
  /** Per-source speech-to-text stream state reported by the server. */
  streams: Partial<Record<AudioSource, StreamState>>;
  /** Server-side health (frames missing/duplicate, STT lag, echo words removed) — counts only. */
  diagnostics: Partial<Record<AudioSource, SourceDiagnostics>> | null;
  socket: SocketStats | null;
  capture: CaptureStats | null;
}

export interface StartOptions {
  title: string;
  source: SourceMode;
  consentConfirmed: true;
  language?: TranscriptionLanguage;
  /** Names, products and jargon to bias recognition toward (Deepgram keyterms). */
  vocabulary?: string[];
  /** tab+mic: "single" (default) = only you on the mic; "diarize" = several people share the mic. */
  localSpeakerMode?: LocalSpeakerMode;
  /** Post-meeting high-accuracy refinement. Requires explicit consent to keep the audio temporarily. */
  refinement?: { enabled: boolean; retainAudioConsent: boolean };
  micDeviceId?: string;
  micProcessing?: MicProcessing;
  /** Use the legacy single-stream protocol (servers without protocol 2). Default false. */
  legacyProtocol?: boolean;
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
    // Frames captured before the socket is ready go into the socket's bounded queue once it opens.
    const early: SourceFrame[] = [];
    const levels: Partial<Record<AudioSource, number>> = {};
    const stats = new Map<AudioSource, { sumSq: number; peak: number; clipped: number; frames: number }>();
    const legacySource = sourcesFor(o.source)[0]; // protocol 1 carries one untagged source only
    const rec = new VinxaRecorder({
      source: o.source,
      workletUrl: this.workletUrl,
      micDeviceId: o.micDeviceId,
      micProcessing: o.micProcessing,
      onSourceFrame: (f) => {
        const st = stats.get(f.source) ?? { sumSq: 0, peak: 0, clipped: 0, frames: 0 };
        st.sumSq += f.rms * f.rms;
        st.peak = Math.max(st.peak, f.peak);
        st.clipped += f.clipped;
        st.frames++;
        stats.set(f.source, st);
        if (o.legacyProtocol && f.source !== legacySource) return;
        if (this.socket) this.socket.sendSourceFrame(f.source, f.pcm, f.seq, f.last);
        else if (early.length < 300) early.push(f); // ≤ 15 s per source of start-up audio
      },
      onLevel: (level, source) => {
        levels[source] = level;
        this.set({ levels: { ...levels }, level: Math.max(...Object.values(levels).map((v) => v ?? 0)) });
      },
      onStats: (capture) => this.set({ capture }),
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
        vocabulary: o.vocabulary?.length ? o.vocabulary : undefined,
        localSpeakerMode: o.source === "tab+mic" ? o.localSpeakerMode : undefined,
        refinement: o.refinement,
      });
      this.set({ meetingId });
      await captureP;
      const { socket, sttProvider } = await VinxaSocket.open(this.api, meetingId, o.legacyProtocol ? { protocol: 1, sources: [rec.sources[0]] } : { protocol: 2, sources: rec.sources });
      this.socket = socket;
      for (const f of early.splice(0)) socket.sendSourceFrame(f.source, f.pcm, f.seq, f.last);
      socket.on((m) => {
        if (this.transcript.apply(m)) this.set({ lines: this.transcript.lines, finalCount: this.transcript.finals.length });
        else if (m.type === "status") this.set({ status: m.status });
        else if (m.type === "stream.status") this.set({ streams: { ...this.snapshot.streams, [m.source]: m.state } });
        else if (m.type === "diagnostics") this.set({ diagnostics: m.sources });
        else if (m.type === "error" && m.code === "socket_reconnecting") this.set({ connection: "reconnecting" });
        else if (m.type === "error" && m.code !== "socket_closed") this.set({ error: { code: m.code, message: m.message } });
        else if (m.type === "error" && this.snapshot.phase === "recording") this.set({ connection: "closed", error: { code: m.code, message: "Connection lost and could not be restored. Stop to save what was captured." } });
      });
      let ticks = 0;
      this.tick = setInterval(() => {
        const st = socket.stats;
        const connection = st.state === "reconnecting" ? "reconnecting" : st.state !== "live" ? "closed" : st.dropped || st.queued > 20 ? "degraded" : "live";
        this.set({ elapsedMs: rec.elapsedMs, framesDropped: st.dropped, socket: st, connection });
        // every 5 s: capture health for server-side diagnostics (levels and counts only — never audio or text)
        if (++ticks % 20 === 0) {
          const sources: Record<string, { rms: number; peak: number; clipPct: number; frames: number; status: string }> = {};
          for (const [k, v] of stats) {
            const rms = Math.sqrt(v.sumSq / Math.max(1, v.frames));
            sources[k] = { rms: +rms.toFixed(4), peak: +v.peak.toFixed(3), clipPct: +((100 * v.clipped) / Math.max(1, v.frames * 4800)).toFixed(3), frames: v.frames, status: rms < 0.0005 ? "silent" : v.peak >= 0.999 ? "clipping" : "ok" };
          }
          stats.clear();
          socket.diagnostics({ sampleRate: this.snapshot.capture?.sampleRate, sources });
        }
      }, 250);
      this.set({ phase: "recording", sttProvider, connection: "live" });
    } catch (e: any) {
      await captureP.catch(() => {});
      await rec.stop();
      this.socket?.close();
      const err = e instanceof CaptureError ? { code: e.code, message: e.message } : { code: "start_failed", message: e?.message ?? String(e) };
      this.set({ phase: "error", error: err });
    }
  }

  /** Update the recognition vocabulary mid-meeting (applied to the live streams). */
  setVocabulary(terms: string[]) {
    this.socket?.vocabulary(terms);
  }

  highlight(label?: string) {
    // capture clock (= transcript timestamps), not wall-clock time
    if (this.recorder && this.socket) this.socket.highlight(this.recorder.capturedMs, label);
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
  levels: {},
  elapsedMs: 0,
  error: null,
  framesDropped: 0,
  connection: "idle",
  streams: {},
  diagnostics: null,
  socket: null,
  capture: null,
});
