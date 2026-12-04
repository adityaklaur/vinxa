# Build notes / progress log

Owner of this part: backend, streaming and audio. The frontend is built by a teammate (see FRONTEND_INTEGRATION.md).

## 2026-12-04: session 1

### Done
- [x] Monorepo with npm workspaces: `apps/api`, `packages/contracts`, `packages/audio-kit`, `supabase/migrations`
- [x] **Contracts** (`packages/contracts`): shared types and Zod schemas for REST and the WebSocket protocol, matching blueprint §05/§09
- [x] **WebSocket gateway**: 60 s single-use tickets, Origin allowlist, 64 KB frame cap, one session per meeting, state machine `created → connecting → recording → stopping → processing → ready/notes_failed`, late audio after stop is dropped, a client disconnect still finalizes and generates notes (marked `incomplete`)
- [x] **Deepgram adapter** (raw ws): nova-3, linear16 16 kHz, interim results, diarize, smart_format, endpointing 300, KeepAlive every 4 s, Finalize + CloseStream drain with a 5 s timeout
- [x] **Mock STT**: used when there's no Deepgram key. It "hears" a scripted 2-person pricing conversation, timed by the audio received, so the frontend can be built without keys
- [x] **Transcript engine**: speaker/pause/length line splitting, stable `seg_NNNN` IDs, a watermark that deduplicates re-sent finals, interim preview kept separate from finals, `Unknown` speaker never invented
- [x] **Notes service**: Claude (`claude-opus-5-5`, low effort, structured output via Zod, server-side refusal fallback) or OpenAI (strict json_schema), plus an offline keyword fallback. Prompt-injection-safe system prompt; evidence IDs validated against the frozen transcript with one retry, unknown IDs stripped; "empty" status when there is no speech; idempotent per meeting
- [x] **Sharing**: 32-byte base64url token, only the SHA-256 is stored, 30-day default expiry, revoke, public projection (no transcript, owner or meeting id), `no-store`/`noindex`/`no-referrer`, per-IP rate limit
- [x] **REST**: create/list/get/delete meeting, ticket, notes retry, share/revoke, rename speakers, highlights, markdown export
- [x] **Storage**: JSON-file repo (zero setup) and a Supabase repo, chosen by env. SQL migration with RLS
- [x] **Auth**: `dev` mode (single demo user, no login) or `supabase` mode (Bearer JWT checked via Supabase; owner check on every route, 404 for other owners' meetings)
- [x] **Audio kit**: AudioWorklet (mono mix → 2× Butterworth low-pass → fractional resample to 16 kHz → 100 ms Int16 frames + level), recorder for mic / tab / tab+mic with gain mixing and a zero-gain sink, the tab is requested first inside the click gesture, the no-tab-audio check, track-ended handling, a flush of the last partial frame on stop. Socket client with backpressure (drops frames above 64 KB buffered and counts them), `VinxaRecording` controller, `useVinxaRecording` React hook
- [x] **Stretch features (backend done)**: live highlights, ask past meetings (LLM over the owner's transcripts with citations), multi-language (`language` passed to Deepgram), action-item webhook export (server-configured URL only, HMAC-signed)
- [x] **Test page** at `http://localhost:8080/` and share page `/s/:token`, so the full flow can be tested without the Next app
- [x] **Tests**: 5 unit tests (transcript engine) plus a 22-check e2e over a real WebSocket. All passing in mock mode
- [x] Bug found and fixed: the worklet read past the buffer at exactly 48 kHz (NaN audio). Verified by simulation that a 440 Hz tone comes out at 440 Hz / 16 kHz from both 48 k and 44.1 k input

### Not yet verified (needs keys or a real browser)
- [ ] Real Deepgram streaming + diarization quality (needs `DEEPGRAM_API_KEY`)
- [ ] Claude/OpenAI notes path end to end (needs an LLM key). The code typechecks, but no live call has run yet
- [ ] Supabase repo + auth against a real project
- [ ] Real mic/tab capture in Chrome and Edge (the worklet math was only tested in a Node simulation)
- [ ] Speech-to-visible latency measurement (blueprint §12). No number is claimed yet

### Next
- Deployment config (Render for the API, Vercel for the web app) once the hosting choice is confirmed
- Latency measurement script and test (30 phrases, median/p95)
- Help integrate with the frontend once `apps/web` lands

## 2026-12-04: session 1, continued
- Keys received. **Deepgram key rejected** (401 INVALID_AUTH on a real transcription call), so it is commented out in `.env` and STT stays in mock mode. **OpenAI key valid but the account has no credits** (429), so notes fail and the Retry path was exercised.
- Added **Gemini** as a notes provider through Google's OpenAI-compatible endpoint (default `gemini-3.5-flash`). Auto-selected when `GEMINI_API_KEY` is set. Not yet tested with a real key.
- Still waiting on: a valid Deepgram secret, a Gemini key (or OpenAI credit), Supabase URL + secret key, and the frontend files.
- Second set of keys: **Gemini works**, with notes in about 5 s on `gemini-3.5-flash` (2.5-flash is retired for new users). Gemini needed a fix: it rejects JSON schemas with array-length bounds, so those are dropped for Gemini and arrays are trimmed in code. **Deepgram still rejected** (401 on US and EU endpoints). **Supabase key works**, but the tables were not created yet; the migration SQL needs running in the SQL Editor. Set `AUTH_MODE=dev` (Supabase as the database, no login) until the frontend has sign-in.
- **Deepgram key #3 works.** Added `tests/live-stream.mjs`, which streams audio through the API in real time and measures lag. Test: a synthetic two-voice conversation (macOS `say`, about 29 s), real Deepgram nova-3, Gemini notes:
  - **Interim (words appear while speaking): median 490 ms, p95 694 ms, max 735 ms.** Under 2 s.
  - Final lines: median about 1.0 s. One outlier at 5 s, where Deepgram merged two utterances into one final; the interim preview covered the gap.
  - Speaker 1 and Speaker 2 separated correctly. Stop to notes ready: 6.3 s.
  - Measured server-side, from audio sent to event received. Browser capture and rendering add roughly 100–250 ms. The 30-phrase human test in Chrome and Edge is still to do.
  - Deepgram dropped "rupees" once in the full run (seen in its raw output). Possible fix: nova-3 `keyterm` prompting for demo words.
- Supabase tables still not created (PGRST205). The SQL was re-copied to the clipboard.
- **Supabase is live.** Ran `001_init.sql` and `002_grants.sql`; the second was needed because new Supabase projects don't auto-grant tables to `service_role` (error 42501). Auth stays `dev` (no login) for now.
- **Full stack run with all real services** (Deepgram + Gemini + Supabase): interim lag median 452 ms, p95 702 ms; two speakers correct; stop to notes 9.5 s, close to the 10 s target. Share, revoke and no-leak checks pass on Supabase. Silent audio gives an empty transcript, the "empty" notes status, and still a shareable page.

## 2026-12-04: frontend integration (`../vinxa-web frontend`)
- The teammate's Next.js app is now wired to the real backend (`.env.local` points at :8080). Its components and design were kept; `src/lib/backend.ts` adapts the API's response shapes.
- **Bugs fixed in the frontend:**
  - The consent dialog was never rendered, so Record did nothing.
  - Tab capture was requested after page navigation and network calls. Chrome needs a user click for the tab picker, so tab mode would have failed. Capture now starts inside the Record click (`src/lib/audio/captureSession.ts`) and survives navigation, with frames buffered until the socket is ready.
  - The mic was requested before the tab (same click-expiry problem in tab+mic mode).
  - On Stop, capture was torn down without flushing the last partial frame, losing the final words. It now flushes, then sends stop.
  - The worklet used a one-pole filter and an ever-growing array; it is replaced with the tested worklet.
  - Revoke used the hard-coded id `sh_demo_1`; it now uses the real link id.
  - Interim (live draft) rows never cleared; they now clear on each final line and on an empty interim.
  - Highlights were local only; they are now saved to the server and reloaded.
  - Refreshing mid-meeting would try to reconnect (the ticket returns 409); it now shows the transcript and waits for notes.
  - Past-meetings list said "Notes ready" for every meeting; it now shows the real status.
  - Share page shows the cited excerpt when an evidence chip is clicked; added a favicon.
  - `reactStrictMode` is off, because its dev double-mount would stop the live capture.
- **Backend change:** transcript events now also carry a numeric `speakerId`.
- **Real-Chrome E2E** (`tests/browser-e2e.mjs`, Chrome's fake mic playing `tests/fixtures/two-voice-pricing.wav`): record → live transcript (first line at about 3.6 s, speakers correct) → stop → Gemini notes (decision, action item with owner and due date, open question; Stop to notes view 11.1 s, of which Gemini took 8.7 s) → share opened in a separate browser context, read-only → revoke makes the link show "invalid" → history shows "Notes ready". No console errors except the favicon 404, now fixed.
  - Test-only quirk: Chrome needs `--disable-features=AudioServiceSandbox` to read the fake-mic WAV on macOS.
- Deleted the 9 test meetings from Supabase so the demo history starts empty.
- **Still to do:** a human two-person test in Chrome and Edge (tab mode especially), deployment (Render + Vercel), and the notes-latency watch (Gemini took 5.5–8.7 s in these runs, about 11 s end to end in the UI, so consider a faster model if it keeps creeping up).

## 2026-12-04 — running alongside another session
- Another Claude Code session was using ports 8080/3000 (test mode: no LLM, no Supabase) and has edited backend code (echoGuard, refine, retention, migration 003).
- Ran the real setup side by side: API on :8081 (`PORT=8081 WEB_ORIGIN=http://localhost:3001,... npm run dev:api`), frontend on :3001 with `NEXT_DIST_DIR=.next-3001 NEXT_PUBLIC_API_URL=http://localhost:8081 NEXT_PUBLIC_WS_URL=ws://localhost:8081/ws npx next dev -p 3001`.
- Frontend `next.config.mjs` now reads `distDir` from `NEXT_DIST_DIR` so two dev servers do not share `.next`; `/.next-*/` added to .gitignore.
- API warns: `supabase/migrations/003_transcription_quality.sql` not applied — refinement/word timings disabled until run in the Supabase SQL Editor.

## 2026-12-04: session 2 — transcription accuracy and diarization

Branch `feat/transcription-accuracy`. The frontend now lives in this repo at `apps/web`. Full write-up: [TRANSCRIPTION_IMPROVEMENTS.md](TRANSCRIPTION_IMPROVEMENTS.md).

### Done
- [x] Evaluation harness (`eval/`): 10 synthetic scenarios; WER, CER, DER, cpWER, latency, lost frames, cost; real-time streaming through the real API; browser E2E with Chrome
- [x] Baseline measured on real Deepgram: mean WER 23.8%, Hindi 100%, network drop 64% frames lost
- [x] Language per meeting (en, en-IN, hi, hinglish → `multi` + endpointing 100); vocabulary → Deepgram keyterms (+ live `Configure`)
- [x] Capture v2: mic and tab never mixed (ChannelMerger → 2-channel worklet), Kaiser-sinc resampler (≥75 dB alias rejection), per-source frames on a shared seq clock
- [x] Protocol 2: tagged frames, per-source STT streams, speaker registry ("You" for the local mic), per-word speaker splits, ack + bounded replay + resume tickets, gap fill, STT reconnect epochs, diagnostics
- [x] Echo guard for tab+mic (word-level, shared clock); refinement echo filtering at word level
- [x] Confidence metadata (word `c`, batch `sc`, `speakerUncertain`), notes prompt markers, UI underline / "?"
- [x] Optional consented refinement: encrypted temporary audio, Deepgram batch v2, edited lines kept, refined notes, audio always deleted
- [x] Transcript correction API + UI; notes regenerate on request
- [x] Frontend: language/vocabulary/refinement settings, protocol-2 socket with reconnect, multi-row interims, server labels, diagnostics, refinement banner
- [x] After: mean WER 2.5%, Hindi 2.6%, Hinglish 12.7%, network drop 0 frames lost; legacy clients unchanged

### Open
- [ ] Apply `supabase/migrations/003_transcription_quality.sql` to the Supabase project
- [ ] Evaluate on consented real recordings (`eval/README.md`); A/B "voice" vs "raw" mic processing on real hardware
- [ ] Click through tab+mic in a real browser (Chrome cannot fake tab capture in automation)
