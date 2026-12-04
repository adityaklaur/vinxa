import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import cors from "cors";
import { z } from "zod";
import { config } from "./config.ts";
import { requireOwner } from "./auth.ts";
import { repoKind } from "./store/index.ts";
import { meetings } from "./routes/meetings.ts";
import { resolvePublicNotes } from "./services/share.ts";
import { askPastMeetings } from "./services/ask.ts";
import { attachGateway } from "./ws/gateway.ts";
import { startRetentionSweeper } from "./services/retention.ts";

const app = express();
app.disable("x-powered-by");
app.use(cors({ origin: config.webOrigins }));
app.use(express.json({ limit: "100kb" }));

app.get("/health", (_req, res) =>
  res.json({
    ok: true,
    stt: config.deepgramKey ? `deepgram:${config.deepgramModel}` : "mock",
    sttConfig: {
      defaultLanguage: config.defaultLanguage,
      diarizeModel: config.diarizeModel,
      endpointingMs: config.endpointingMs,
      defaultKeyterms: config.defaultKeyterms.length,
      echoGuard: config.echoGuard,
      refinement: config.refinementEnabled && !!config.deepgramKey,
      resumeGraceSec: config.resumeGraceMs / 1000,
    },
    protocols: [1, 2],
    llm: config.llmProvider,
    db: repoKind,
    auth: config.authMode,
  }),
);

app.use("/api/meetings", meetings);

// Stretch: ask questions of past meetings
app.post("/api/ask", requireOwner, async (req, res) => {
  const body = z.object({ question: z.string().trim().min(3).max(500) }).safeParse(req.body);
  if (!body.success) return res.status(400).json({ error: "invalid_request" });
  try {
    res.json(await askPastMeetings(req.ownerId!, body.data.question));
  } catch (e: any) {
    res.status(e?.status ?? 502).json({ error: e?.message ?? "ask_failed" });
  }
});

// Public, read-only. Tiny in-memory rate limit per IP.
const hits = new Map<string, { n: number; t: number }>();
app.get("/api/public/notes/:token", async (req, res) => {
  const ip = req.ip ?? "?";
  const h = hits.get(ip);
  const now = Date.now();
  if (h && now - h.t < 60_000) {
    if (++h.n > 120) return res.status(429).json({ error: "rate_limited" });
  } else hits.set(ip, { n: 1, t: now });

  res.set({ "Cache-Control": "no-store", "X-Robots-Tag": "noindex", "Referrer-Policy": "no-referrer" });
  const notes = await resolvePublicNotes(String(req.params.token));
  if (!notes) return res.status(404).json({ error: "not_found_or_expired" });
  res.json(notes);
});

// Dev harness + audio-kit static files (lets you test end-to-end without the Next.js app).
const here = path.dirname(fileURLToPath(import.meta.url));
app.use("/audio-kit", express.static(path.resolve(here, "../../../packages/audio-kit/public")));
app.use("/", express.static(path.resolve(here, "../public")));
app.get("/s/:token", (_req, res) => {
  res.set({ "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Robots-Tag": "noindex" });
  res.sendFile(path.resolve(here, "../public/share.html"));
});

app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  console.error("[api]", err);
  res.status(500).json({ error: "internal" });
});

startRetentionSweeper();
const server = http.createServer(app);
attachGateway(server);
server.listen(config.port, "0.0.0.0", () => {
  console.log(
    `Vinxa API on :${config.port}  stt=${config.deepgramKey ? "deepgram" : "MOCK"}  llm=${config.llmProvider}  db=${repoKind}  auth=${config.authMode}`,
  );
});
