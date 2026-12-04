# Transcription evaluation

Measures what users experience: the transcript the server **persists** after streaming audio in real time
through the real API, scored against a reference.

| Metric | Meaning |
|---|---|
| WER / CER | Word / character error rate on the whole transcript (CER works for Devanagari) |
| DER | Diarization error rate: missed + false-alarm + confusion time ÷ reference speech time. 10 ms frames, 250 ms collar, optimal speaker mapping. |
| cpWER | Concatenated minimum-permutation WER: words must be right **and** attributed to the right speaker |
| local attr. | tab+mic: share of the local (mic) speaker's words labelled "You" |
| echo dup words | tab+mic: words in "You" lines that fall inside remote-only reference time (echo or misattribution) |
| interim / final lag | Event arrival − end of the last word in the audio (real-time playback) |
| lost frames | Frames the client produced that never reached the server's transcript |
| stop → notes | `stop` sent → `notes.ready` received |
| $/meeting-h | Deepgram list price for the streams (and the batch refinement) used |

## Files

```
generate-dataset.ts    synthesises data/synthetic/<scenario>/{mic,tab}.wav + reference.json (macOS `say`)
run.ts                 streams every scenario through the API in parallel, scores, writes results/<label>-<time>.json
browser-e2e.ts         the same through real Chrome + the Next.js UI (fake microphone; mic scenarios only)
deepgram-probe.ts      talks to Deepgram directly (streaming or batch) to tell provider behaviour from ours
legacy/pcm-worklet.v1.js  the original worklet, frozen, so `--pipeline legacy` reproduces the old client exactly
lib/metrics.ts         WER, CER, DER, cpWER, quantiles (+ tests)
lib/worklet-sim.ts     runs a shipped AudioWorklet file in a Node VM, 128-frame quanta
lib/worklet.test.ts    resampler quality old vs new, source isolation, frame format
results/               JSON results (no audio; hypotheses are synthetic text)
```

The WAVs are git-ignored. Regenerate them with `npm run eval:dataset`; this needs macOS for `say`, and the
voices are listed in `generate-dataset.ts`.

## Run

```bash
# 1. a server with a REAL Deepgram key (the runner refuses mock STT unless --allow-mock)
cd apps/api && PORT=8090 DATA_DIR=/tmp/vinxa-eval LLM_PROVIDER=none SUPABASE_URL= SUPABASE_SECRET_KEY= \
  PUBLIC_WS_URL=ws://localhost:8090/ws npx tsx --env-file-if-exists=.env src/index.ts
# 2. improved client
npx tsx eval/run.ts --api http://localhost:8090 --pipeline v2 --label improved
#    original client (mixed mono, no language, no keyterms, legacy worklet) for comparison
npx tsx eval/run.ts --api http://localhost:8090 --pipeline legacy --label baseline
#    with post-meeting refinement (needs REFINEMENT_ENABLED, default on)
npx tsx eval/run.ts --api http://localhost:8090 --pipeline v2 --refine --label refined
#    a subset
npx tsx eval/run.ts --api http://localhost:8090 --only hi-single,hinglish-2spk
```

`LLM_PROVIDER=none` keeps notes local, so the transcript never leaves the machine except to Deepgram. Leave it
unset to measure real LLM stop→notes latency.

## Scenarios (all synthetic)

| id | what it exercises |
|---|---|
| en-single | one speaker, technical vocabulary |
| en-in-tech | two en-IN speakers with very similar voices, product names |
| hi-single | Hindi |
| hinglish-2spk | Hindi–English code-switching, two speakers |
| 4spk-rapid | four speakers, short turns |
| overlap-2spk | overlapping speech |
| noisy-2spk | babble noise at 10 dB SNR |
| tabmic-clean | tab (two remote) + mic (local), headphones (no echo) |
| tabmic-echo | as above, with remote audio leaking into the mic at −14 dB, 150 ms late |
| network-drop | socket killed at 12 s, 3 s outage |

## Adding real, consented recordings

Synthetic speech is cleaner than real meetings: **report real-world accuracy only from real recordings**,
recorded with every participant's consent and stored outside git.

1. Create `eval/data/real/<id>/` with `mic.wav` and/or `tab.wav`: 16-bit PCM WAV, any sample rate, mono. For
   tab+mic, record the two sources separately, time-aligned from the same start.
2. Write `reference.json` like the synthetic ones:
   - `language`, `sourceMode`, `keyterms` (the vocabulary a user would type), `sampleRate`, `durationMs`,
     `sources`, `network: null`;
   - `turns: [{speaker, source, startMs, endMs, text}]` — a careful human transcript with turn times.
3. `npx tsx eval/run.ts --api … --data eval/data/real --label real-v2`.
4. Do not commit the audio or the references (they are meeting content). `eval/data/**/*.wav` is ignored;
   ignore `eval/data/real/` entirely.

## Browser end-to-end

```bash
npm i --prefix /tmp/pp puppeteer-core          # kept out of the project's dependencies
# API on :8080 (real Deepgram) and the Next.js app on :3000 (NEXT_PUBLIC_API_URL=http://localhost:8080)
NODE_PATH=/tmp/pp/node_modules npx tsx eval/browser-e2e.ts --scenario hi-single --language hi
```

Chrome plays the WAV as a fake microphone. The script needs `--disable-features=AudioServiceSandbox` (set by
the script); without it the sandboxed audio service cannot read the file and records silence. It cannot fake
tab capture.
