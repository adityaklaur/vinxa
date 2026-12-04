# Vinxa Web: backend, streaming and audio kit

A browser app that records from the microphone or a shared meeting tab, streams a live transcript with speaker labels, and produces shareable notes when the call ends. Nothing to install.

```
apps/api/              Node + Express + ws: REST API, WebSocket gateway, STT, notes, sharing
  public/              Plain test page (/) and share page (/s/:token), used before the real UI exists
packages/contracts/    Shared TypeScript types + Zod schemas (REST + WebSocket protocol)
packages/audio-kit/    Browser capture (mic / tab / tab+mic), PCM worklet, socket client, React hook
supabase/migrations/   Postgres schema + RLS (apply 001, 002 and 003 in order)
tests/                 End-to-end smoke test (protocol 1) + protocol-2 resume/gap integration tests
eval/                  Accuracy evaluation: synthetic dataset, WER/CER/DER/cpWER/latency runner, browser E2E
scripts/               sync-frontend.mjs: copies the worklet/recorder/frame codec into the Next.js repo
```

**Transcription quality:** what was wrong, what changed, and before/after measurements are in
**[TRANSCRIPTION_IMPROVEMENTS.md](TRANSCRIPTION_IMPROVEMENTS.md)**.

The frontend (Next.js) lives in `apps/web`: `npm run dev:web` → http://localhost:3000 (set `NEXT_PUBLIC_API_URL=http://localhost:8080` in `apps/web/.env.local`). See **[FRONTEND_INTEGRATION.md](FRONTEND_INTEGRATION.md)**.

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
| `SUPABASE_URL` + `SUPABASE_SECRET_KEY` | Postgres persistence + Supabase Auth (apply `supabase/migrations/*.sql` in order; `003` adds word timings, confidence, corrections and refinement) |
| `ACTION_WEBHOOK_URL` | Export action items to Jira / Azure DevOps via webhook |

`GET /health` shows which mode each piece is in, plus the transcription settings in effect (`sttConfig`) and the
supported socket protocols.

### Transcription settings

| Setting | Where | Default |
|---|---|---|
| Spoken language: `en`, `en-IN`, `hi`, `hinglish` | per meeting (`language`), else `DEFAULT_LANGUAGE` | `en` |
| Vocabulary (names, products, jargon → Deepgram keyterms) | per meeting (`vocabulary`, ≤100 terms) + `DEEPGRAM_DEFAULT_KEYTERMS` | none |
| tab+mic: who is on the mic | per meeting `localSpeakerMode`: `single` (labelled "You") or `diarize` | `single` |
| Echo guard (tab+mic) | `ECHO_GUARD` | on |
| Reconnect grace / gap fill | `WS_RESUME_GRACE_SEC` / `MAX_GAP_FILL_SEC` | 45 s / 30 s |
| Post-meeting refinement | per meeting, **explicit consent** (`refinement`); server switch `REFINEMENT_ENABLED`; `AUDIO_RETENTION_HOURS` | allowed, off per meeting; 24 h max |
| Low-confidence marking | `LOW_CONFIDENCE_THRESHOLD` (notes), `NEXT_PUBLIC_LOW_CONFIDENCE` (UI) | 0.6 |

## Tests

```bash
npm test                                   # API unit tests: transcript engine, echo guard, Deepgram params,
                                           #   refinement mapping, encrypted retention, frame codec (35)
npm run test:eval-lib                      # metric implementations + shipped worklet/resampler (22)
npm run dev:api & node tests/e2e-mock.mjs  # full flow over a real WebSocket, protocol 1 (22 checks)
API_URL=http://localhost:8080 npm run test:integration   # protocol 2: forced disconnect → resume, gaps, acks
node scripts/sync-frontend.mjs --check     # frontend copies of the capture code are current
```

Accuracy evaluation (needs a **real** `DEEPGRAM_API_KEY`; the runner refuses to score mock STT): see
[eval/README.md](eval/README.md).

## How a recording flows

1. `POST /api/meetings {title, sourceMode, consentConfirmed:true}` returns `meetingId`.
2. `POST /api/meetings/:id/ticket` returns a 60-second, single-use `wsUrl`.
3. The browser opens the WS and sends `{"type":"start",...}`. The server opens Deepgram and replies `ready`.
4. The browser sends 100 ms binary frames (16 kHz mono s16le).
   - **Protocol 2** (current clients, `start {protocol:2, sources:["mic","tab"]}`): every frame has an 8-byte header (source + sequence number on a shared meeting clock). Mic and tab are **never mixed**. Each source gets its own Deepgram stream; in tab+mic the mic is labelled "You" and the tab is diarized. The server sends per-source `interim` rows, `final` `transcript` events (`seg_mic_0007` / `seg_tab_0003`, with words, confidence and a `speakerUncertain` flag), `ack` every second and `diagnostics` every 2 s.
   - **Protocol 1** (old clients): raw untagged frames, one mixed stream, one interim row. Still supported unchanged.
   - If the socket drops, the client gets a resume ticket (`POST /ticket {resume:true}`), reconnects, and resends from `ready.resumeFrom`. The server keeps the recording for `WS_RESUME_GRACE_SEC`.
5. The browser sends `{"type":"stop"}`. The server sends Finalize and CloseStream to Deepgram, waits up to 5 s for it to drain, freezes the transcript, then sends `stopped`.
6. The notes job runs the LLM with a JSON schema. Every evidence ID is validated against the frozen transcript, with one retry. The server then sends `notes.ready` (or `notes.failed`; a retry endpoint exists).
7. `POST /api/meetings/:id/share` returns `/s/<token>`. Only the SHA-256 of the token is stored. `GET /api/public/notes/:token` returns only title, times and notes.

8. *(Optional, consented)* Refinement: the encrypted retained audio is re-transcribed in batch, replacing the live transcript (edited lines are kept). Notes are regenerated and marked refined, and the audio is deleted.

Correct a line afterwards: `PATCH /api/meetings/:id/segments/:segId {text?, speaker?}` (the response includes `notesStale`; regenerate with `POST /notes/retry`).

## Latency

Measured on 2026-12-04 against real Deepgram with synthetic speech streamed in real time
(`eval/results/improved-*.json`):
- Interim lag: median ~430 ms; worst-scenario p95 875 ms.
- Finals: arrive at sentence ends, p50 0.4–1.9 s depending on turn length.
- Stop → notes: ~0.35 s with heuristic notes; 5.5–8 s with Gemini.

These are synthetic, single-machine numbers; real networks add their round-trip time.
