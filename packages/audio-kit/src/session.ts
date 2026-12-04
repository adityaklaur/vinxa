/**
 * Client for the Vinxa API: REST helpers + the live WebSocket session (blueprint §05, §09).
 */
import { encodeFrame } from "@vinxa/contracts/frame";
import type {
  AudioSource,
  CreateMeetingRequest,
  Meeting,
  MeetingDetail,
  PublicNotes,
  Segment,
  SegmentCorrection,
  ServerMessage,
  ShareResponse,
  TicketResponse,
} from "@vinxa/contracts";

/** Socket send buffer high-water mark (~2 s of audio for two sources). Above it frames wait in our own queue. */
const MAX_BUFFERED = 64 * 1024;
/**
 * Our queue: frames not yet acknowledged by the server, per source. Bounded — 300 frames = 30 s of audio — so a
 * long outage costs at most ~1 MB per source; older frames are evicted (counted as dropped, and the server fills
 * the gap with silence so timestamps stay aligned). 30 s also covers the server's resume grace window (45 s
 * default) minus the reconnect time in the common case.
 */
const MAX_UNACKED_PER_SOURCE = 300;
/** Reconnect backoff (ms). Total ≈ 39 s, inside the server's WS_RESUME_GRACE_SEC (45 s default). */
const RECONNECT_DELAYS = [250, 500, 1000, 2000, 4000, 8000, 8000, 8000, 8000];

export interface ApiOptions {
  /** e.g. process.env.NEXT_PUBLIC_API_URL ("http://localhost:8080") */
  apiUrl: string;
  /** Supabase access token getter. Omit in dev auth mode. */
  getToken?: () => Promise<string | null> | string | null;
}

export class VinxaApi {
  constructor(private o: ApiOptions) {}

  private async req<T>(path: string, init: RequestInit = {}): Promise<T> {
    const token = await this.o.getToken?.();
    const r = await fetch(this.o.apiUrl.replace(/\/$/, "") + path, {
      ...init,
      headers: {
        ...(init.body ? { "content-type": "application/json" } : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...init.headers,
      },
    });
    if (!r.ok) {
      const body = await r.json().catch(() => ({}));
      throw Object.assign(new Error(body.error ?? `HTTP ${r.status}`), { status: r.status, body });
    }
    if (r.status === 204) return undefined as T;
    return (r.headers.get("content-type")?.includes("json") ? r.json() : r.text()) as Promise<T>;
  }

  createMeeting(body: Omit<CreateMeetingRequest, "title"> & { title?: string }) {
    return this.req<{ meetingId: string; meeting: Meeting }>("/api/meetings", { method: "POST", body: JSON.stringify(body) });
  }
  listMeetings(limit = 20, offset = 0) {
    return this.req<{ meetings: Meeting[] }>(`/api/meetings?limit=${limit}&offset=${offset}`);
  }
  getMeeting(id: string) {
    return this.req<MeetingDetail>(`/api/meetings/${id}`);
  }
  deleteMeeting(id: string) {
    return this.req<void>(`/api/meetings/${id}`, { method: "DELETE" });
  }
  /** resume: re-attach to a recording whose socket dropped (the server keeps it alive for a grace period). */
  ticket(id: string, resume = false) {
    return this.req<TicketResponse>(`/api/meetings/${id}/ticket`, { method: "POST", ...(resume ? { body: JSON.stringify({ resume: true }) } : {}) });
  }
  /** Correct one transcript segment's text and/or speaker. The original text is kept server-side. */
  correctSegment(id: string, segmentId: string, body: SegmentCorrection) {
    return this.req<{ segment: Segment; notesStale: boolean }>(`/api/meetings/${id}/segments/${encodeURIComponent(segmentId)}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    });
  }
  setVocabulary(id: string, terms: string[]) {
    return this.req<{ vocabulary: string[] }>(`/api/meetings/${id}/vocabulary`, { method: "PUT", body: JSON.stringify({ terms }) });
  }
  /** Re-run post-meeting refinement (only while retained audio still exists). */
  refine(id: string) {
    return this.req<{ ok: boolean }>(`/api/meetings/${id}/refine`, { method: "POST" });
  }
  retryNotes(id: string) {
    return this.req<{ ok: boolean }>(`/api/meetings/${id}/notes/retry`, { method: "POST" });
  }
  share(id: string, ttlDays: number | null = 30) {
    return this.req<ShareResponse & { absoluteUrl: string }>(`/api/meetings/${id}/share`, {
      method: "POST",
      body: JSON.stringify({ ttlDays }),
    });
  }
  revokeShare(id: string, linkId: string) {
    return this.req<void>(`/api/meetings/${id}/share/${linkId}`, { method: "DELETE" });
  }
  renameSpeakers(id: string, names: Record<string, string>) {
    return this.req<{ speakerNames: Record<string, string> }>(`/api/meetings/${id}/speakers`, {
      method: "PUT",
      body: JSON.stringify({ names }),
    });
  }
  markdown(id: string) {
    return this.req<string>(`/api/meetings/${id}/markdown`);
  }
  exportActions(id: string, indexes?: number[]) {
    return this.req<{ ok: boolean; sent: number }>(`/api/meetings/${id}/actions/export`, {
      method: "POST",
      body: JSON.stringify({ indexes }),
    });
  }
  ask(question: string) {
    return this.req<{ answer: string; found: boolean; citations: any[] }>("/api/ask", {
      method: "POST",
      body: JSON.stringify({ question }),
    });
  }
  publicNotes(token: string) {
    return this.req<PublicNotes>(`/api/public/notes/${encodeURIComponent(token)}`);
  }
}

type Handler = (m: ServerMessage) => void;

export type ConnectionState = "connecting" | "live" | "reconnecting" | "closed" | "failed";

export interface SocketStats {
  sent: number;
  /** Frames evicted from the bounded queue (lost audio — replaced by silence server-side). */
  dropped: number;
  /** Frames waiting to be sent (network slower than real time, or reconnecting). */
  queued: number;
  /** Frames sent but not yet acknowledged (kept for resend after a reconnect). */
  unacked: number;
  reconnects: number;
  state: ConnectionState;
}

interface QueuedFrame {
  source: AudioSource;
  seq: number;
  bytes: Uint8Array;
  sent: boolean;
}

export interface OpenOptions {
  /** 2 (default): per-source tagged frames, acks, resume. 1: legacy single untagged stream. */
  protocol?: 1 | 2;
  /** protocol 2: the sources this client sends. Default ["mic"]. */
  sources?: AudioSource[];
}

/**
 * One recording's WebSocket. Open → (sendSourceFrame…) → stop() → resolves when notes are ready or failed.
 *
 * Reliability (protocol 2): every frame carries its source and sequence number. Frames stay in a bounded
 * per-source queue until the server acknowledges them (`ack`, ~1/s). If the socket drops while recording, the
 * client reconnects with backoff using a resume ticket, the server answers `ready.resumeFrom` (the next seq it
 * expects per source) and the client resends from there — no duplicates (the server also drops repeated seqs)
 * and no silent loss unless the outage outlasts the queue, which is then reported in `stats.dropped`.
 */
export class VinxaSocket {
  private ws: WebSocket | null = null;
  private handlers = new Set<Handler>();
  private lastSeq = -1;
  private queue: QueuedFrame[] = [];
  private pump: ReturnType<typeof setInterval> | null = null;
  private stopping = false;
  private closedByUs = false;
  private reconnectAttempt = 0;
  readonly protocol: 1 | 2;
  readonly sources: AudioSource[];
  sttProvider = "";
  state: ConnectionState = "connecting";
  dropped = 0;
  sent = 0;
  reconnects = 0;

  private constructor(
    private api: VinxaApi,
    private meetingId: string,
    o: OpenOptions,
  ) {
    this.protocol = o.protocol ?? 2;
    this.sources = o.sources?.length ? o.sources : ["mic"];
  }

  static async open(api: VinxaApi, meetingId: string, o: OpenOptions = {}): Promise<{ socket: VinxaSocket; sttProvider: string }> {
    const s = new VinxaSocket(api, meetingId, o);
    await s.connect(false);
    s.pump = setInterval(() => s.flush(), 50);
    return { socket: s, sttProvider: s.sttProvider };
  }

  private emit(m: ServerMessage) {
    this.handlers.forEach((h) => h(m));
  }

  private setState(state: ConnectionState) {
    if (this.state === state) return;
    this.state = state;
  }

  /** Open a socket and wait for `ready`. With resume, re-attaches to the live recording and resends. */
  private async connect(resume: boolean): Promise<void> {
    const { wsUrl } = await this.api.ticket(this.meetingId, resume);
    const ws = new WebSocket(wsUrl);
    ws.binaryType = "arraybuffer";
    this.ws = ws;
    ws.onmessage = (e) => {
      if (typeof e.data !== "string") return;
      const m = JSON.parse(e.data) as ServerMessage;
      if (m.type === "ack") this.onAck(m.seq);
      this.emit(m);
    };
    await new Promise<void>((resolve, reject) => {
      const off = this.on((m) => {
        if (m.type === "ready") {
          off();
          this.sttProvider = m.sttProvider;
          if (m.resumeFrom) this.rewind(m.resumeFrom);
          resolve();
        }
        if (m.type === "error") off(), reject(new Error(m.message));
      });
      ws.onopen = () =>
        ws.send(
          JSON.stringify(
            this.protocol === 2
              ? { type: "start", meetingId: this.meetingId, codec: "linear16", sampleRate: 16000, protocol: 2, sources: this.sources, ...(resume ? { resume: true } : {}) }
              : { type: "start", meetingId: this.meetingId, codec: "linear16", sampleRate: 16000 },
          ),
        );
      ws.onerror = () => reject(new Error("Could not connect to the Vinxa server."));
      ws.onclose = (e) => reject(new Error(`Connection closed (${e.code})`));
    });
    this.setState("live");
    this.reconnectAttempt = 0;
    ws.onclose = (e) => this.onClose(e.code);
    this.flush();
  }

  private onClose(code: number) {
    this.ws = null;
    if (this.closedByUs || this.state === "closed") return this.setState("closed");
    if (this.protocol !== 2) {
      this.setState("failed");
      return this.emit({ type: "error", code: "socket_closed", message: `Connection closed (${code})` });
    }
    void this.reconnect(code);
  }

  private async reconnect(code: number) {
    this.setState("reconnecting");
    this.emit({ type: "error", code: "socket_reconnecting", message: `Connection lost (${code}); reconnecting…` });
    while (!this.closedByUs) {
      const delay = RECONNECT_DELAYS[this.reconnectAttempt++];
      if (delay === undefined) break;
      await new Promise((r) => setTimeout(r, delay));
      if (typeof navigator !== "undefined" && navigator.onLine === false) continue;
      try {
        await this.connect(true);
        this.reconnects++;
        this.emit({ type: "status", status: "recording", detail: "reconnected" });
        return;
      } catch (e: any) {
        if (e?.status === 409) break; // the server no longer holds the recording
      }
    }
    if (this.closedByUs) return;
    this.setState("failed");
    this.emit({ type: "error", code: "socket_closed", message: "Connection lost and could not be restored." });
  }

  /** The server confirmed receipt up to seq (per source): forget those frames. */
  private onAck(seq: Partial<Record<AudioSource, number>>) {
    this.queue = this.queue.filter((f) => !(f.sent && f.seq <= (seq[f.source] ?? -1)));
  }

  /** After (re)connect: the server expects these seqs next — resend anything from there on. */
  private rewind(from: Partial<Record<AudioSource, number>>) {
    this.queue = this.queue.filter((f) => f.seq >= (from[f.source] ?? 0));
    for (const f of this.queue) f.sent = false;
  }

  private flush() {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN || this.state !== "live") return;
    for (const f of this.queue) {
      if (f.sent) continue;
      if (ws.bufferedAmount > MAX_BUFFERED) return;
      ws.send(f.bytes);
      f.sent = true;
      this.sent++;
    }
    if (this.protocol === 1) this.queue = []; // protocol 1 has no acks: nothing to resend
  }

  on(h: Handler) {
    this.handlers.add(h);
    return () => void this.handlers.delete(h);
  }

  get connected() {
    return this.ws?.readyState === WebSocket.OPEN && this.state === "live";
  }

  get stats(): SocketStats {
    let queued = 0;
    let unacked = 0;
    for (const f of this.queue) f.sent ? unacked++ : queued++;
    return { sent: this.sent, dropped: this.dropped, queued, unacked, reconnects: this.reconnects, state: this.state };
  }

  /** Protocol 2: queue one source frame (sent immediately when the socket keeps up). */
  sendSourceFrame(source: AudioSource, pcm: ArrayBuffer, seq: number, last = false) {
    if (this.stopping) return;
    if (this.protocol === 1) return this.enqueue({ source, seq, bytes: new Uint8Array(pcm), sent: false });
    this.enqueue({ source, seq, bytes: encodeFrame(source, seq, pcm, last), sent: false });
  }

  /** Legacy protocol-1 API: one untagged stream. */
  sendFrame(pcm: ArrayBuffer, seq: number) {
    this.sendSourceFrame(this.sources[0], pcm, seq);
  }

  private enqueue(f: QueuedFrame) {
    this.queue.push(f);
    this.lastSeq = Math.max(this.lastSeq, f.seq);
    // bound memory per source: evict the oldest frames of this source beyond the limit
    let n = 0;
    for (const q of this.queue) if (q.source === f.source) n++;
    if (n > (this.protocol === 1 ? 20 : MAX_UNACKED_PER_SOURCE)) {
      const i = this.queue.findIndex((q) => q.source === f.source);
      this.queue.splice(i, 1);
      this.dropped++;
    }
    this.flush();
  }

  /** Capture-side health for the server's diagnostics (counts and levels only). */
  diagnostics(d: { sampleRate?: number; sources?: Record<string, { rms: number; peak: number; clipPct: number; frames: number; status: string }> }) {
    if (this.connected && this.protocol === 2)
      this.ws!.send(JSON.stringify({ type: "client.diagnostics", droppedFrames: this.dropped, bufferedFrames: this.stats.queued, ...d }));
  }

  /** Replace the recogniser vocabulary mid-meeting. */
  vocabulary(terms: string[]) {
    if (this.connected && this.protocol === 2) this.ws!.send(JSON.stringify({ type: "vocabulary", terms }));
  }

  highlight(offsetMs: number, label?: string) {
    if (this.connected) this.ws!.send(JSON.stringify({ type: "highlight", offsetMs: Math.round(offsetMs), label }));
  }

  /**
   * Call AFTER recorder.stop() so the flushed last frame is queued first. Waits (≤ 20 s) for the queue to drain —
   * including through a reconnect — then asks the server to finalize.
   */
  async stop(): Promise<{ notesReady: boolean; error?: string }> {
    this.stopping = true;
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline && (this.state === "reconnecting" || this.queue.some((f) => !f.sent)) && this.state !== "failed") {
      this.flush();
      await new Promise((r) => setTimeout(r, 50));
    }
    if (!this.connected) {
      this.close();
      return { notesReady: false, error: "Connection lost before the recording could be finalized." };
    }
    return new Promise((resolve) => {
      const off = this.on((m) => {
        if (m.type === "notes.ready") off(), resolve({ notesReady: true }), this.close();
        if (m.type === "notes.failed") off(), resolve({ notesReady: false, error: m.error }), this.close();
      });
      this.ws!.send(JSON.stringify({ type: "stop", lastFrameSeq: Math.max(this.lastSeq, 0) }));
    });
  }

  close() {
    this.closedByUs = true;
    if (this.pump) clearInterval(this.pump);
    this.pump = null;
    this.setState("closed");
    this.ws?.close(1000);
  }
}
