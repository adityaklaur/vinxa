/**
 * Integration: the shipped audio-kit client (VinxaSocket, protocol 2) against a running API.
 *   API_URL=http://localhost:8091 npx tsx --test tests/socket-resume.test.ts
 * Uses whatever STT the server has (mock is fine: this tests transport — seq tracking, ack trimming, forced
 * disconnect → resume ticket → resend from ready.resumeFrom — not recognition accuracy).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { VinxaApi, VinxaSocket } from "../packages/audio-kit/src/session.ts";
import type { ServerMessage } from "../packages/contracts/src/index.ts";

const API = process.env.API_URL ?? "http://localhost:8091";
const tone = (seq: number) => {
  const a = new Int16Array(1600);
  for (let i = 0; i < a.length; i++) a[i] = Math.round(3000 * Math.sin((2 * Math.PI * 220 * (seq * 1600 + i)) / 16000));
  return a.buffer;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("tab+mic: forced disconnect mid-recording loses no frames and duplicates none", { timeout: 60_000 }, async () => {
  const api = new VinxaApi({ apiUrl: API });
  const { meetingId } = await api.createMeeting({ title: "resume test", sourceMode: "tab+mic", consentConfirmed: true, language: "en" });
  const { socket } = await VinxaSocket.open(api, meetingId, { protocol: 2, sources: ["mic", "tab"] });
  const msgs: ServerMessage[] = [];
  socket.on((m) => msgs.push(m));

  const TOTAL = 80; // 8 s of audio, sent in real time
  for (let seq = 0; seq < TOTAL; seq++) {
    socket.sendSourceFrame("mic", tone(seq), seq);
    socket.sendSourceFrame("tab", tone(seq), seq);
    if (seq === 30) (socket as any).ws.close(4001, "test: simulated network drop"); // bypasses close(): unexpected
    await sleep(100);
  }
  assert.ok(socket.reconnects >= 1, "client reconnected");
  assert.ok(msgs.some((m) => m.type === "error" && m.code === "socket_reconnecting"));
  // wait for a diagnostics push that has seen everything
  const deadline = Date.now() + 8000;
  let diag: any = null;
  while (Date.now() < deadline) {
    diag = [...msgs].reverse().find((m) => m.type === "diagnostics");
    if (diag && diag.sources.mic.framesReceived >= TOTAL && diag.sources.tab.framesReceived >= TOTAL) break;
    await sleep(250);
  }
  for (const src of ["mic", "tab"] as const) {
    assert.equal(diag.sources[src].framesReceived, TOTAL, `${src}: every frame arrived once`);
    assert.equal(diag.sources[src].framesMissing, 0, `${src}: no gap`);
  }
  assert.equal(socket.stats.dropped, 0);
  const r = await socket.stop();
  assert.equal(r.notesReady, true);
  const detail = await api.getMeeting(meetingId);
  assert.equal(detail.meeting.status, "ready");
  assert.equal(detail.meeting.incomplete, false);
});

test("ack trims the client queue (memory stays bounded while connected)", { timeout: 30_000 }, async () => {
  const api = new VinxaApi({ apiUrl: API });
  const { meetingId } = await api.createMeeting({ title: "ack test", sourceMode: "mic", consentConfirmed: true });
  const { socket } = await VinxaSocket.open(api, meetingId, { protocol: 2, sources: ["mic"] });
  for (let seq = 0; seq < 40; seq++) {
    socket.sendSourceFrame("mic", tone(seq), seq);
    await sleep(100);
  }
  await sleep(1500);
  assert.ok(socket.stats.unacked <= 15, `unacked ${socket.stats.unacked}`);
  assert.equal(socket.stats.queued, 0);
  await socket.stop();
});

test("server: gaps are filled with silence and counted, duplicates are dropped (raw protocol-2 frames)", { timeout: 30_000 }, async () => {
  const { encodeFrame } = await import("../packages/contracts/src/frame.ts");
  const api = new VinxaApi({ apiUrl: API });
  const { meetingId } = await api.createMeeting({ title: "gap test", sourceMode: "mic", consentConfirmed: true });
  const { wsUrl } = await api.ticket(meetingId);
  const ws = new WebSocket(wsUrl);
  const msgs: any[] = [];
  ws.onmessage = (e) => typeof e.data === "string" && msgs.push(JSON.parse(e.data));
  await new Promise((r) => (ws.onopen = r));
  ws.send(JSON.stringify({ type: "start", meetingId, codec: "linear16", sampleRate: 16000, protocol: 2, sources: ["mic"] }));
  while (!msgs.some((m) => m.type === "ready")) await sleep(50);
  const seqs = [0, 1, 2, 3, 4, 4, 3, 10, 11, 12]; // 5–9 missing, 4 and 3 repeated
  for (const s of seqs) {
    ws.send(encodeFrame("mic", s, tone(s)));
    await sleep(100);
  }
  const deadline = Date.now() + 6000;
  let d: any;
  while (Date.now() < deadline) {
    d = [...msgs].reverse().find((m) => m.type === "diagnostics")?.sources.mic;
    if (d && d.framesReceived >= 8) break;
    await sleep(200);
  }
  assert.equal(d.framesReceived, 8);
  assert.equal(d.framesMissing, 5);
  assert.equal(d.framesDuplicate, 2);
  const ack = [...msgs].reverse().find((m) => m.type === "ack");
  assert.equal(ack.seq.mic, 12, "ack = highest contiguous seq after gap fill");
  ws.send(JSON.stringify({ type: "stop", lastFrameSeq: 12 }));
  while (!msgs.some((m) => m.type === "notes.ready" || m.type === "notes.failed")) await sleep(100);
  ws.close();
});
