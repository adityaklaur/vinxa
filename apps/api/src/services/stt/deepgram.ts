/**
 * Raw WebSocket adapter for Deepgram live streaming. One instance = one audio source (mic or tab).
 * Credentials stay on the server; the browser never talks to Deepgram.
 */
import WebSocket from "ws";
import { config } from "../../config.ts";
import type { SttResult } from "../transcript.ts";
import { redactQuery, streamingQuery } from "./deepgramConfig.ts";
import type { SttOptions, SttStream } from "./types.ts";

const KEEPALIVE_MS = 4000;
/** Audio buffered while the provider socket is still connecting (bounded: ~10 s of 16 kHz PCM). */
const MAX_PENDING_BYTES = 10 * 32000;

export function createDeepgramStream(opts: SttOptions): SttStream {
  const params = streamingQuery({
    model: config.deepgramModel,
    language: opts.language,
    diarize: opts.diarize,
    diarizeModel: config.diarizeModel,
    keyterms: opts.keyterms,
    endpointingMs: config.endpointingMs,
  });
  console.log(`[stt] ${opts.tag ?? ""} deepgram ${redactQuery(params)}`);
  const ws = new WebSocket(`wss://api.deepgram.com/v1/listen?${params}`, {
    headers: { Authorization: `Token ${config.deepgramKey}` },
  });

  let lastAudioAt = Date.now();
  let closed = false;
  let intentional = false;
  const pending: Buffer[] = [];
  let pendingBytes = 0;
  let resolveClosed!: () => void;
  const closedP = new Promise<void>((r) => (resolveClosed = r));
  // provider-lag tracking: [stream audio end ms, wall clock when sent]
  let audioMs = 0;
  const sent: [number, number][] = [];

  const stream: SttStream = {
    provider: `deepgram:${config.deepgramModel}`,
    ready: new Promise<void>((resolve, reject) => {
      ws.once("open", () => {
        for (const b of pending.splice(0)) ws.send(b);
        pendingBytes = 0;
        resolve();
      });
      ws.once("unexpected-response", (_req, res) => {
        reject(new Error(`Deepgram rejected connection: HTTP ${res.statusCode} ${res.headers["dg-error"] ?? ""}`.trim()));
      });
      ws.once("error", reject);
    }),
    sendAudio(pcm) {
      lastAudioAt = Date.now();
      audioMs += pcm.length / 32;
      sent.push([audioMs, lastAudioAt]);
      if (sent.length > 600) sent.splice(0, sent.length - 600);
      if (ws.readyState === WebSocket.OPEN) ws.send(pcm);
      else if (ws.readyState === WebSocket.CONNECTING) {
        pending.push(pcm);
        pendingBytes += pcm.length;
        while (pendingBytes > MAX_PENDING_BYTES) pendingBytes -= pending.shift()!.length;
      }
    },
    configure(keyterms) {
      if (ws.readyState !== WebSocket.OPEN) return false;
      ws.send(JSON.stringify({ type: "Configure", keyterms }));
      return true;
    },
    async finish(timeoutMs = 5000) {
      intentional = true;
      if (closed) return true;
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "Finalize" }));
        ws.send(JSON.stringify({ type: "CloseStream" }));
      }
      const ok = await Promise.race([closedP.then(() => true), sleep(timeoutMs).then(() => false)]);
      if (!ok) stream.abort();
      return ok;
    },
    abort() {
      intentional = true;
      if (!closed) ws.terminate();
    },
    onResult: () => {},
    onError: () => {},
    onClose: () => {},
    onLag: () => {},
  };

  const keepalive = setInterval(() => {
    if (ws.readyState === WebSocket.OPEN && Date.now() - lastAudioAt > KEEPALIVE_MS - 500)
      ws.send(JSON.stringify({ type: "KeepAlive" }));
  }, KEEPALIVE_MS);

  ws.on("message", (data, isBinary) => {
    if (isBinary) return;
    let msg: any;
    try {
      msg = JSON.parse(data.toString());
    } catch {
      return;
    }
    if (msg.type === "Results") {
      const alt = msg.channel?.alternatives?.[0];
      if (!alt) return;
      const end = ((msg.start ?? 0) + (msg.duration ?? 0)) * 1000;
      const at = sent.find(([ms]) => ms >= end - 1);
      if (at && end > 0) stream.onLag(Date.now() - at[1]);
      const r: SttResult = {
        isFinal: !!msg.is_final,
        speechFinal: !!msg.speech_final,
        fromFinalize: !!msg.from_finalize,
        start: msg.start,
        duration: msg.duration,
        words: alt.words ?? [],
        transcript: alt.transcript ?? "",
      };
      stream.onResult(r);
    } else if (msg.type === "ConfigureFailure") {
      console.warn(`[stt] ${opts.tag ?? ""} Configure rejected: ${msg.code ?? msg.description ?? "unknown"}`);
    } else if (msg.type === "Error" || msg.err_code) {
      stream.onError(new Error(`Deepgram: ${msg.description ?? msg.err_msg ?? "error"}`));
    }
  });
  ws.on("error", (e) => stream.onError(e instanceof Error ? e : new Error(String(e))));
  ws.on("close", (code, reason) => {
    closed = true;
    clearInterval(keepalive);
    const unexpected = !intentional && code !== 1000;
    stream.onClose(unexpected, `${code} ${reason}`.trim());
    resolveClosed();
  });

  return stream;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
