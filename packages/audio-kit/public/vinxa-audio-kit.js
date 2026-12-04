// src/recorder.ts
var CaptureError = class extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
};
function captureSupport() {
  const md = typeof navigator !== "undefined" ? navigator.mediaDevices : void 0;
  return {
    mic: !!md?.getUserMedia,
    tab: !!md?.getDisplayMedia,
    worklet: typeof AudioWorkletNode !== "undefined",
    secureContext: typeof window !== "undefined" && window.isSecureContext
  };
}
var VinxaRecorder = class {
  constructor(opts) {
    this.opts = opts;
  }
  ctx = null;
  node = null;
  streams = [];
  startedAt = 0;
  stopped = false;
  /** Elapsed recording time in ms — use for highlight offsets and the timer. */
  get elapsedMs() {
    return this.startedAt ? performance.now() - this.startedAt : 0;
  }
  async start() {
    const sup = captureSupport();
    if (!sup.secureContext) throw new CaptureError("unsupported", "Recording needs HTTPS (or localhost).");
    if (!sup.worklet) throw new CaptureError("unsupported", "This browser lacks AudioWorklet. Use desktop Chrome or Edge.");
    const { source } = this.opts;
    const tabP = source === "mic" ? null : navigator.mediaDevices.getDisplayMedia({
      video: true,
      // required by the API; never processed or sent
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      // Chrome/Edge hints: prefer tabs and include tab audio by default
      preferCurrentTab: false,
      selfBrowserSurface: "exclude",
      systemAudio: "include",
      surfaceSwitching: "exclude"
    });
    this.ctx = new AudioContext({ latencyHint: "interactive" });
    try {
      let tab = null;
      if (tabP) {
        try {
          tab = await tabP;
        } catch (e) {
          throw e?.name === "NotAllowedError" ? new CaptureError("cancelled", "Tab sharing was cancelled or blocked.") : new CaptureError("unknown", e?.message ?? "Could not share the tab.");
        }
        if (!tab.getAudioTracks().length) {
          tab.getTracks().forEach((t) => t.stop());
          throw new CaptureError(
            "no_tab_audio",
            'No tab audio. Pick a "Chrome tab" (not a window or screen) and tick "Also share tab audio".'
          );
        }
        tab.getVideoTracks().forEach((t) => t.stop());
        this.streams.push(tab);
      }
      let mic = null;
      if (source !== "tab") {
        try {
          mic = await navigator.mediaDevices.getUserMedia({
            audio: {
              echoCancellation: true,
              noiseSuppression: true,
              autoGainControl: true,
              ...this.opts.micDeviceId ? { deviceId: { exact: this.opts.micDeviceId } } : {}
            },
            video: false
          });
        } catch (e) {
          throw e?.name === "NotAllowedError" ? new CaptureError("permission_denied", "Microphone permission was denied. Allow it from the address bar and retry.") : new CaptureError("no_microphone", e?.message ?? "No microphone found.");
        }
        this.streams.push(mic);
      }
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
  async stop() {
    if (this.node && !this.stopped) {
      const node = this.node;
      await new Promise((resolve) => {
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
  async cleanup() {
    this.node?.port.close();
    this.node?.disconnect();
    this.streams.forEach((s) => s.getTracks().forEach((t) => t.stop()));
    this.streams = [];
    if (this.ctx && this.ctx.state !== "closed") await this.ctx.close().catch(() => {
    });
    this.node = null;
    this.ctx = null;
  }
};

// src/session.ts
var MAX_BUFFERED = 64 * 1024;
var VinxaApi = class {
  constructor(o) {
    this.o = o;
  }
  async req(path, init = {}) {
    const token = await this.o.getToken?.();
    const r = await fetch(this.o.apiUrl.replace(/\/$/, "") + path, {
      ...init,
      headers: {
        ...init.body ? { "content-type": "application/json" } : {},
        ...token ? { authorization: `Bearer ${token}` } : {},
        ...init.headers
      }
    });
    if (!r.ok) {
      const body = await r.json().catch(() => ({}));
      throw Object.assign(new Error(body.error ?? `HTTP ${r.status}`), { status: r.status, body });
    }
    if (r.status === 204) return void 0;
    return r.headers.get("content-type")?.includes("json") ? r.json() : r.text();
  }
  createMeeting(body) {
    return this.req("/api/meetings", { method: "POST", body: JSON.stringify(body) });
  }
  listMeetings(limit = 20, offset = 0) {
    return this.req(`/api/meetings?limit=${limit}&offset=${offset}`);
  }
  getMeeting(id) {
    return this.req(`/api/meetings/${id}`);
  }
  deleteMeeting(id) {
    return this.req(`/api/meetings/${id}`, { method: "DELETE" });
  }
  ticket(id) {
    return this.req(`/api/meetings/${id}/ticket`, { method: "POST" });
  }
  retryNotes(id) {
    return this.req(`/api/meetings/${id}/notes/retry`, { method: "POST" });
  }
  share(id, ttlDays = 30) {
    return this.req(`/api/meetings/${id}/share`, {
      method: "POST",
      body: JSON.stringify({ ttlDays })
    });
  }
  revokeShare(id, linkId) {
    return this.req(`/api/meetings/${id}/share/${linkId}`, { method: "DELETE" });
  }
  renameSpeakers(id, names) {
    return this.req(`/api/meetings/${id}/speakers`, {
      method: "PUT",
      body: JSON.stringify({ names })
    });
  }
  markdown(id) {
    return this.req(`/api/meetings/${id}/markdown`);
  }
  exportActions(id, indexes) {
    return this.req(`/api/meetings/${id}/actions/export`, {
      method: "POST",
      body: JSON.stringify({ indexes })
    });
  }
  ask(question) {
    return this.req("/api/ask", {
      method: "POST",
      body: JSON.stringify({ question })
    });
  }
  publicNotes(token) {
    return this.req(`/api/public/notes/${encodeURIComponent(token)}`);
  }
};
var VinxaSocket = class _VinxaSocket {
  ws;
  handlers = /* @__PURE__ */ new Set();
  lastSeq = -1;
  dropped = 0;
  sent = 0;
  static async open(api, meetingId) {
    const { wsUrl } = await api.ticket(meetingId);
    const s = new _VinxaSocket();
    s.ws = new WebSocket(wsUrl);
    s.ws.binaryType = "arraybuffer";
    s.ws.onmessage = (e) => {
      if (typeof e.data !== "string") return;
      const m = JSON.parse(e.data);
      s.handlers.forEach((h) => h(m));
    };
    const sttProvider = await new Promise((resolve, reject) => {
      const off = s.on((m) => {
        if (m.type === "ready") off(), resolve(m.sttProvider);
        if (m.type === "error") off(), reject(new Error(m.message));
      });
      s.ws.onopen = () => s.ws.send(JSON.stringify({ type: "start", meetingId, codec: "linear16", sampleRate: 16e3 }));
      s.ws.onerror = () => reject(new Error("Could not connect to the Vinxa server."));
      s.ws.onclose = (e) => reject(new Error(`Connection closed (${e.code})`));
    });
    s.ws.onclose = (e) => s.handlers.forEach((h) => h({ type: "error", code: "socket_closed", message: `Connection closed (${e.code})` }));
    return { socket: s, sttProvider };
  }
  on(h) {
    this.handlers.add(h);
    return () => void this.handlers.delete(h);
  }
  get connected() {
    return this.ws?.readyState === WebSocket.OPEN;
  }
  /** Backpressure: if >2 s of audio is queued, drop the frame and count it instead of buffering forever. */
  sendFrame(pcm, seq) {
    if (this.ws.readyState !== WebSocket.OPEN) return;
    if (this.ws.bufferedAmount > MAX_BUFFERED) {
      this.dropped++;
      return;
    }
    this.ws.send(pcm);
    this.sent++;
    this.lastSeq = seq;
  }
  highlight(offsetMs, label) {
    if (this.connected) this.ws.send(JSON.stringify({ type: "highlight", offsetMs: Math.round(offsetMs), label }));
  }
  /** Call AFTER recorder.stop() so the flushed last frame is sent first. */
  stop() {
    return new Promise((resolve) => {
      const off = this.on((m) => {
        if (m.type === "notes.ready") off(), resolve({ notesReady: true }), this.ws.close(1e3);
        if (m.type === "notes.failed") off(), resolve({ notesReady: false, error: m.error }), this.ws.close(1e3);
      });
      this.ws.send(JSON.stringify({ type: "stop", lastFrameSeq: Math.max(this.lastSeq, 0) }));
    });
  }
  close() {
    this.ws?.close(1e3);
  }
};

// src/transcript.ts
var TranscriptState = class {
  finals = [];
  interim = null;
  ids = /* @__PURE__ */ new Set();
  apply(m) {
    if (m.type !== "transcript") return false;
    if (m.kind === "final") {
      if (this.ids.has(m.segmentId)) return false;
      this.ids.add(m.segmentId);
      this.finals.push({ id: m.segmentId, startMs: m.startMs, endMs: m.endMs, speaker: m.speaker, text: m.text, final: true });
    } else {
      this.interim = m.text ? { id: "interim", startMs: m.startMs, endMs: m.endMs, speaker: m.speaker, text: m.text, final: false } : null;
    }
    return true;
  }
  get lines() {
    return this.interim ? [...this.finals, this.interim] : this.finals;
  }
};
var formatOffset = (ms) => {
  const s = Math.max(0, Math.floor(ms / 1e3));
  const h = Math.floor(s / 3600);
  const mm = String(Math.floor(s % 3600 / 60)).padStart(2, "0");
  const ss = String(s % 60).padStart(2, "0");
  return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
};

// src/controller.ts
var VinxaRecording = class {
  constructor(api, workletUrl = "/worklets/pcm-worklet.js") {
    this.api = api;
    this.workletUrl = workletUrl;
  }
  recorder = null;
  socket = null;
  transcript = new TranscriptState();
  tick = null;
  listeners = /* @__PURE__ */ new Set();
  snapshot = initial();
  subscribe(fn) {
    this.listeners.add(fn);
    fn(this.snapshot);
    return () => void this.listeners.delete(fn);
  }
  set(p) {
    this.snapshot = { ...this.snapshot, ...p };
    this.listeners.forEach((l) => l(this.snapshot));
  }
  /** Call directly from the Record button's click handler (browser permission rules). */
  async start(o) {
    if (this.snapshot.phase === "starting" || this.snapshot.phase === "recording") return;
    this.transcript = new TranscriptState();
    this.set({ ...initial(), phase: "starting" });
    const pending = [];
    const rec = new VinxaRecorder({
      source: o.source,
      workletUrl: this.workletUrl,
      micDeviceId: o.micDeviceId,
      onFrame: (pcm, seq) => this.socket ? this.socket.sendFrame(pcm, seq) : pending.length < 50 && pending.push({ pcm, seq }),
      onLevel: (level) => this.set({ level }),
      onEnded: (reason) => {
        if (this.snapshot.phase === "recording") {
          this.set({ error: { code: reason, message: reason === "tab_sharing_stopped" ? "Tab sharing stopped \u2014 recording ended." : "Audio source ended \u2014 recording ended." } });
          void this.stop();
        }
      }
    });
    this.recorder = rec;
    const captureP = rec.start();
    try {
      const { meetingId } = await this.api.createMeeting({
        title: o.title || "Untitled meeting",
        sourceMode: o.source,
        consentConfirmed: true,
        language: o.language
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
        250
      );
      this.set({ phase: "recording", sttProvider, connection: "live" });
    } catch (e) {
      await captureP.catch(() => {
      });
      await rec.stop();
      this.socket?.close();
      const err = e instanceof CaptureError ? { code: e.code, message: e.message } : { code: "start_failed", message: e?.message ?? String(e) };
      this.set({ phase: "error", error: err });
    }
  }
  highlight(label) {
    if (this.recorder && this.socket) this.socket.highlight(this.recorder.elapsedMs, label);
  }
  async stop() {
    if (this.snapshot.phase !== "recording") return;
    this.set({ phase: "stopping" });
    if (this.tick) clearInterval(this.tick);
    await this.recorder?.stop();
    this.set({ level: 0 });
    if (!this.socket) return this.set({ phase: "error" });
    const waiting = this.socket.stop();
    const off = this.socket.on((m) => m.type === "stopped" && this.set({ phase: "processing" }));
    const r = await waiting;
    off();
    this.set({ phase: r.notesReady ? "ready" : "notes_failed", connection: "closed", ...r.error ? { error: { code: "notes_failed", message: r.error } } : {} });
  }
};
var initial = () => ({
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
  connection: "idle"
});
export {
  CaptureError,
  TranscriptState,
  VinxaApi,
  VinxaRecorder,
  VinxaRecording,
  VinxaSocket,
  captureSupport,
  formatOffset
};
