/**
 * End-to-end smoke test against a running API (mock STT works; real Deepgram needs real speech).
 *   node tests/e2e-mock.mjs [http://localhost:8080]
 * Streams 30 s of (silent) PCM faster than real time, stops, waits for notes, shares, reads the public link, revokes it.
 */
import WebSocket from "../node_modules/ws/wrapper.mjs";

const API = process.argv[2] ?? "http://localhost:8080";
const j = async (path, init = {}) => {
  const r = await fetch(API + path, { ...init, headers: { "content-type": "application/json", ...init.headers } });
  const body = r.status === 204 ? null : await r.json().catch(() => null);
  return { status: r.status, body };
};
const assert = (c, m) => {
  if (!c) {
    console.error("FAIL:", m);
    process.exit(1);
  }
  console.log("ok -", m);
};

const health = await j("/health");
console.log("health", health.body);

const bad = await j("/api/meetings", { method: "POST", body: JSON.stringify({ title: "x", sourceMode: "mic" }) });
assert(bad.status === 400, "meeting without consent is rejected");

const created = await j("/api/meetings", {
  method: "POST",
  body: JSON.stringify({ title: "E2E pricing sync", sourceMode: "mic", consentConfirmed: true }),
});
assert(created.status === 201, "meeting created");
const id = created.body.meetingId;

const early = await j(`/api/meetings/${id}/share`, { method: "POST", body: "{}" });
assert(early.status === 409, "cannot share before notes exist");

const { body: t } = await j(`/api/meetings/${id}/ticket`, { method: "POST" });
const ws = new WebSocket(t.wsUrl.replace(/^ws:\/\/[^/]+/, API.replace(/^http/, "ws")));
const msgs = [];
ws.on("message", (d) => msgs.push(JSON.parse(d.toString())));
await new Promise((r) => ws.on("open", r));

const reuse = new WebSocket(t.wsUrl.replace(/^ws:\/\/[^/]+/, API.replace(/^http/, "ws")));
const reuseResult = await new Promise((r) => {
  reuse.on("unexpected-response", (_q, res) => r(res.statusCode));
  reuse.on("open", () => r("opened"));
  reuse.on("error", () => {});
});
assert(reuseResult === 401, "ticket is single-use");

ws.send(JSON.stringify({ type: "start", meetingId: id, codec: "linear16", sampleRate: 16000 }));
const waitFor = (type, ms = 20000) =>
  new Promise((res, rej) => {
    const t0 = Date.now();
    const iv = setInterval(() => {
      const m = msgs.find((x) => x.type === type);
      if (m) clearInterval(iv), res(m);
      else if (Date.now() - t0 > ms) clearInterval(iv), rej(new Error(`timeout waiting for ${type}; got ${msgs.map((x) => x.type)}`));
    }, 20);
  });
const ready = await waitFor("ready");
assert(true, `ready via ${ready.sttProvider}`);

const frame = Buffer.alloc(3200);
for (let i = 0; i < 300; i++) {
  ws.send(frame);
  if (i % 20 === 0) await new Promise((r) => setTimeout(r, 5));
}
ws.send(JSON.stringify({ type: "highlight", offsetMs: 12000, label: "pricing" }));
await new Promise((r) => setTimeout(r, 300));
ws.send(JSON.stringify({ type: "stop", lastFrameSeq: 299 }));

const stopped = await waitFor("stopped");
const finals = msgs.filter((m) => m.type === "transcript" && m.kind === "final");
const interims = msgs.filter((m) => m.type === "transcript" && m.kind === "interim" && m.text);
console.log(`   finals=${finals.length} interims=${interims.length} stopped=${JSON.stringify(stopped)}`);
if (ready.sttProvider === "mock") {
  assert(finals.length >= 5, "final transcript lines streamed");
  assert(interims.length > 0, "interim previews streamed");
  assert(new Set(finals.map((f) => f.speaker)).size === 2, "two speaker labels");
  assert(finals.every((f, i) => i === 0 || f.startMs >= finals[i - 1].startMs), "timestamps ordered");
  assert(new Set(finals.map((f) => f.segmentId)).size === finals.length, "segment ids unique");
}
const notesMsg = await Promise.race([waitFor("notes.ready", 60000), waitFor("notes.failed", 60000)]);
assert(notesMsg.type === "notes.ready", "notes generated");

const { body: detail } = await j(`/api/meetings/${id}`);
assert(detail.meeting.status === "ready", "meeting status ready");
assert(detail.highlights.length === 1, "highlight stored");
console.log("   notes:", JSON.stringify({ d: detail.notes.decisions, a: detail.notes.actionItems, g: detail.notes.generator }, null, 0));
const segIds = new Set(detail.segments.map((s) => s.id));
const allEv = [...detail.notes.summary, ...detail.notes.decisions, ...detail.notes.actionItems, ...detail.notes.openQuestions].flatMap((i) => i.evidence);
assert(allEv.every((e) => segIds.has(e)), "every evidence id exists in the transcript");

const share = await j(`/api/meetings/${id}/share`, { method: "POST", body: "{}" });
assert(share.status === 201, "share link created");
const token = share.body.token;
const pub = await j(`/api/public/notes/${token}`);
assert(pub.status === 200 && pub.body.title === "E2E pricing sync", "public notes readable");
assert(!("segments" in pub.body) && !("ownerId" in pub.body) && !JSON.stringify(pub.body).includes(id), "public view leaks no transcript/owner/meeting id");

const write = await fetch(`${API}/api/public/notes/${token}`, { method: "POST" });
assert(write.status === 404, "public route has no write method");

const del = await j(`/api/meetings/${id}/share/${share.body.linkId}`, { method: "DELETE" });
assert(del.status === 204, "share revoked");
assert((await j(`/api/public/notes/${token}`)).status === 404, "revoked link returns 404");
assert((await j(`/api/public/notes/not-a-real-token-aaaaaaaaaaaaaaaa`)).status === 404, "bogus token returns 404");

const md = await fetch(`${API}/api/meetings/${id}/markdown`).then((r) => r.text());
assert(md.startsWith("# E2E pricing sync"), "markdown export");

ws.close();
console.log("\nALL PASSED");
process.exit(0);
