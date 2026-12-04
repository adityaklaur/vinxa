/**
 * Raw WebSocket adapter for Deepgram live streaming (blueprint §05).
 * Credentials stay on the server; the browser never talks to Deepgram.
 */
import WebSocket from "ws";
import { config } from "../../config.ts";
import type { SttResult } from "../transcript.ts";
import type { SttOptions, SttStream } from "./types.ts";

const KEEPALIVE_MS = 4000;

export function createDeepgramStream(opts: SttOptions): SttStream {
  const params = new URLSearchParams({
    model: config.deepgramModel,
    encoding: "linear16",
    sample_rate: "16000",
    channels: "1",
    interim_results: "true",
    diarize: "true",
    punctuate: "true",
    smart_format: "true",
    endpointing: "300",
    utterance_end_ms: "1000",
    vad_events: "true",
  });
  params.set("language", opts.language || "en");

  const ws = new WebSocket(`wss://api.deepgram.com/v1/listen?${params}`, {
    headers: { Authorization: `Token ${config.deepgramKey}` },
  });

  let lastAudioAt = Date.now();
  let closed = false;
  const pending: Buffer[] = [];
  let resolveClosed!: () => void;
  const closedP = new Promise<void>((r) => (resolveClosed = r));

  const stream: SttStream = {
    provider: `deepgram:${config.deepgramModel}`,
    ready: new Promise<void>((resolve, reject) => {
      ws.once("open", () => {
        for (const b of pending.splice(0)) ws.send(b);
        resolve();
      });
      ws.once("unexpected-response", (_req, res) => {
        reject(new Error(`Deepgram rejected connection: HTTP ${res.statusCode}`));
      });
      ws.once("error", reject);
    }),
    sendAudio(pcm) {
      lastAudioAt = Date.now();
      if (ws.readyState === WebSocket.OPEN) ws.send(pcm);
      else if (ws.readyState === WebSocket.CONNECTING) pending.push(pcm);
    },
    async finish(timeoutMs = 5000) {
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
      if (!closed) ws.terminate();
    },
    onResult: () => {},
    onError: () => {},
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
      const r: SttResult = {
        isFinal: !!msg.is_final,
        speechFinal: !!msg.speech_final,
        words: alt.words ?? [],
        transcript: alt.transcript ?? "",
      };
      stream.onResult(r);
    } else if (msg.type === "Error" || msg.err_code) {
      stream.onError(new Error(`Deepgram: ${msg.description ?? msg.err_msg ?? "error"}`));
    }
  });
  ws.on("error", (e) => stream.onError(e instanceof Error ? e : new Error(String(e))));
  ws.on("close", (code, reason) => {
    closed = true;
    clearInterval(keepalive);
    if (code !== 1000 && code !== 1005) stream.onError(new Error(`Deepgram closed ${code} ${reason}`));
    resolveClosed();
  });

  return stream;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
