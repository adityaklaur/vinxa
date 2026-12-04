/**
 * Real-STT test: streams a raw 16 kHz mono s16le file through the API in REAL TIME (100 ms frames)
 * and measures server-side transcript lag.
 *   node tests/live-stream.mjs <file.raw> [http://localhost:8080]
 * Lag = time the event arrived − (stream start + audio offset of the last word in it).
 * Excludes browser capture/encoding (~100–150 ms) and UI rendering, so real speech-to-screen is a bit higher.
 */
import fs from "node:fs";
import WebSocket from "../node_modules/ws/wrapper.mjs";

const file = process.argv[2];
const API = process.argv[3] ?? "http://localhost:8080";
const pcm = fs.readFileSync(file);
const j = async (p, init = {}) => (await fetch(API + p, { ...init, headers: { "content-type": "application/json" } })).json();

const { meetingId } = await j("/api/meetings", {
  method: "POST",
  body: JSON.stringify({ title: "Live STT test: launch pricing", sourceMode: "mic", consentConfirmed: true }),
});
const { wsUrl } = await j(`/api/meetings/${meetingId}/ticket`, { method: "POST" });
const ws = new WebSocket(wsUrl.replace(/^ws:\/\/[^/]+/, API.replace(/^http/, "ws")));
await new Promise((r) => ws.on("open", r));

let t0 = 0;
const interimLag = [];
const finalLag = [];
const finals = [];
let resolveDone;
const done = new Promise((r) => (resolveDone = r));
ws.on("message", (d) => {
  const m = JSON.parse(d.toString());
  const now = performance.now();
  if (m.type === "ready") console.log("ready:", m.sttProvider);
  if (m.type === "transcript" && m.text) {
    const lag = now - (t0 + m.endMs);
    (m.kind === "final" ? finalLag : interimLag).push(lag);
    if (m.kind === "final") {
      finals.push(m);
      console.log(`  ${String((m.startMs / 1000).toFixed(1)).padStart(5)}s  ${m.speaker.padEnd(10)} ${m.text}   [final lag ${Math.round(lag)} ms]`);
    }
  }
  if (m.type === "error") console.log("ERROR", m);
  if (m.type === "notes.ready" || m.type === "notes.failed") resolveDone(m);
});
ws.send(JSON.stringify({ type: "start", meetingId, codec: "linear16", sampleRate: 16000 }));
await new Promise((r) => {
  const iv = setInterval(() => {}, 1000);
  ws.on("message", (d) => JSON.parse(d.toString()).type === "ready" && (clearInterval(iv), r()));
});

// real-time pacing: frame k is sent at t0 + (k+1)*100 ms (when it would be complete in a live recorder)
t0 = performance.now();
for (let k = 0, off = 0; off < pcm.length; k++, off += 3200) {
  const due = t0 + (k + 1) * 100;
  const wait = due - performance.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  ws.send(pcm.subarray(off, off + 3200));
}
const stopAt = performance.now();
ws.send(JSON.stringify({ type: "stop" }));
const end = await done;
const notesAt = performance.now();

const stats = (a) => {
  const s = [...a].sort((x, y) => x - y);
  const q = (p) => Math.round(s[Math.min(s.length - 1, Math.floor(p * s.length))]);
  return s.length ? `n=${s.length} median=${q(0.5)}ms p95=${q(0.95)}ms max=${Math.round(s[s.length - 1])}ms` : "n=0";
};
console.log("\nInterim lag (words visible while speaking):", stats(interimLag));
console.log("Final lag   (line locked in):             ", stats(finalLag));
console.log("Speakers:", [...new Set(finals.map((f) => f.speaker))].join(", "));
console.log(`Stop → ${end.type}: ${Math.round(notesAt - stopAt)} ms`);
const detail = await j(`/api/meetings/${meetingId}`);
console.log("\nDecisions:", JSON.stringify(detail.notes?.decisions?.map((d) => d.text)));
console.log("Actions:  ", JSON.stringify(detail.notes?.actionItems?.map((a) => `${a.task} | ${a.owner} | ${a.dueDate}`)));
console.log("Generator:", detail.notes?.generator, "| meeting:", meetingId);
ws.close();
process.exit(0);
