/**
 * WebSocket gateway + per-recording session (blueprint §05, §06, §09).
 * Browser → binary PCM frames → STT; STT → normalized transcript events → browser + DB.
 */
import crypto from "node:crypto";
import type { Server as HttpServer, IncomingMessage } from "node:http";
import { WebSocketServer, type WebSocket, type RawData } from "ws";
import { ClientMessage, type Meeting, type Segment, type ServerMessage } from "@vinxa/contracts";
import { config } from "../config.ts";
import { redeemTicket } from "../auth.ts";
import { repo } from "../store/index.ts";
import { createSttStream, type SttStream } from "../services/stt/index.ts";
import { TranscriptEngine } from "../services/transcript.ts";
import { runNotesJob } from "../services/jobs.ts";

const MAX_FRAME_BYTES = 64 * 1024;
/** One active session per meeting. */
const active = new Map<string, Session>();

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
    wss.handleUpgrade(req, socket, head, (ws) => new Session(ws, req, ticket.meetingId, ticket.ownerId));
  });
  return wss;
}

class Session {
  private stt: SttStream | null = null;
  private engine = new TranscriptEngine();
  private meeting: Meeting | null = null;
  private state: "await_start" | "recording" | "stopping" | "done" = "await_start";
  private persistChain: Promise<void> = Promise.resolve();
  private bytes = 0;
  private frames = 0;
  private maxTimer: NodeJS.Timeout | null = null;

  constructor(
    private ws: WebSocket,
    _req: IncomingMessage,
    private meetingId: string,
    private ownerId: string,
  ) {
    ws.on("message", (data, isBinary) => this.onMessage(data, isBinary).catch((e) => this.fail("internal", e)));
    ws.on("close", () => this.onClose());
    ws.on("error", () => {});
  }

  private send(m: ServerMessage) {
    if (this.ws.readyState === this.ws.OPEN) this.ws.send(JSON.stringify(m));
  }

  private async onMessage(data: RawData, isBinary: boolean) {
    if (isBinary) {
      if (this.state !== "recording" || !this.stt) return; // late audio after stop is dropped
      const buf = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer);
      if (buf.length % 2 !== 0) return;
      this.bytes += buf.length;
      this.frames++;
      this.stt.sendAudio(buf);
      return;
    }

    let parsed;
    try {
      parsed = ClientMessage.safeParse(JSON.parse(data.toString()));
    } catch {
      return this.send({ type: "error", code: "bad_json", message: "Invalid JSON" });
    }
    if (!parsed.success) return this.send({ type: "error", code: "bad_message", message: parsed.error.message });
    const msg = parsed.data;

    switch (msg.type) {
      case "ping":
        return this.send({ type: "pong", t: msg.t });
      case "start":
        return this.start(msg.meetingId);
      case "stop":
        return this.stop("client");
      case "highlight": {
        if (!this.meeting) return;
        const h = { id: crypto.randomUUID(), offsetMs: msg.offsetMs, label: msg.label ?? null, createdAt: new Date().toISOString() };
        await repo.addHighlight(this.meetingId, h);
        return this.send({ type: "highlight.saved", highlight: h });
      }
    }
  }

  private async start(meetingId: string) {
    if (this.state !== "await_start") return this.send({ type: "error", code: "duplicate_start", message: "Already started" });
    if (meetingId !== this.meetingId) return this.fail("meeting_mismatch", new Error("Ticket is for another meeting"));
    const m = await repo.getMeeting(meetingId);
    if (!m || m.ownerId !== this.ownerId) return this.fail("not_found", new Error("Meeting not found"));
    if (!["created", "failed", "interrupted"].includes(m.status) || active.has(meetingId))
      return this.fail("bad_state", new Error(`Meeting is ${m.status}; start a new meeting to record again`));

    this.meeting = m;
    active.set(meetingId, this);
    this.state = "recording";
    await repo.updateMeeting(meetingId, { status: "connecting" });
    this.send({ type: "status", status: "connecting" });

    const stt = createSttStream({ language: m.language });
    this.stt = stt;
    stt.onResult = (r) => {
      const { finals, interim, revision } = this.engine.ingest(r);
      for (const s of finals) this.send({ type: "transcript", kind: "final", segmentId: s.id, ...pick(s), revision });
      if (finals.length) {
        this.persistChain = this.persistChain.then(() => repo.addSegments(meetingId, finals)).catch((e) => console.error("[ws] persist", e));
        // clear the preview row
        this.send({ type: "transcript", kind: "interim", segmentId: "interim", startMs: 0, endMs: 0, speaker: "", speakerId: null, text: "", revision });
      }
      if (interim) this.send({ type: "transcript", kind: "interim", segmentId: "interim", ...interim, revision });
    };
    stt.onError = (e) => {
      console.error(`[stt] ${meetingId}: ${e.message}`);
      if (this.state === "recording") {
        this.send({ type: "error", code: "stt_error", message: e.message });
        void this.stop("stt_error");
      }
    };

    try {
      await stt.ready;
    } catch (e) {
      this.state = "done";
      active.delete(meetingId);
      await repo.updateMeeting(meetingId, { status: "failed" });
      return this.fail("stt_unavailable", e);
    }

    const startedAt = new Date().toISOString();
    await repo.updateMeeting(meetingId, { status: "recording", startedAt });
    this.maxTimer = setTimeout(() => void this.stop("max_length"), config.maxRecordingMs);
    this.send({ type: "ready", meetingId, sttProvider: stt.provider });
    this.send({ type: "status", status: "recording" });
    console.log(`[ws] ${meetingId} recording via ${stt.provider}`);
  }

  /** Stop sequence (§06): stop accepting audio → finalize provider → drain → freeze transcript → notes. */
  private async stop(reason: string) {
    if (this.state !== "recording") return;
    this.state = "stopping";
    if (this.maxTimer) clearTimeout(this.maxTimer);
    await repo.updateMeeting(this.meetingId, { status: "stopping" });
    this.send({ type: "status", status: "stopping", detail: reason });

    const drained = (await this.stt?.finish(5000)) ?? true;
    await this.persistChain;

    const segs = await repo.getSegments(this.meetingId);
    const incomplete = !drained || reason !== "client";
    await repo.updateMeeting(this.meetingId, {
      endedAt: new Date().toISOString(),
      transcriptVersion: (this.meeting?.transcriptVersion ?? 0) + 1,
      incomplete,
      status: "processing",
    });
    this.send({ type: "stopped", transcriptComplete: !incomplete, segmentCount: segs.length });
    this.send({ type: "status", status: "processing" });
    console.log(`[ws] ${this.meetingId} stopped (${reason}) frames=${this.frames} bytes=${this.bytes} segments=${segs.length}`);
    active.delete(this.meetingId);
    this.state = "done";

    const ok = await runNotesJob(this.meetingId);
    if (ok) {
      this.send({ type: "notes.ready", meetingId: this.meetingId });
      this.send({ type: "status", status: "ready" });
    } else {
      const n = await repo.getNotes(this.meetingId);
      this.send({ type: "notes.failed", meetingId: this.meetingId, error: n?.error ?? "unknown" });
      this.send({ type: "status", status: "notes_failed" });
    }
  }

  private onClose() {
    // Client vanished mid-recording: finalize best-effort, mark incomplete, still produce notes.
    if (this.state === "recording") void this.stop("client_disconnected");
    else if (this.state === "await_start") this.stt?.abort();
  }

  private fail(code: string, e: unknown) {
    const message = e instanceof Error ? e.message : String(e);
    this.send({ type: "error", code, message });
    this.ws.close(1011, code);
  }
}

const pick = (s: Segment) => ({ startMs: s.startMs, endMs: s.endMs, speaker: s.speaker, speakerId: s.speakerId, text: s.text });
