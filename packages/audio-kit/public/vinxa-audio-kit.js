// src/recorder.ts
var sourcesFor = (mode) => mode === "mic" ? ["mic"] : mode === "tab" ? ["tab"] : ["mic", "tab"];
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
    this.sources = sourcesFor(opts.source);
  }
  ctx = null;
  node = null;
  streams = [];
  startedAt = 0;
  stopped = false;
  captured = 0;
  stats = { sampleRate: 0, glitches: 0, glitchFrames: 0 };
  sources;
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
        const voice = (this.opts.micProcessing ?? "voice") === "voice";
        try {
          mic = await navigator.mediaDevices.getUserMedia({
            audio: {
              echoCancellation: voice,
              noiseSuppression: voice,
              autoGainControl: voice,
              channelCount: 1,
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
      const node = new AudioWorkletNode(ctx, "vinxa-pcm", {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        channelCount: 2,
        channelCountMode: "explicit",
        channelInterpretation: "discrete",
        processorOptions: { sources: this.sources }
      });
      this.node = node;
      const merger = ctx.createChannelMerger(2);
      if (mic) ctx.createMediaStreamSource(new MediaStream(mic.getAudioTracks())).connect(merger, 0, 0);
      if (tab) ctx.createMediaStreamSource(new MediaStream(tab.getAudioTracks())).connect(merger, 0, 1);
      merger.connect(node);
      const sink = ctx.createGain();
      sink.gain.value = 0;
      node.connect(sink).connect(ctx.destination);
      const legacySource = this.sources[0];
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
      const describe = (s) => {
        const t = s?.getAudioTracks()[0];
        return t ? { settings: t.getSettings(), label: t.label } : void 0;
      };
      this.stats = { ...this.stats, sampleRate: ctx.sampleRate, mic: describe(mic), tab: describe(tab) };
      this.opts.onStats?.(this.stats);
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

// ../contracts/src/frame.ts
var AUDIO = {
  sampleRate: 16e3,
  frameMs: 100,
  samplesPerFrame: 1600,
  bytesPerFrame: 3200,
  maxBufferedBytes: 64 * 1024,
  // ~2 s of PCM in the socket's send buffer
  frameHeaderBytes: 8
};
var SOURCE_CODE = { mic: 0, tab: 1 };
function encodeFrame(source, seq, pcm, last = false) {
  const body = pcm instanceof Uint8Array ? pcm : new Uint8Array(pcm);
  const out = new Uint8Array(AUDIO.frameHeaderBytes + body.byteLength);
  const dv = new DataView(out.buffer);
  out[0] = 86;
  out[1] = 50;
  out[2] = SOURCE_CODE[source];
  out[3] = last ? 1 : 0;
  dv.setUint32(4, seq >>> 0, true);
  out.set(body, AUDIO.frameHeaderBytes);
  return out;
}

// src/session.ts
var MAX_BUFFERED = 64 * 1024;
var MAX_UNACKED_PER_SOURCE = 300;
var RECONNECT_DELAYS = [250, 500, 1e3, 2e3, 4e3, 8e3, 8e3, 8e3, 8e3];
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
  /** resume: re-attach to a recording whose socket dropped (the server keeps it alive for a grace period). */
  ticket(id, resume = false) {
    return this.req(`/api/meetings/${id}/ticket`, { method: "POST", ...resume ? { body: JSON.stringify({ resume: true }) } : {} });
  }
  /** Correct one transcript segment's text and/or speaker. The original text is kept server-side. */
  correctSegment(id, segmentId, body) {
    return this.req(`/api/meetings/${id}/segments/${encodeURIComponent(segmentId)}`, {
      method: "PATCH",
      body: JSON.stringify(body)
    });
  }
  setVocabulary(id, terms) {
    return this.req(`/api/meetings/${id}/vocabulary`, { method: "PUT", body: JSON.stringify({ terms }) });
  }
  /** Re-run post-meeting refinement (only while retained audio still exists). */
  refine(id) {
    return this.req(`/api/meetings/${id}/refine`, { method: "POST" });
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
  constructor(api, meetingId, o) {
    this.api = api;
    this.meetingId = meetingId;
    this.protocol = o.protocol ?? 2;
    this.sources = o.sources?.length ? o.sources : ["mic"];
  }
  ws = null;
  handlers = /* @__PURE__ */ new Set();
  lastSeq = -1;
  queue = [];
  pump = null;
  stopping = false;
  closedByUs = false;
  reconnectAttempt = 0;
  protocol;
  sources;
  sttProvider = "";
  state = "connecting";
  dropped = 0;
  sent = 0;
  reconnects = 0;
  static async open(api, meetingId, o = {}) {
    const s = new _VinxaSocket(api, meetingId, o);
    await s.connect(false);
    s.pump = setInterval(() => s.flush(), 50);
    return { socket: s, sttProvider: s.sttProvider };
  }
  emit(m) {
    this.handlers.forEach((h) => h(m));
  }
  setState(state) {
    if (this.state === state) return;
    this.state = state;
  }
  /** Open a socket and wait for `ready`. With resume, re-attaches to the live recording and resends. */
  async connect(resume) {
    const { wsUrl } = await this.api.ticket(this.meetingId, resume);
    const ws = new WebSocket(wsUrl);
    ws.binaryType = "arraybuffer";
    this.ws = ws;
    ws.onmessage = (e) => {
      if (typeof e.data !== "string") return;
      const m = JSON.parse(e.data);
      if (m.type === "ack") this.onAck(m.seq);
      this.emit(m);
    };
    await new Promise((resolve, reject) => {
      const off = this.on((m) => {
        if (m.type === "ready") {
          off();
          this.sttProvider = m.sttProvider;
          if (m.resumeFrom) this.rewind(m.resumeFrom);
          resolve();
        }
        if (m.type === "error") off(), reject(new Error(m.message));
      });
      ws.onopen = () => ws.send(
        JSON.stringify(
          this.protocol === 2 ? { type: "start", meetingId: this.meetingId, codec: "linear16", sampleRate: 16e3, protocol: 2, sources: this.sources, ...resume ? { resume: true } : {} } : { type: "start", meetingId: this.meetingId, codec: "linear16", sampleRate: 16e3 }
        )
      );
      ws.onerror = () => reject(new Error("Could not connect to the Vinxa server."));
      ws.onclose = (e) => reject(new Error(`Connection closed (${e.code})`));
    });
    this.setState("live");
    this.reconnectAttempt = 0;
    ws.onclose = (e) => this.onClose(e.code);
    this.flush();
  }
  onClose(code) {
    this.ws = null;
    if (this.closedByUs || this.state === "closed") return this.setState("closed");
    if (this.protocol !== 2) {
      this.setState("failed");
      return this.emit({ type: "error", code: "socket_closed", message: `Connection closed (${code})` });
    }
    void this.reconnect(code);
  }
  async reconnect(code) {
    this.setState("reconnecting");
    this.emit({ type: "error", code: "socket_reconnecting", message: `Connection lost (${code}); reconnecting\u2026` });
    while (!this.closedByUs) {
      const delay = RECONNECT_DELAYS[this.reconnectAttempt++];
      if (delay === void 0) break;
      await new Promise((r) => setTimeout(r, delay));
      if (typeof navigator !== "undefined" && navigator.onLine === false) continue;
      try {
        await this.connect(true);
        this.reconnects++;
        this.emit({ type: "status", status: "recording", detail: "reconnected" });
        return;
      } catch (e) {
        if (e?.status === 409) break;
      }
    }
    if (this.closedByUs) return;
    this.setState("failed");
    this.emit({ type: "error", code: "socket_closed", message: "Connection lost and could not be restored." });
  }
  /** The server confirmed receipt up to seq (per source): forget those frames. */
  onAck(seq) {
    this.queue = this.queue.filter((f) => !(f.sent && f.seq <= (seq[f.source] ?? -1)));
  }
  /** After (re)connect: the server expects these seqs next — resend anything from there on. */
  rewind(from) {
    this.queue = this.queue.filter((f) => f.seq >= (from[f.source] ?? 0));
    for (const f of this.queue) f.sent = false;
  }
  flush() {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN || this.state !== "live") return;
    for (const f of this.queue) {
      if (f.sent) continue;
      if (ws.bufferedAmount > MAX_BUFFERED) return;
      ws.send(f.bytes);
      f.sent = true;
      this.sent++;
    }
    if (this.protocol === 1) this.queue = [];
  }
  on(h) {
    this.handlers.add(h);
    return () => void this.handlers.delete(h);
  }
  get connected() {
    return this.ws?.readyState === WebSocket.OPEN && this.state === "live";
  }
  get stats() {
    let queued = 0;
    let unacked = 0;
    for (const f of this.queue) f.sent ? unacked++ : queued++;
    return { sent: this.sent, dropped: this.dropped, queued, unacked, reconnects: this.reconnects, state: this.state };
  }
  /** Protocol 2: queue one source frame (sent immediately when the socket keeps up). */
  sendSourceFrame(source, pcm, seq, last = false) {
    if (this.stopping) return;
    if (this.protocol === 1) return this.enqueue({ source, seq, bytes: new Uint8Array(pcm), sent: false });
    this.enqueue({ source, seq, bytes: encodeFrame(source, seq, pcm, last), sent: false });
  }
  /** Legacy protocol-1 API: one untagged stream. */
  sendFrame(pcm, seq) {
    this.sendSourceFrame(this.sources[0], pcm, seq);
  }
  enqueue(f) {
    this.queue.push(f);
    this.lastSeq = Math.max(this.lastSeq, f.seq);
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
  diagnostics(d) {
    if (this.connected && this.protocol === 2)
      this.ws.send(JSON.stringify({ type: "client.diagnostics", droppedFrames: this.dropped, bufferedFrames: this.stats.queued, ...d }));
  }
  /** Replace the recogniser vocabulary mid-meeting. */
  vocabulary(terms) {
    if (this.connected && this.protocol === 2) this.ws.send(JSON.stringify({ type: "vocabulary", terms }));
  }
  highlight(offsetMs, label) {
    if (this.connected) this.ws.send(JSON.stringify({ type: "highlight", offsetMs: Math.round(offsetMs), label }));
  }
  /**
   * Call AFTER recorder.stop() so the flushed last frame is queued first. Waits (≤ 20 s) for the queue to drain —
   * including through a reconnect — then asks the server to finalize.
   */
  async stop() {
    this.stopping = true;
    const deadline = Date.now() + 2e4;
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
      this.ws.send(JSON.stringify({ type: "stop", lastFrameSeq: Math.max(this.lastSeq, 0) }));
    });
  }
  close() {
    this.closedByUs = true;
    if (this.pump) clearInterval(this.pump);
    this.pump = null;
    this.setState("closed");
    this.ws?.close(1e3);
  }
};

// src/transcript.ts
var TranscriptState = class {
  finals = [];
  interims = /* @__PURE__ */ new Map();
  ids = /* @__PURE__ */ new Set();
  apply(m) {
    if (m.type === "interim") {
      this.interims.set(
        m.source,
        m.segments.map((r) => ({ id: r.id, startMs: r.startMs, endMs: r.endMs, speaker: r.speaker, speakerId: r.speakerId, text: r.text, final: false, source: r.source, words: r.words }))
      );
      return true;
    }
    if (m.type !== "transcript") return false;
    if (m.kind === "final") {
      if (this.ids.has(m.segmentId)) return false;
      this.ids.add(m.segmentId);
      const line = {
        id: m.segmentId,
        startMs: m.startMs,
        endMs: m.endMs,
        speaker: m.speaker,
        speakerId: m.speakerId,
        text: m.text,
        final: true,
        source: m.source,
        words: m.words,
        confidence: m.confidence,
        speakerUncertain: m.speakerUncertain
      };
      let i = this.finals.length;
      while (i > 0 && this.finals[i - 1].startMs > line.startMs) i--;
      this.finals.splice(i, 0, line);
    } else {
      this.interims.set("legacy", m.text ? [{ id: "interim", startMs: m.startMs, endMs: m.endMs, speaker: m.speaker, speakerId: m.speakerId, text: m.text, final: false }] : []);
    }
    return true;
  }
  get interim() {
    return [...this.interims.values()].flat().sort((a, b) => a.startMs - b.startMs);
  }
  get lines() {
    const live = this.interim;
    return live.length ? [...this.finals, ...live] : this.finals;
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
    const early = [];
    const levels = {};
    const stats = /* @__PURE__ */ new Map();
    const legacySource = sourcesFor(o.source)[0];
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
        else if (early.length < 300) early.push(f);
      },
      onLevel: (level, source) => {
        levels[source] = level;
        this.set({ levels: { ...levels }, level: Math.max(...Object.values(levels).map((v) => v ?? 0)) });
      },
      onStats: (capture) => this.set({ capture }),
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
        language: o.language,
        vocabulary: o.vocabulary?.length ? o.vocabulary : void 0,
        localSpeakerMode: o.source === "tab+mic" ? o.localSpeakerMode : void 0,
        refinement: o.refinement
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
        if (++ticks % 20 === 0) {
          const sources = {};
          for (const [k, v] of stats) {
            const rms = Math.sqrt(v.sumSq / Math.max(1, v.frames));
            sources[k] = { rms: +rms.toFixed(4), peak: +v.peak.toFixed(3), clipPct: +(100 * v.clipped / Math.max(1, v.frames * 4800)).toFixed(3), frames: v.frames, status: rms < 5e-4 ? "silent" : v.peak >= 0.999 ? "clipping" : "ok" };
          }
          stats.clear();
          socket.diagnostics({ sampleRate: this.snapshot.capture?.sampleRate, sources });
        }
      }, 250);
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
  /** Update the recognition vocabulary mid-meeting (applied to the live streams). */
  setVocabulary(terms) {
    this.socket?.vocabulary(terms);
  }
  highlight(label) {
    if (this.recorder && this.socket) this.socket.highlight(this.recorder.capturedMs, label);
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
  levels: {},
  elapsedMs: 0,
  error: null,
  framesDropped: 0,
  connection: "idle",
  streams: {},
  diagnostics: null,
  socket: null,
  capture: null
});
export {
  CaptureError,
  TranscriptState,
  VinxaApi,
  VinxaRecorder,
  VinxaRecording,
  VinxaSocket,
  captureSupport,
  formatOffset,
  sourcesFor
};
