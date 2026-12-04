/**
 * WebSocket gateway + per-recording session.
 *
 *   browser ──(binary frames per source, seq-numbered)──▶ Session ──▶ SourceStream(mic) ──▶ Deepgram stream A
 *                                                              └────▶ SourceStream(tab) ──▶ Deepgram stream B
 *   Deepgram results ─▶ per-source TranscriptEngine ─▶ (echo guard) ─▶ merged on the meeting clock ─▶ browser + DB
 *
 * Protocol 2 (source-aware, see @vinxa/contracts) is used by current clients. Protocol 1 (one mixed raw PCM
 * stream) is still accepted so older clients keep working.
 *
 * Reliability:
 *  - Frame seq k = meeting time [k·100, (k+1)·100) ms for every source. Missing frames are filled with silence
 *    (≤ MAX_GAP_FILL_SEC) so provider timestamps stay on the meeting clock; duplicates (resends) are dropped.
 *  - A dropped client connection does not end the recording: the session waits WS_RESUME_GRACE_SEC for the
 *    client to reconnect with a resume ticket, tells it which frame to resend from, and continues.
 *  - A dropped provider connection is reopened per source (bounded retries) as a new STT "epoch" whose timestamps
 *    are offset to the meeting clock and whose speaker ids get a fresh namespace. One source failing does not
 *    stop the other.
 */
import crypto from "node:crypto";
import type { Server as HttpServer } from "node:http";
import { WebSocketServer, type WebSocket, type RawData } from "ws";
import {
  ClientMessage,
  decodeFrame,
  type AudioSource,
  type InterimSegment,
  type Meeting,
  type Segment,
  type ServerMessage,
  type SourceDiagnostics,
  type StreamState,
} from "@vinxa/contracts";
import { config } from "../config.ts";
import { redeemTicket } from "../auth.ts";
import { repo } from "../store/index.ts";
import { createSttStream, type SttStream } from "../services/stt/index.ts";
import { buildKeyterms, normalizeLanguage } from "../services/stt/deepgramConfig.ts";
import { SpeakerRegistry, TranscriptEngine, type SttResult } from "../services/transcript.ts";
import { EchoGuard } from "../services/echoGuard.ts";
import { AudioRetention } from "../services/retention.ts";
import { runNotesJob } from "../services/jobs.ts";
import { runRefinement } from "../services/refine.ts";

const MAX_FRAME_BYTES = 64 * 1024;
const FRAME_MS = 100;
const SILENCE = Buffer.alloc(3200);
const STT_RETRY_DELAYS_MS = [500, 1000, 2000, 4000, 8000];
/** Audio queued per source while its provider connection is being reopened (bounded: 30 s). */
const MAX_REOPEN_QUEUE_FRAMES = 300;
/** tab+mic: how long a mic final may wait for the tab stream to finalize the same time span (echo check). */
const ECHO_HOLD_MAX_MS = 2500;
/** A mic final is released once the tab has been heard this far past its end (≥ the echo guard's lead window). */
const ECHO_MARGIN_MS = 200;

/** One active session per meeting (survives client reconnects). */
const active = new Map<string, Session>();

export function canResume(meetingId: string, ownerId: string) {
  const s = active.get(meetingId);
  return !!s && s.ownerId === ownerId && s.resumable;
}

export function attachGateway(server: HttpServer) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES });

  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url ?? "/", "http://x");
    if (url.pathname !== "/ws") return socket.destroy();
    const origin = req.headers.origin;
    if (origin && !config.webOrigins.includes(origin)) {
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      return socket.destroy();
    }
    const ticket = redeemTicket(url.searchParams.get("ticket"));
    if (!ticket) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      return socket.destroy();
    }
    wss.handleUpgrade(req, socket, head, (ws) => new Connection(ws, ticket.meetingId, ticket.ownerId));
  });
  return wss;
}

const send = (ws: WebSocket | null, m: ServerMessage) => {
  if (ws && ws.readyState === ws.OPEN) ws.send(JSON.stringify(m));
};

/** One browser WebSocket. Starts a new Session or re-attaches to one whose previous connection dropped. */
class Connection {
  private session: Session | null = null;

  constructor(
    private ws: WebSocket,
    private meetingId: string,
    private ownerId: string,
  ) {
    ws.on("message", (data, isBinary) => this.onMessage(data, isBinary).catch((e) => this.fail("internal", e)));
    ws.on("close", () => this.session?.detach(this.ws));
    ws.on("error", () => {});
  }

  private fail(code: string, e: unknown) {
    const message = e instanceof Error ? e.message : String(e);
    send(this.ws, { type: "error", code, message });
    this.ws.close(1011, code);
  }

  private async onMessage(data: RawData, isBinary: boolean) {
    if (isBinary) {
      const buf = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer);
      return this.session?.onAudio(this.ws, buf);
    }
    let parsed;
    try {
      parsed = ClientMessage.safeParse(JSON.parse(data.toString()));
    } catch {
      return send(this.ws, { type: "error", code: "bad_json", message: "Invalid JSON" });
    }
    if (!parsed.success) return send(this.ws, { type: "error", code: "bad_message", message: parsed.error.message });
    const msg = parsed.data;

    if (msg.type === "ping") return send(this.ws, { type: "pong", t: msg.t });
    if (msg.type === "start") {
      if (this.session) return send(this.ws, { type: "error", code: "duplicate_start", message: "Already started" });
      if (msg.meetingId !== this.meetingId) return this.fail("meeting_mismatch", new Error("Ticket is for another meeting"));
      if (msg.resume) {
        const s = active.get(this.meetingId);
        if (!s || s.ownerId !== this.ownerId || !s.resumable) return this.fail("not_resumable", new Error("This recording can no longer be resumed"));
        this.session = s;
        return s.attach(this.ws, msg.protocol ?? 1);
      }
      const m = await repo.getMeeting(this.meetingId);
      if (!m || m.ownerId !== this.ownerId) return this.fail("not_found", new Error("Meeting not found"));
      if (!["created", "failed", "interrupted"].includes(m.status) || active.has(this.meetingId))
        return this.fail("bad_state", new Error(`Meeting is ${m.status}; start a new meeting to record again`));
      const protocol = msg.protocol ?? 1;
      const sources: AudioSource[] =
        protocol === 2 && msg.sources?.length ? [...new Set(msg.sources)] : [m.sourceMode === "tab" ? "tab" : "mic"];
      this.session = new Session(m, this.ownerId, protocol, sources);
      return this.session.start(this.ws);
    }
    if (!this.session) return send(this.ws, { type: "error", code: "not_started", message: "Send start first" });
    return this.session.onControl(this.ws, msg);
  }
}

// ───────────────────────── per-source stream ─────────────────────────

interface SourceEvents {
  onFinals(source: AudioSource, segs: Segment[]): void;
  onInterim(source: AudioSource, rows: InterimSegment[], revision: number): void;
  onState(source: AudioSource, state: StreamState, detail?: string): void;
}

class SourceStream {
  stt: SttStream | null = null;
  state: StreamState = "connecting";
  expectedSeq = 0;
  framesReceived = 0;
  framesMissing = 0;
  framesDuplicate = 0;
  framesLate = 0;
  reconnects = 0;
  lags: number[] = [];
  retention: AudioRetention | null = null;
  private reopenQueue: { seq: number; pcm: Buffer }[] = [];
  private reopening = false;
  private finishing = false;

  constructor(
    readonly source: AudioSource,
    readonly engine: TranscriptEngine,
    private sttOptions: () => { language: string; keyterms: string[]; diarize: boolean; tag: string },
    private events: SourceEvents,
  ) {}

  /** Open the first provider connection. Rejects if the provider refuses (bad key, bad params). */
  async open() {
    this.stt = this.connect();
    await this.stt.ready;
    this.setState("live");
  }

  private setState(s: StreamState, detail?: string) {
    if (this.state === s) return;
    this.state = s;
    this.events.onState(this.source, s, detail);
  }

  private connect(): SttStream {
    const stt = createSttStream(this.sttOptions());
    stt.onResult = (r: SttResult) => {
      const { finals, interim, revision } = this.engine.ingest(r);
      if (finals.length) this.events.onFinals(this.source, finals);
      this.events.onInterim(this.source, interim, revision);
    };
    stt.onLag = (ms) => {
      this.lags.push(ms);
      if (this.lags.length > 300) this.lags.shift();
    };
    stt.onError = (e) => console.error(`[stt] ${this.source}: ${e.message}`);
    stt.onClose = (unexpected, detail) => {
      if (unexpected && !this.finishing && stt === this.stt) void this.reopen(detail);
    };
    return stt;
  }

  /** Provider connection dropped mid-meeting: reopen as a new epoch, replaying audio queued meanwhile. */
  private async reopen(detail: string) {
    if (this.reopening) return;
    this.reopening = true;
    this.setState("reconnecting", detail);
    console.warn(`[stt] ${this.source} provider connection lost (${detail}); reopening`);
    for (const delay of STT_RETRY_DELAYS_MS) {
      await sleep(delay);
      if (this.finishing) break;
      const offsetMs = (this.reopenQueue[0]?.seq ?? this.expectedSeq) * FRAME_MS;
      this.engine.newEpoch(offsetMs);
      const stt = this.connect();
      try {
        await stt.ready;
        this.stt = stt;
        this.reconnects++;
        for (const f of this.reopenQueue.splice(0)) stt.sendAudio(f.pcm);
        this.reopening = false;
        this.setState("live");
        return;
      } catch (e: any) {
        console.warn(`[stt] ${this.source} reopen failed: ${e.message}`);
        stt.abort();
      }
    }
    this.reopening = false;
    this.setState("failed", "speech-to-text provider unavailable");
  }

  private push(seq: number, pcm: Buffer) {
    this.retention?.write(pcm);
    if (this.reopening) {
      this.reopenQueue.push({ seq, pcm });
      if (this.reopenQueue.length > MAX_REOPEN_QUEUE_FRAMES) this.reopenQueue.shift(); // bounded; oldest lost
      return;
    }
    this.stt?.sendAudio(pcm);
  }

  /** Accept one frame on the meeting clock. Fills small gaps with silence, drops duplicates. */
  accept(seq: number, pcm: Buffer) {
    if (this.state === "failed" || this.finishing) return;
    if (seq < this.expectedSeq) {
      this.framesDuplicate++;
      return;
    }
    if (seq > this.expectedSeq) {
      const missing = seq - this.expectedSeq;
      this.framesMissing += missing;
      if (missing * FRAME_MS <= config.maxGapFillMs) {
        for (let k = this.expectedSeq; k < seq; k++) this.push(k, SILENCE);
      } else {
        // Too long to fill with silence: restart the provider stream on the meeting clock instead.
        console.warn(`[ws] ${this.source}: ${missing} frames missing; restarting STT at ${seq * FRAME_MS} ms`);
        this.retention?.write(Buffer.alloc(Math.min(missing, 36000) * 3200)); // keep retained audio aligned (≤ 1 h)
        const old = this.stt;
        this.finishingOld(old);
        this.engine.newEpoch(seq * FRAME_MS);
        this.stt = this.connect();
        this.reconnects++;
      }
    }
    this.framesReceived++;
    this.expectedSeq = seq + 1;
    this.push(seq, pcm);
  }

  private finishingOld(old: SttStream | null) {
    if (!old) return;
    old.onClose = () => {};
    void old.finish(3000);
  }

  configure(keyterms: string[]) {
    return this.stt?.configure?.(keyterms) ?? false;
  }

  async finish(timeoutMs: number) {
    this.finishing = true;
    this.retention?.close();
    const ok = (await this.stt?.finish(timeoutMs)) ?? true;
    this.setState("closed");
    return ok && this.state !== "failed";
  }

  abort() {
    this.finishing = true;
    this.retention?.close();
    this.stt?.abort();
  }

  diagnostics(echoSuppressed?: number): SourceDiagnostics {
    const sorted = [...this.lags].sort((a, b) => a - b);
    const q = (p: number) => (sorted.length ? Math.round(sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))]) : null);
    return {
      framesReceived: this.framesReceived,
      framesMissing: this.framesMissing,
      framesDuplicate: this.framesDuplicate,
      framesLate: this.framesLate,
      sttState: this.state,
      sttReconnects: this.reconnects,
      sttLagMs: { median: q(0.5), p95: q(0.95) },
      ...(echoSuppressed !== undefined ? { echoSuppressedWords: echoSuppressed } : {}),
    };
  }
}

// ───────────────────────── session ─────────────────────────

class Session {
  private ws: WebSocket | null = null;
  private state: "await_start" | "recording" | "detached" | "stopping" | "done" = "await_start";
  private sources = new Map<AudioSource, SourceStream>();
  private registry = new SpeakerRegistry();
  private echo: EchoGuard | null = null;
  private heldMic: { seg: Segment; at: number }[] = [];
  private persistChain: Promise<void> = Promise.resolve();
  private maxTimer: NodeJS.Timeout | null = null;
  private tickTimer: NodeJS.Timeout | null = null;
  private detachTimer: NodeJS.Timeout | null = null;
  private startedAt = Date.now();
  private legacyRevision = 0;
  private lastInterim = new Map<AudioSource, InterimSegment[]>();
  private clientDiag: unknown = null;
  private detaches = 0;
  private keyterms: string[];
  readonly meetingId: string;

  constructor(
    private meeting: Meeting,
    readonly ownerId: string,
    private protocol: 1 | 2,
    private sourceList: AudioSource[],
  ) {
    this.meetingId = meeting.id;
    this.keyterms = buildKeyterms(meeting.vocabulary, config.defaultKeyterms);
  }

  get resumable() {
    return this.state === "detached" || this.state === "recording";
  }

  private send(m: ServerMessage) {
    send(this.ws, m);
  }

  // ── lifecycle ──

  async start(ws: WebSocket) {
    this.ws = ws;
    const meetingId = this.meetingId;
    active.set(meetingId, this);
    this.state = "recording";
    await repo.updateMeeting(meetingId, { status: "connecting" });
    this.send({ type: "status", status: "connecting" });

    const m = this.meeting;
    const language = normalizeLanguage(m.language, config.defaultLanguage);
    const both = this.sourceList.length === 2;
    // tab+mic with the single-local-speaker assumption: the mic is one known person → no diarization needed.
    const singleLocal = both && (m.localSpeakerMode ?? "single") === "single";
    if (both && config.echoGuard) this.echo = new EchoGuard();
    const retain = m.refinement?.status === "pending" && config.refinementEnabled;

    for (const source of this.sourceList) {
      const isLocal = source === "mic" && singleLocal;
      const engine = new TranscriptEngine({ source, registry: this.registry, singleLocalSpeaker: isLocal, lowSpeakerConfidence: config.lowSpeakerConfidence });
      const stream = new SourceStream(
        source,
        engine,
        () => ({ language, keyterms: this.keyterms, diarize: !isLocal, tag: `${meetingId}:${source}${both ? "-both" : ""}` }),
        {
          onFinals: (src, segs) => this.onFinals(src, segs),
          onInterim: (src, rows, rev) => this.onInterim(src, rows, rev),
          onState: (src, state, detail) => this.send({ type: "stream.status", source: src, state, detail }),
        },
      );
      if (retain) stream.retention = new AudioRetention(meetingId, source);
      this.sources.set(source, stream);
    }

    try {
      await Promise.all([...this.sources.values()].map((s) => s.open()));
    } catch (e) {
      this.state = "done";
      active.delete(meetingId);
      for (const s of this.sources.values()) s.abort();
      await repo.updateMeeting(meetingId, { status: "failed" });
      const message = e instanceof Error ? e.message : String(e);
      this.send({ type: "error", code: "stt_unavailable", message });
      this.ws?.close(1011, "stt_unavailable");
      return;
    }

    const startedAt = new Date().toISOString();
    this.startedAt = Date.now();
    await repo.updateMeeting(meetingId, { status: "recording", startedAt });
    this.maxTimer = setTimeout(() => void this.stop("max_length"), config.maxRecordingMs);
    this.tickTimer = setInterval(() => this.tick(), 1000);
    const provider = [...this.sources.values()][0].stt!.provider;
    this.send({ type: "ready", meetingId, sttProvider: provider, protocol: this.protocol, sources: this.sourceList, resumeFrom: this.resumeFrom() });
    this.send({ type: "status", status: "recording" });
    console.log(`[ws] ${meetingId} recording via ${provider} protocol=${this.protocol} sources=${this.sourceList.join("+")} lang=${language} keyterms=${this.keyterms.length}${singleLocal ? " local=single" : ""}${this.echo ? " echo-guard" : ""}${retain ? " retain-audio" : ""}`);
  }

  private resumeFrom() {
    return Object.fromEntries([...this.sources].map(([k, s]) => [k, s.expectedSeq])) as Partial<Record<AudioSource, number>>;
  }

  /** The browser's socket closed. Keep recording state for a grace period so it can reconnect. */
  detach(ws: WebSocket) {
    if (ws !== this.ws) return;
    this.ws = null;
    if (this.state === "await_start") {
      for (const s of this.sources.values()) s.abort();
      active.delete(this.meetingId);
      return;
    }
    if (this.state !== "recording") return;
    this.state = "detached";
    this.detaches++;
    console.warn(`[ws] ${this.meetingId} client disconnected; waiting ${config.resumeGraceMs / 1000}s for resume`);
    this.detachTimer = setTimeout(() => void this.stop("client_disconnected"), config.resumeGraceMs);
  }

  /** A reconnecting client (resume ticket) takes over the session. */
  attach(ws: WebSocket, protocol: 1 | 2) {
    if (this.ws && this.ws !== ws) this.ws.close(4000, "replaced");
    this.ws = ws;
    this.protocol = protocol;
    if (this.detachTimer) clearTimeout(this.detachTimer);
    this.detachTimer = null;
    if (this.state === "detached") this.state = "recording";
    const provider = [...this.sources.values()][0]?.stt?.provider ?? "unknown";
    console.log(`[ws] ${this.meetingId} client resumed at ${JSON.stringify(this.resumeFrom())}`);
    this.send({ type: "ready", meetingId: this.meetingId, sttProvider: provider, protocol: this.protocol, sources: this.sourceList, resumeFrom: this.resumeFrom() });
    this.send({ type: "status", status: "recording", detail: "resumed" });
  }

  // ── audio ──

  onAudio(ws: WebSocket, buf: Buffer) {
    if (ws !== this.ws || this.state !== "recording") return; // late audio after stop is dropped
    if (this.protocol === 2) {
      const f = decodeFrame(buf);
      if (!f) return;
      const s = this.sources.get(f.source);
      if (!s) return;
      s.accept(f.seq, Buffer.from(f.pcm.buffer, f.pcm.byteOffset, f.pcm.byteLength));
      return;
    }
    if (buf.length % 2 !== 0) return;
    const s = [...this.sources.values()][0];
    s.accept(s.expectedSeq, buf); // protocol 1: frames are implicitly consecutive
  }

  // ── transcript merge ──

  private onFinals(source: AudioSource, segs: Segment[]) {
    if (this.echo && source === "tab") {
      for (const s of segs) this.echo.addTabWords(s.words ?? []);
      this.echo.setTabInterim([]); // a final replaces the tab's live rows
      this.emitFinals(segs);
      this.releaseHeld(false);
      return;
    }
    if (this.echo && source === "mic") {
      // hold briefly until the tab stream has finalized the same span, then drop leaked words
      for (const seg of segs) this.heldMic.push({ seg, at: Date.now() });
      this.releaseHeld(false);
      return;
    }
    this.emitFinals(segs);
  }

  private releaseHeld(force: boolean) {
    if (!this.echo || !this.heldMic.length) return;
    const tab = this.sources.get("tab");
    // The tab has been HEARD through this point (interim or final). Every tab word in that span is known to the
    // guard — finalized words via addTabWords, live ones via setTabInterim — so mic words there can be judged.
    const through = tab?.engine.heardThroughMs ?? Infinity;
    const tabDown = !tab || tab.state === "failed" || tab.state === "closed";
    const out: Segment[] = [];
    while (this.heldMic.length) {
      const { seg, at } = this.heldMic[0];
      const ready = force || tabDown || through >= seg.endMs + ECHO_MARGIN_MS || Date.now() - at > ECHO_HOLD_MAX_MS;
      if (!ready) break;
      this.heldMic.shift();
      const clean = this.echo.filterSegment(seg);
      if (clean) out.push(clean);
    }
    if (out.length) this.emitFinals(out);
  }

  private emitFinals(segs: Segment[]) {
    if (!segs.length) return;
    const revision = ++this.legacyRevision;
    for (const s of segs)
      this.send({
        type: "transcript",
        kind: "final",
        segmentId: s.id,
        startMs: s.startMs,
        endMs: s.endMs,
        speaker: s.speaker,
        speakerId: s.speakerId,
        text: s.text,
        revision,
        ...(this.protocol === 2 ? { source: s.source, words: s.words, confidence: s.confidence, speakerUncertain: s.speakerUncertain } : {}),
      });
    this.persistChain = this.persistChain.then(() => repo.addSegments(this.meetingId, segs)).catch((e) => console.error("[ws] persist", e));
  }

  private onInterim(source: AudioSource, rows: InterimSegment[], revision: number) {
    if (this.echo && source === "tab") {
      this.echo.setTabInterim(rows.flatMap((r) => r.words));
      this.releaseHeld(false);
    }
    if (this.echo && source === "mic")
      rows = rows
        .map((r) => {
          const mask = this.echo!.echoMask(r.words);
          const words = r.words.filter((_, i) => !mask[i]);
          return words.length ? { ...r, words, text: words.map((w) => w.w).join(" "), startMs: words[0].s, endMs: words[words.length - 1].e } : null;
        })
        .filter((r): r is InterimSegment => r !== null);
    this.lastInterim.set(source, rows);
    if (this.protocol === 2) return this.send({ type: "interim", source, segments: rows, revision });
    // protocol 1 has a single interim row: join all live rows; only claim a speaker when they agree
    const all = [...this.lastInterim.values()].flat().sort((a, b) => a.startMs - b.startMs);
    const speakers = new Set(all.map((r) => r.speaker));
    this.send({
      type: "transcript",
      kind: "interim",
      segmentId: "interim",
      startMs: all[0]?.startMs ?? 0,
      endMs: all[all.length - 1]?.endMs ?? 0,
      speaker: speakers.size === 1 ? all[0].speaker : all.length ? "Pending" : "",
      speakerId: speakers.size === 1 ? all[0].speakerId : null,
      text: all.map((r) => r.text).join(" "),
      revision,
    });
  }

  private tick() {
    this.releaseHeld(false);
    if (this.protocol !== 2) return;
    const seq: Partial<Record<AudioSource, number>> = {};
    for (const [k, s] of this.sources) seq[k] = s.expectedSeq - 1;
    this.send({ type: "ack", seq });
    if (Math.floor((Date.now() - this.startedAt) / 1000) % 2 === 0) this.send({ type: "diagnostics", sources: this.diagnostics(), uptimeMs: Date.now() - this.startedAt });
  }

  private diagnostics() {
    return Object.fromEntries([...this.sources].map(([k, s]) => [k, s.diagnostics(k === "mic" && this.echo ? this.echo.suppressedWords : undefined)]));
  }

  // ── control messages ──

  async onControl(ws: WebSocket, msg: ClientMessage) {
    if (ws !== this.ws) return;
    switch (msg.type) {
      case "stop":
        return this.stop("client");
      case "highlight": {
        const h = { id: crypto.randomUUID(), offsetMs: msg.offsetMs, label: msg.label ?? null, createdAt: new Date().toISOString() };
        await repo.addHighlight(this.meetingId, h);
        return this.send({ type: "highlight.saved", highlight: h });
      }
      case "client.diagnostics":
        this.clientDiag = msg;
        return;
      case "vocabulary": {
        this.meeting = { ...this.meeting, vocabulary: msg.terms };
        await repo.updateMeeting(this.meetingId, { vocabulary: msg.terms });
        this.keyterms = buildKeyterms(msg.terms, config.defaultKeyterms);
        const live = [...this.sources.values()].map((s) => s.configure(this.keyterms)).every(Boolean);
        return this.send({ type: "vocabulary.applied", terms: this.keyterms.length, live });
      }
    }
  }

  /** Stop: stop accepting audio → finalize every provider stream → drain → freeze transcript → notes → refine. */
  async stop(reason: string) {
    if (this.state !== "recording" && this.state !== "detached") return;
    this.state = "stopping";
    if (this.maxTimer) clearTimeout(this.maxTimer);
    if (this.tickTimer) clearInterval(this.tickTimer);
    if (this.detachTimer) clearTimeout(this.detachTimer);
    await repo.updateMeeting(this.meetingId, { status: "stopping" });
    this.send({ type: "status", status: "stopping", detail: reason });

    const drained = (await Promise.all([...this.sources.values()].map((s) => s.finish(5000)))).every(Boolean);
    this.releaseHeld(true);
    await this.persistChain;

    const segs = await repo.getSegments(this.meetingId);
    const missing = [...this.sources.values()].reduce((n, s) => n + s.framesMissing, 0);
    const incomplete = !drained || (reason !== "client" && reason !== "max_length");
    await repo.updateMeeting(this.meetingId, {
      endedAt: new Date().toISOString(),
      transcriptVersion: (this.meeting.transcriptVersion ?? 0) + 1,
      incomplete,
      status: "processing",
    });
    this.send({ type: "stopped", transcriptComplete: !incomplete, segmentCount: segs.length });
    this.send({ type: "status", status: "processing" });
    console.log(
      `[ws] ${this.meetingId} stopped (${reason}) segments=${segs.length} missingFrames=${missing} detaches=${this.detaches} diag=${JSON.stringify(this.diagnostics())}${this.clientDiag ? ` client=${JSON.stringify(this.clientDiag)}` : ""}`,
    );
    active.delete(this.meetingId);
    this.state = "done";

    // Stage 1 notes from the live transcript, immediately.
    const ok = await runNotesJob(this.meetingId);
    if (ok) {
      this.send({ type: "notes.ready", meetingId: this.meetingId });
      this.send({ type: "status", status: "ready" });
    } else {
      const n = await repo.getNotes(this.meetingId);
      this.send({ type: "notes.failed", meetingId: this.meetingId, error: n?.error ?? "unknown" });
      this.send({ type: "status", status: "notes_failed" });
    }
    // Stage 2: optional batch refinement in the background (clients poll the meeting for refinement status).
    if (this.meeting.refinement?.status === "pending") void runRefinement(this.meetingId).catch((e) => console.error("[refine]", e));
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
