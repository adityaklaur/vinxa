# Transcription accuracy and speaker diarization — what was wrong, what changed, what it measured

Branch `feat/transcription-accuracy` (backend baseline commit `0203503`, frontend baseline commit `9877831`, now
`apps/web`). Frontend paths below are relative to `apps/web`. Everything below was measured on 2026-12-04 against the **real Deepgram API**
(Nova-3) unless it says otherwise.

> **About the numbers.** The evaluation set is **synthetic**: macOS `say` voices (Rishi, Aman and Tara for
> en-IN, Lekha for Hindi, Samantha, Daniel, Karen and Moira) with scripted references, babble noise, simulated
> speaker echo and a simulated network outage. It is good at exposing pipeline bugs (lost frames, wrong
> language, misattributed sources, echo) and at comparing before and after on the same audio. It is **not**
> evidence of accuracy on real human meetings: TTS is cleaner, less overlapping and less accented than real
> speech. Real-world numbers need consented recordings (see `eval/README.md`). No mocked transcription is used
> in any accuracy number here: the runner refuses to score a server running the mock STT.

---

## 1. Summary

| | Baseline (original client and server) | After (protocol 2 client, new server) | Change |
|---|---|---|---|
| Mean WER, 10 scenarios | **23.8%** | **2.5%** | −21.3 pt |
| Mean DER | 27.8% | 12.9% | −14.9 pt |
| Mean cpWER (words *and* speakers right) | 35.7% | 22.1% | −13.6 pt |
| Hindi WER | 100% (37 of 38 words deleted) | 2.6% | language is now sent |
| Hinglish WER | 50.9% | 12.7% | `multi` + endpointing 100 |
| WER after a 3 s network drop | 68.3% (64% of frames lost) | 0.0% (0 frames lost, 1 resume) | resume + bounded queue |
| Technical English WER | 6.3% | 0.0% | keyterms |
| tab+mic: local speech labelled "You" | not possible (mono mix) | 100%, by source | source separation |
| tab+mic with speaker echo: duplicated words | 0 in the mix, **33 without the guard** once separated | 0 (26 leaked words removed) | echo guard |
| Worst interim p95 latency | 1762 ms | 875 ms | |
| stop→notes (heuristic, `LLM_PROVIDER=none`) | ~375 ms median | ~350 ms median | Gemini: 5.5–8.0 s |
| Streaming cost per meeting-hour (list price) | $0.41 | $0.41–0.55 per stream; tab+mic $0.85 | two streams, keyterms |

Two things did **not** improve, and why:

- **`en-in-tech` / `network-drop` DER stays ~50%.** The two en-IN voices (Rishi and Aman) are nearly
  identical TTS voices, and Deepgram's streaming diarizer merges them into one speaker on the raw API as well
  (§4.9). Optional refinement splits them into 2 speakers, but attribution stays poor (DER 47%). This is a
  model limit on this synthetic pair, not a pipeline bug.
- **Overlapped speech** loses the same 3 words before and after (`overlap-2spk` WER 5.9%). Deepgram drops
  them on the raw API too.

---

## 2. Root cause analysis (original code)

Files are cited at the **baseline** commits.

| # | Symptom | Root cause | Where |
|---|---|---|---|
| RC1 | Hindi and Hinglish transcripts empty or garbage | The web client never sent a language, so the server always used `language=en`. Nova-3 English deletes Hindi speech (37 of 38 words deleted). | frontend `src/app/page.tsx:80-84` (no `language` in `createMeeting`); `apps/api/src/routes/meetings.ts:26` (`?? "en"`); `apps/api/src/services/stt/deepgram.ts:26` |
| RC2 | Names, products and jargon misspelled ("super base", "Vinksa") | No keyterm prompting; the vocabulary had nowhere to go. | `apps/api/src/services/stt/deepgram.ts:13-26` |
| RC3 | Local user and remote speakers confused; "You" impossible | tab+mic mixed both sources at 0.5 gain into **one mono stream**, so one diarizer had to tell the local user apart from the remote voices on mixed audio. | `packages/audio-kit/src/recorder.ts:123-128`; the frontend copy is identical |
| RC4 | Live row shows the wrong speaker at turn changes | The interim row took a **majority vote** over all its words' speakers, so a 2-word reply after a 10-word turn was shown as the previous speaker. | `apps/api/src/services/transcript.ts:64,111-116` |
| RC5 | Words could vanish at segment joins (latent) | Finals were filtered with `startMs >= watermark − 10 ms`. A re-finalized word starting just before the previous end was dropped. 0 drops were observed in the real-API dumps, but the logic was unsafe. | `apps/api/src/services/transcript.ts:40,78,104` |
| RC6 | Large gaps after network hiccups | (a) The socket hook **dropped** frames once `bufferedAmount > 64 KB` (≈2 s). (b) There was no reconnect: a dropped socket ended the recording. (c) Capture before the socket opened was capped at 50 frames (5 s), then dropped silently. | frontend `src/hooks/useMeetingSocket.ts:24,158,171-173`; `src/lib/audio/captureSession.ts:14,45`; `apps/api/src/ws/gateway.ts:189-190` |
| RC7 | Sibilants and fricatives smeared | The 48→16 kHz resampler (two biquads at 7 kHz + linear interpolation) rejected aliases by only **11–25 dB**: energy at 9–12 kHz folded into 4–7 kHz. It also attenuated 6.5 kHz by 1.8–2.4 dB. | `packages/audio-kit/public/pcm-worklet.js:5,39-40,90` |
| RC8 | UI shows "Speaker 2" for the person the server calls "You", and wrong numbers | The UI rebuilt the label from a numeric id (`Speaker ${speaker + 1}`) instead of using the server's label. | frontend `src/lib/types.ts:138`; `src/hooks/useMeetingSocket.ts:38-42` |
| RC9 | Highlights land a few seconds off | Highlight offsets used wall-clock time since `ready`. Transcript timestamps use the audio clock, which starts earlier and drifts when the audio thread stalls. | frontend `src/app/meeting/[id]/page.tsx:372` |
| RC10 | Confidence and uncertainty discarded | Word confidence and timings were dropped at ingest, so neither the UI nor the notes prompt could flag doubtful words. | `apps/api/src/services/transcript.ts:51-57` |

Echo (§4.5) was **not** a bug in the baseline. In a mono mix the leaked copy simply overlaps the original.
It becomes one the moment sources are separated, which is why the echo guard ships with source separation.

---

## 3. How it was verified

- **Official docs**, read 2026-12-04: Deepgram streaming and batch listen, Nova-3 languages (`en-IN`, `hi`,
  `multi`), keyterm prompting (Nova-3 only; 500-token limit; repeat `keyterm=`), `diarize_model`, code-switching
  guidance (`endpointing=100`), `Configure` messages, and the pricing page.
- **Live API probes** (`eval/deepgram-probe.ts`) confirmed each parameter before it was used:
  - `diarize_model=v2` on streaming returns HTTP 400.
  - Sending `diarize` together with `diarize_model` returns HTTP 400, so only `diarize_model=latest` is sent.
  - Streaming words have no `speaker_confidence`; batch words do.
  - Unknown parameters are *silently accepted*. That is why every parameter was verified by its effect, not by
    the absence of an error.
- **Evaluation harness** (`eval/`): ten synthetic scenarios, streamed in **real time** through the **real API
  on port 8090** with the shipped worklet code (run byte-for-byte in a Node VM). It scores the transcript the
  server *persisted*.
- **Real browser**: `eval/browser-e2e.ts` drives the Next.js UI in headless Chrome with a fake microphone
  playing the scenario WAV, through Chrome's own audio stack (44.1 kHz context), the AudioWorklet and the real
  API.

---

## 4. Changes

Each change lists what was wrong, what changed, how it works, why this approach, what was measured, and the
limits.

### 4.1 Language selection (P0)

- **Wrong:** RC1.
- **Changed:**
  - Contracts: `TranscriptionLanguage = en | en-IN | hi | hinglish`, with `multi` accepted as an alias.
  - The home page has a *Spoken language* selector. It defaults from the browser locale, then remembers the
    last choice.
  - `createMeeting` sends the language. The server normalises it (`deepgramConfig.ts`).
  - "Hinglish" maps to `language=multi` + `endpointing=100`, Deepgram's documented code-switching setup.
- **Why:** The language is the single largest accuracy lever. A per-meeting choice is explicit and testable.
  Automatic detection needs several seconds of audio and misfires on code-switched speech.
- **Measured:**
  - Hindi WER 100% → 2.6% (in the browser as well: 2.6% WER, 4.7% CER).
  - Hinglish WER 50.9% → 12.7%. Final p95 latency also fell (2716 → 625 ms) thanks to the shorter endpointing.
- **Limits:**
  - Hinglish errors are mostly Hindi words written in Latin script versus Devanagari, a normalisation question
    WER cannot settle. CER is lower (6.8%).
  - Language is per meeting, not per speaker.
  - Server default is `DEFAULT_LANGUAGE` (en), for backward compatibility with clients that send none.

### 4.2 Vocabulary and keyterm prompting (P0)

- **Wrong:** RC2.
- **Changed:**
  - Meetings take `vocabulary` (≤100 terms), merged with the org-wide `DEEPGRAM_DEFAULT_KEYTERMS`.
  - `buildKeyterms` dedupes case-insensitively and strips separators and weights. It stays under a
    **400-token** budget, below Deepgram's 500 limit, leaving room for the URL.
  - Terms go out as repeated `keyterm=` parameters.
  - Vocabulary can change mid-meeting (`{type:"vocabulary"}` → Deepgram `Configure`) and is reused by
    refinement.
  - The UI has a *Names & terms* box.
- **Why:** Keyterm prompting is Nova-3's supported mechanism: no custom model, no LLM rewriting.
- **Measured:** `en-single` 3.5% → 0.0%; `en-in-tech` 6.3% → 0.0% ("Vinxa", "AudioWorklet" and "Supabase"
  now correct).
- **Limits:**
  - +$0.0013 per stream-minute.
  - Keyterms bias recognition; they do not guarantee it. "super base" still appeared once in a Hinglish
    streaming probe even with the keyterm.
  - No vocabulary is sent unless the user gives one.

### 4.3 Capture: separate sources, better resampler, honest metering (P0/P1)

- **Wrong:** RC3, RC7.
- **Changed** (`packages/audio-kit/public/pcm-worklet.js`, `recorder.ts`, synced to the frontend):
  - **No mixing.** Mic goes to merger channel 0 and tab to channel 1; one worklet node processes 2 discrete
    channels. Each source keeps its own resampler state and emits its own frames.
  - **Shared clock.** Frame *k* of every source covers meeting time [k·100, (k+1)·100) ms. `seq` is that clock.
  - **Resampler:** Kaiser-windowed sinc (β = 6.8), cut-off 8 kHz, 64-phase table with linear phase
    interpolation, evaluated at the exact fractional position. It works for any input rate (44.1 kHz is
    common), with ~1.4 ms latency.
  - **Output:** explicit little-endian Int16 with rounding and clamping. Per-frame RMS, peak and clip count.
    Audio-thread dropouts are detected from `currentFrame` jumps. Partial frames are flushed on stop.
  - **Mic processing** is configurable: "voice" (echo cancellation + noise suppression + auto gain, the
    browser defaults and the previous behaviour) or "raw" (all off, for headsets). The applied settings are
    read back from `track.getSettings()`.
  - `recorder.capturedMs` gives the meeting-clock time, which highlights now use (RC9).
- **Why:** Separating sources turns "who is the local user?" from a guess into a fact; Deepgram also diarizes
  remote talkers better on clean tab audio. The sinc resampler is a few dozen lines with no dependency and
  removes aliasing outright.
- **Measured** (`eval/lib/worklet.test.ts`, shipped worklet in a VM):

  | | old @48k | new @48k | old @44.1k | new @44.1k |
  |---|---|---|---|---|
  | 1 kHz SNR | 90.6 dB | 90.9 dB | 62.4 dB | 87.9 dB |
  | 6.5 kHz gain | −1.78 dB | 0.00 dB | −2.38 dB | 0.00 dB |
  | 9 kHz → 7 kHz alias | −10.9 dB | **−76.9 dB** | −12.5 dB | **−74.9 dB** |
  | 10 kHz → 6 kHz alias | −15.5 dB | **−79.5 dB** | −17.6 dB | **−77.1 dB** |
  | 12 kHz → 4 kHz alias | −24.6 dB | **−84.3 dB** | −28.0 dB | **−84.3 dB** |

  Mic/tab isolation: a tone on the tab channel leaks exactly 0 into mic frames. A 30 s run at 44.1 kHz shows
  no sample drift. With tab+mic, local words are attributed to "You" 100% of the time (structural).
- **Limits:**
  - The WER gain from the resampler alone is not separable on TTS, which has little energy above 8 kHz.
    The tables show it as signal quality, not WER.
  - "raw" versus "voice" mic processing was **not** A/B-measured on real rooms; the default stays "voice".
  - Two streams double the streaming cost of tab+mic meetings (§6).

### 4.4 Server: per-source streams and a speaker registry (P1)

- **Changed** (`apps/api/src/ws/gateway.ts`, `services/transcript.ts`):
  - Protocol 2 frames: an 8-byte header (`"V2"`, source, flags, seq as u32 LE; `contracts/src/frame.ts`).
  - One Deepgram stream per source. `SpeakerRegistry` maps namespaced keys (`tab:e0:1`, `mic:local`) to global
    labels, so "Speaker 2" never collides across sources or reconnects.
  - tab+mic defaults to `localSpeakerMode: "single"`: the mic is not diarized (saving $0.002/min) and is
    labelled **"You"**. "Several people (a meeting room)" diarizes the mic as well.
  - The engine splits at **every** speaker change per word (no majority vote, fixing RC4) and dedupes words by
    identity instead of the watermark (fixing RC5).
  - Live rows are sent per source (`interim` events); protocol 1 still receives one joined row, labelled
    "Pending" when the speakers disagree.
  - Protocol 1 (raw PCM, mixed) is unchanged and still supported.
- **Measured:**
  - Regression tests reproduce the majority-vote and watermark bugs and pass with the new engine (14 tests).
  - The legacy client against the new server reproduces the baseline numbers exactly
    (`eval/results/legacy-client-new-server-*.json`), so there is no regression for old clients.
- **Limits:** Deepgram's *streaming* diarizer still misattributes some single words at turn boundaries ("open."
  → next speaker). That is visible on the raw API and not fixable downstream without inventing information;
  such turns are flagged instead (§4.6).

### 4.5 Echo guard for tab+mic (P1)

- **Wrong:** With speakers instead of headphones, remote speech leaks into the mic (Chrome's echo cancellation
  removes most of it, not all). Once sources are separate, the leak is transcribed twice and attributed to
  "You".
- **Changed** (`services/echoGuard.ts`):
  - Mic words are compared to tab words on the shared clock. A mic word is echo if the same normalised word
    starts on the tab between 700 ms before and 150 ms after it.
  - Stop-words ("okay", "yes", …) only count inside runs of 2 or more, so a genuine local "okay" survives.
  - Mic finals are held until the tab stream has *heard* the same span (interim or final), at most 2.5 s.
  - Refinement applies the same rule at word level **before** segmenting. Applying it after segmenting merged
    two local turns across the remote turn between them: found by the eval (WER 27%) and fixed (0%), with a
    regression test in `refine.test.ts`.
- **Why:** Text-level matching on a shared clock is cheap, deterministic and explainable. It needs no extra
  DSP. Acoustic echo cancellation is already the browser's job.
- **Measured** (`tabmic-echo`: remote voices played back at −14 dB with 150 ms delay):
  - Guard **off**: 33 duplicated words, WER 52.4%, DER 60%.
  - Guard **on**: 26 leaked words removed, 0 duplicates, WER 0%, 100% local attribution.
  - The first version held mic finals until the tab *finalized* (tab+mic final p95 4.7 s). Releasing on "tab
    heard" brought it to 1.3–2.0 s, close to the 1.6 s baseline.
- **Limits:**
  - An echo the tab never transcribed (unintelligible remote audio) cannot be matched.
  - If you repeat the remote speaker's exact words within 700 ms, those words are removed.

### 4.6 Confidence and uncertainty metadata (P1)

- **Changed:**
  - Segments carry `words[{w,s,e,c,sc?}]`, mean `confidence`, `speakerConfidence` (batch only) and
    `speakerUncertain`. `speakerUncertain` is set for an unknown speaker, for a short turn (≤2 words and
    <1.2 s) at a speaker change, or for batch speaker confidence < `LOW_SPEAKER_CONFIDENCE_THRESHOLD`.
  - The UI underlines words below `NEXT_PUBLIC_LOW_CONFIDENCE` (0.6) and puts a **?** on uncertain speakers.
  - The notes prompt sees `word(?)` and `[speaker uncertain]` markers and is told not to assert ownership from
    them.
- **Why:** The spec forbids pretending certainty, and an LLM must not "fix" doubtful words by inventing text.
  Marking them is honest and cheap.
- **Limits:** Streaming Deepgram provides no per-word speaker confidence (verified), so live uncertainty is a
  heuristic.

### 4.7 WebSocket reliability (P1)

- **Wrong:** RC6.
- **Changed:**
  - **Client** (`audio-kit/src/session.ts`, frontend `useMeetingSocket.ts`):
    - Frames wait in a **bounded** per-source queue (300 frames = 30 s, ~1 MB) until acked. The server sends
      `ack` (highest contiguous seq per source) every second.
    - If the network is slow, frames queue instead of dropping. Only an outage longer than the queue evicts
      the oldest frames, and those are counted.
    - On an unexpected close the client reconnects with backoff (≈39 s total) using a **resume ticket**
      (`POST /ticket {resume:true}`) and resends from `ready.resumeFrom`.
    - Capture before the socket opens is buffered for up to 15 s per source.
  - **Server:**
    - A dropped client is held for `WS_RESUME_GRACE_SEC` (45 s).
    - Duplicate seqs are dropped and gaps are filled with silence up to `MAX_GAP_FILL_SEC`, so timestamps
      stay aligned. Longer gaps start a new STT epoch.
    - Each source's STT stream reconnects with backoff (500 ms … 8 s); each reconnect is a new epoch with an
      offset clock and a new speaker namespace.
    - The buffer while STT connects is bounded at 10 s.
    - `diagnostics` (counts and lags only, never content) go to the client every 2 s.
- **Why:** Sequence numbers plus acks plus bounded replay is the smallest design that gives no loss, no
  duplicates and bounded memory. Unlimited buffering was explicitly ruled out.
- **Measured:**
  - `network-drop` (socket killed at 12 s, 3 s outage): 64% frames lost and WER 68% → 0 lost, 1 resume,
    WER 0%.
  - Integration tests (`tests/socket-resume.test.ts`) run the shipped client against the gateway:
    - a forced disconnect mid tab+mic recording gives 80/80 frames per source, 0 missing, 0 duplicates;
    - raw gaps and duplicates are counted exactly (5 missing, 2 duplicates);
    - the ack trims the queue.
- **Limits:**
  - Outages longer than ~39 s client-side or 45 s server-side end the recording, which is then marked
    `incomplete`.
  - Audio queued in the browser is lost if the tab itself is closed.

### 4.8 Optional two-stage refinement (P2)

- **Changed** (`services/refine.ts`, `services/retention.ts`):
  - Opt-in per meeting, with **explicit consent** in the UI. The server can forbid it with
    `REFINEMENT_ENABLED=false`.
  - Per-source audio is written encrypted (AES-256-GCM in ~1 s authenticated chunks). The key exists only in
    process memory. Files are 0600 in a 0700 directory and never served over HTTP.
  - After stop: **preliminary notes first**, then Deepgram **batch** (diarization v2, keyterms, the same
    language) per source.
  - Batch speakers are mapped onto live labels by time overlap (one-to-one); new speakers get new labels.
    Segments the owner **edited are kept**. The live rows are marked `superseded` (not deleted),
    `transcriptVersion` is bumped, notes are regenerated (`basis: "refined"`), and the **audio is deleted**,
    whether the run succeeds or fails.
  - Audio is also deleted when the meeting is deleted, by an hourly sweep after `AUDIO_RETENTION_HOURS` (24),
    and entirely at startup (the keys are gone by then).
  - Share links are unaffected: same meeting, same token. Highlights are unaffected.
- **Measured** (refined run vs live v2):

  | Scenario | Effect of refinement |
  |---|---|
  | 4spk-rapid | DER 7.8% → 0.6%, cpWER 10.4% → 4.2% |
  | en-in-tech | Finds the second speaker (1 → 2), DER 50.4% → 47.3% |
  | en-single | WER 0% → 3.5% (worse) |
  | hi-single | DER 0% → 15.2% (worse) |
  | hinglish-2spk | cpWER 12.7% → 14.5% (worse) |

  Mean WER 2.5% → 3.0%, mean DER 12.9% → 12.6%, cpWER 22.1% → 20.1%. Refinement takes ~3 s per minute-scale
  meeting.
- **Why opt-in rather than default:** On this data it is a **trade**, not a free win. It helps rapid
  multi-speaker diarization and hurts some single-speaker and Hindi cases, and it retains audio. That is
  exactly the decision a user should make knowingly. The live pipeline alone gets most of the benefit.
- **Limits:**
  - Needs Supabase migration `003` (or the file store).
  - Retained audio does not survive a server restart (by design), so refinement then fails cleanly.
  - Mock STT cannot refine.

### 4.9 Transcript correction (P2)

- **Changed:**
  - `PATCH /api/meetings/:id/segments/:segId {text?, speaker?}`. The speaker must be an existing label or
    `Speaker N`, `Unknown` or `You`. The original text is kept (`originalText`), the row is marked `edited`,
    `transcriptVersion` is bumped, and the response says `notesStale`.
  - In review mode the UI shows **Edit** on hover (text and speaker reassignment) and a **Regenerate notes**
    banner. Notes are never silently regenerated.
- **Limits:** Editing text clears that row's word timings and confidence (they no longer match). Corrections
  are per line, not "merge speakers".

### 4.10 Frontend (`apps/web`)

- Labels come from the server ("You", "Speaker 3"), fixing RC8; the colour comes from a stable index.
- Multiple live rows per source; finals are kept in time order.
- A source tag (mic or tab) on lines in tab+mic meetings.
- Low-confidence underline, uncertain-speaker "?", edited marker, Edit and Save.
- Reconnecting and slow banners that say what is happening; a *Details* diagnostics panel with queue, acks,
  per-source STT state, lag, missing frames and echo words removed.
- A refinement status banner: preliminary → refined, or failed with the reason.
- Highlights use the capture clock.
- `scripts/sync-frontend.mjs` keeps the worklet, recorder and frame codec identical to `packages/`
  (`--check` for CI).

---

## 5. Latency

Lag is measured from the end of the word in the audio (real-time playback) to the event arriving at the
client, in ms.

| | Baseline | After |
|---|---|---|
| Interim p50 (median scenario) | 487 | 434 |
| Worst-scenario interim p95 | 1762 | 875 |
| Final p50 / p95, `en-single` | 1104 / 2643 | 1017 / 2628 |
| Final p50 / p95, `tabmic-echo` | 972 / 1598 | 941 / 1306 |
| Final p50 / p95, `hinglish-2spk` | 1290 / 2716 | 440 / 625 |
| stop→notes, heuristic | ~375 | ~350 |
| stop→notes, Gemini (3 runs) | — | 5.5–8.0 s |

Final latency is dominated by Deepgram's endpointing (300 ms of silence plus a 1000 ms utterance end) and by
how long the speaker talks; finals arrive at sentence ends. No accuracy was traded for latency. The echo hold
was made faster only *after* its accuracy was confirmed.

## 6. Cost (Deepgram pay-as-you-go list prices, 2026-12-04)

| Item | USD/min |
|---|---|
| Streaming Nova-3 mono | 0.0048 |
| Streaming Nova-3 multi | 0.0058 |
| Diarization add-on (streaming) | 0.002 |
| Keyterms | 0.0013 |
| Batch Nova-3 mono | 0.0043 |
| Batch Nova-3 multi | 0.0052 |

Per meeting-hour:

| Meeting | Cost |
|---|---|
| mic or tab | $0.41 (no vocabulary), $0.49 (vocabulary), $0.55 (Hinglish with vocabulary) |
| tab+mic, single local speaker | $0.85 (two streams; mic not diarized) |
| + refinement | +$0.34 per source-hour |

Promotional or committed-use pricing will differ. LLM notes cost is unchanged.

## 7. Alternatives considered (section 10)

- **Deepgram batch (pre-recorded) with diarization v2:** implemented and evaluated as the refinement stage (§4.8).
- **Whisper / WhisperX / pyannote:** *not executed*. They need a GPU-backed Python service, which this
  project avoids unless testing shows it is necessary. The streaming pipeline reached 2.5% mean WER without
  one, and the remaining diarization failure (two near-identical TTS voices) would first need real
  recordings to judge. The STT interface (`services/stt/types.ts`) stays provider-agnostic, so a batch
  provider can be added behind `runRefinement` without touching the live path.
- **Multichannel single stream** (`channels=2&multichannel=true`) instead of two connections: same billing
  (per channel). It was rejected because one stream cannot carry different diarization settings per channel,
  and a reconnect would affect both sources at once.

## 8. Not verified / known gaps

- **Real human speech, real rooms and real accents.** All accuracy numbers are synthetic. Add consented
  recordings to `eval/data/real/` (format in `eval/README.md`) before trusting absolute values.
- **Tab capture in a real browser.** Chrome can fake a microphone but not a shared tab. The tab+mic path is
  verified with the shipped worklet in a VM plus the real API, and the UI's tab picker flow is unchanged, but
  it has not been clicked through end to end in this environment.
- **Chrome echo cancellation strength.** It varies by device; the echo guard was tested with simulated echo
  only.
- **"raw" vs "voice" mic processing** has not been A/B tested on real microphones.
- **Supabase:** `supabase/migrations/003_transcription_quality.sql` must be applied. Without it the API still
  works: new fields fall back to in-memory storage with a startup warning, and refinement refuses to run. The
  migration has **not** been applied to the project's Supabase instance.
- **Notes language:** notes for Hindi meetings are written in whatever language the LLM chooses from the
  prompt rules; their quality was not evaluated.

## 9. How to run

See `README.md` → *Transcription quality* and `eval/README.md`. In short:

```bash
npm test                                   # API unit tests (35)
npm run test:eval-lib                      # metrics + worklet/resampler tests (22)
API_URL=http://localhost:8091 npm run test:integration   # protocol-2 resume/gap tests vs a running API (mock STT is fine)
node tests/e2e-mock.mjs http://localhost:8091            # legacy protocol-1 end-to-end
npm run eval:dataset                       # synthesise the 10 scenarios (macOS `say`)
npx tsx eval/run.ts --api http://localhost:8090 --pipeline v2 --label mine [--refine]   # needs a REAL Deepgram key
```

Result files from this report are in `eval/results/` (`baseline-*`, `improved-*`, `improved-echohold-*`,
`refined-*`, `refined-fix-*`, `ablation-no-echo-guard-*`, `legacy-client-new-server-*`, `improved-llm-*`,
`browser-*`).
