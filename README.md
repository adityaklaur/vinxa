# Vinxa Web: backend, streaming and audio kit

A browser app that records from the microphone or a shared meeting tab, streams a live transcript with speaker labels, and produces shareable notes when the call ends. Nothing to install.

```
apps/api/              Node + Express + ws: REST API, WebSocket gateway, STT, notes, sharing
  public/              Plain test page (/) and share page (/s/:token), used before the real UI exists
packages/contracts/    Shared TypeScript types + Zod schemas (REST + WebSocket protocol)
packages/audio-kit/    Browser capture (mic / tab / tab+mic), PCM worklet, socket client, React hook
supabase/migrations/   Postgres schema + RLS
tests/                 End-to-end smoke test
```

The frontend (Next.js, `apps/web`) is built separately. See **[FRONTEND_INTEGRATION.md](FRONTEND_INTEGRATION.md)**.

## Run it (no keys needed)

```bash
npm install
npm run dev:api              # http://localhost:8080
```

Open http://localhost:8080 in Chrome or Edge to see the test page. With no keys set:
- **STT = mock.** You'll see a scripted two-person conversation, timed to the audio you stream. This is not real recognition.
- **LLM = heuristic.** Keyword-based notes.
- **DB = JSON file** in `apps/api/data/`.
- **Auth = dev.** No login; everyone is the single demo user.

Each piece switches to the real service as soon as its key is set (see `.env.example`). Copy it to `apps/api/.env`.

| Key | Turns on |
|---|---|
| `DEEPGRAM_API_KEY` | Real live transcription + diarization (Nova-3) |
| `ANTHROPIC_API_KEY`, `GEMINI_API_KEY` or `OPENAI_API_KEY` | AI summary, decisions, action items; "Ask past meetings" |
| `SUPABASE_URL` + `SUPABASE_SECRET_KEY` | Postgres persistence + Supabase Auth (apply `supabase/migrations/001_init.sql` first) |
| `ACTION_WEBHOOK_URL` | Export action items to Jira / Azure DevOps via webhook |

`GET /health` shows which mode each piece is in.

## Tests

```bash
npm test                                   # transcript engine unit tests
npm run dev:api & node tests/e2e-mock.mjs  # full flow over a real WebSocket (22 checks)
```

## How a recording flows

1. `POST /api/meetings {title, sourceMode, consentConfirmed:true}` returns `meetingId`.
2. `POST /api/meetings/:id/ticket` returns a 60-second, single-use `wsUrl`.
3. The browser opens the WS and sends `{"type":"start",...}`. The server opens Deepgram and replies `ready`.
4. The browser sends 100 ms binary frames (16 kHz mono s16le). The server forwards them to Deepgram and sends back `transcript` events: `interim` (a replaceable preview row) and `final` (a stable `seg_NNNN` line with a speaker label and a timestamp).
5. The browser sends `{"type":"stop"}`. The server sends Finalize and CloseStream to Deepgram, waits up to 5 s for it to drain, freezes the transcript, then sends `stopped`.
6. The notes job runs the LLM with a JSON schema. Every evidence ID is validated against the frozen transcript, with one retry. The server then sends `notes.ready` (or `notes.failed`; a retry endpoint exists).
7. `POST /api/meetings/:id/share` returns `/s/<token>`. Only the SHA-256 of the token is stored. `GET /api/public/notes/:token` returns only title, times and notes.

## Latency

Measured lag hasn't been tested yet. It needs a real Deepgram key and a browser. The design budget from blueprint §12 is about 0.75–1.8 s. Don't quote a number on stage until it has been measured.
