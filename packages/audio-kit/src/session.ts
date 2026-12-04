/**
 * Client for the Vinxa API: REST helpers + the live WebSocket session (blueprint §05, §09).
 */
import type {
  CreateMeetingRequest,
  Meeting,
  MeetingDetail,
  PublicNotes,
  ServerMessage,
  ShareResponse,
  TicketResponse,
} from "@vinxa/contracts";

const MAX_BUFFERED = 64 * 1024; // ~2 s of PCM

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
  ticket(id: string) {
    return this.req<TicketResponse>(`/api/meetings/${id}/ticket`, { method: "POST" });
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

/** One recording's WebSocket. Open → (sendFrame…) → stop() → resolves when notes are ready or failed. */
export class VinxaSocket {
  private ws!: WebSocket;
  private handlers = new Set<Handler>();
  private lastSeq = -1;
  dropped = 0;
  sent = 0;

  static async open(api: VinxaApi, meetingId: string): Promise<{ socket: VinxaSocket; sttProvider: string }> {
    const { wsUrl } = await api.ticket(meetingId);
    const s = new VinxaSocket();
    s.ws = new WebSocket(wsUrl);
    s.ws.binaryType = "arraybuffer";
    s.ws.onmessage = (e) => {
      if (typeof e.data !== "string") return;
      const m = JSON.parse(e.data) as ServerMessage;
      s.handlers.forEach((h) => h(m));
    };
    const sttProvider = await new Promise<string>((resolve, reject) => {
      const off = s.on((m) => {
        if (m.type === "ready") off(), resolve(m.sttProvider);
        if (m.type === "error") off(), reject(new Error(m.message));
      });
      s.ws.onopen = () => s.ws.send(JSON.stringify({ type: "start", meetingId, codec: "linear16", sampleRate: 16000 }));
      s.ws.onerror = () => reject(new Error("Could not connect to the Vinxa server."));
      s.ws.onclose = (e) => reject(new Error(`Connection closed (${e.code})`));
    });
    s.ws.onclose = (e) => s.handlers.forEach((h) => h({ type: "error", code: "socket_closed", message: `Connection closed (${e.code})` }));
    return { socket: s, sttProvider };
  }

  on(h: Handler) {
    this.handlers.add(h);
    return () => void this.handlers.delete(h);
  }

  get connected() {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  /** Backpressure: if >2 s of audio is queued, drop the frame and count it instead of buffering forever. */
  sendFrame(pcm: ArrayBuffer, seq: number) {
    if (this.ws.readyState !== WebSocket.OPEN) return;
    if (this.ws.bufferedAmount > MAX_BUFFERED) {
      this.dropped++;
      return;
    }
    this.ws.send(pcm);
    this.sent++;
    this.lastSeq = seq;
  }

  highlight(offsetMs: number, label?: string) {
    if (this.connected) this.ws.send(JSON.stringify({ type: "highlight", offsetMs: Math.round(offsetMs), label }));
  }

  /** Call AFTER recorder.stop() so the flushed last frame is sent first. */
  stop(): Promise<{ notesReady: boolean; error?: string }> {
    return new Promise((resolve) => {
      const off = this.on((m) => {
        if (m.type === "notes.ready") off(), resolve({ notesReady: true }), this.ws.close(1000);
        if (m.type === "notes.failed") off(), resolve({ notesReady: false, error: m.error }), this.ws.close(1000);
      });
      this.ws.send(JSON.stringify({ type: "stop", lastFrameSeq: Math.max(this.lastSeq, 0) }));
    });
  }

  close() {
    this.ws?.close(1000);
  }
}
