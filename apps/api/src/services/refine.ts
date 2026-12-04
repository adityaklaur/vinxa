/**
 * Stage 2 — post-meeting refinement (opt-in, consented).
 *
 * After the live meeting has ended and PRELIMINARY notes are already available, the retained per-source audio
 * is sent to Deepgram's pre-recorded (batch) API: full-context recognition, diarizer v2 (batch-only), per-word
 * diarization confidence. The refined words REPLACE the live transcript only where the user has not corrected
 * it; then notes are regenerated from the refined transcript.
 *
 * What refinement never does:
 *  - invent or rewrite words (only words the batch recogniser heard from the audio are used; no LLM edits text),
 *  - overwrite a segment the user corrected (it is kept, and refined words overlapping it are discarded),
 *  - lose speaker names: batch speakers are mapped onto the live labels by time overlap, so "Speaker 2 → Asha"
 *    renames still apply; a batch speaker that matches no live speaker gets a new label.
 * Highlights are time-based and share links point at the meeting, so both carry over unchanged.
 * The retained audio is deleted when this finishes, success or failure.
 */
import type { AudioSource, Meeting, RefinementState, Segment, Word } from "@vinxa/contracts";
import { config } from "../config.ts";
import { repo } from "../store/index.ts";
import { batchQuery, buildKeyterms, normalizeLanguage } from "./stt/deepgramConfig.ts";
import { deleteRetainedAudio, readRetainedAudio } from "./retention.ts";
import { EchoGuard } from "./echoGuard.ts";
import { runNotesJob } from "./jobs.ts";

export interface BatchWord {
  word: string;
  punctuated_word?: string;
  start: number;
  end: number;
  confidence?: number;
  speaker?: number;
  speaker_confidence?: number;
}

const PAUSE_SPLIT_MS = 1500;
const MAX_WORDS = 45;
const running = new Set<string>();

async function setState(m: Meeting, patch: Partial<RefinementState>) {
  const refinement: RefinementState = { ...(m.refinement ?? { status: "pending" }), ...patch };
  m.refinement = refinement;
  await repo.updateMeeting(m.id, { refinement });
}

export function wavHeader(pcmBytes: number, rate = 16000) {
  const h = Buffer.alloc(44);
  h.write("RIFF", 0, "ascii");
  h.writeUInt32LE(36 + pcmBytes, 4);
  h.write("WAVEfmt ", 8, "ascii");
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write("data", 36, "ascii");
  h.writeUInt32LE(pcmBytes, 40);
  return h;
}

async function transcribeBatch(m: Meeting, pcm: Buffer, diarize: boolean): Promise<BatchWord[]> {
  const q = batchQuery({
    model: config.deepgramModel,
    language: normalizeLanguage(m.language, config.defaultLanguage),
    diarize,
    diarizeModel: config.diarizeModel === "v1" ? "v1" : "latest", // latest = v2 for batch
    keyterms: buildKeyterms(m.vocabulary, config.defaultKeyterms),
    endpointingMs: config.endpointingMs,
  });
  const audioSec = pcm.length / 32000;
  const r = await fetch(`https://api.deepgram.com/v1/listen?${q}`, {
    method: "POST",
    headers: { Authorization: `Token ${config.deepgramKey}`, "Content-Type": "audio/wav" },
    body: Buffer.concat([wavHeader(pcm.length), pcm]),
    signal: AbortSignal.timeout(Math.max(60_000, audioSec * 1000)),
  });
  const body: any = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`batch transcription HTTP ${r.status}: ${body.err_msg ?? body.err_code ?? "error"}`);
  return body.results?.channels?.[0]?.alternatives?.[0]?.words ?? [];
}

/**
 * Map batch speaker ids (per source) onto existing live labels by co-occurring speech time.
 * Exported for tests. Returns batchId → label; unmatched batch speakers are absent.
 */
export function mapSpeakers(batch: BatchWord[], live: Segment[]): Map<number, string> {
  const overlap = new Map<string, number>(); // `${b}|${label}` → ms
  for (const w of batch) {
    if (w.speaker === undefined) continue;
    const s = w.start * 1000;
    const e = w.end * 1000;
    for (const seg of live) {
      const o = Math.min(e, seg.endMs) - Math.max(s, seg.startMs);
      if (o > 0 && seg.speaker !== "Unknown") overlap.set(`${w.speaker}|${seg.speaker}`, (overlap.get(`${w.speaker}|${seg.speaker}`) ?? 0) + o);
    }
  }
  // one-to-one greedy on largest overlap
  const pairs = [...overlap].map(([k, v]) => [Number(k.split("|")[0]), k.slice(k.indexOf("|") + 1), v] as const).sort((a, b) => b[2] - a[2]);
  const out = new Map<number, string>();
  const usedLabels = new Set<string>();
  for (const [b, label] of pairs) if (!out.has(b) && !usedLabels.has(label)) out.set(b, label), usedLabels.add(label);
  return out;
}

/** Build refined segments for one source. Exported for tests. */
const asWord = (w: BatchWord): Word => ({ w: w.punctuated_word || w.word || "", s: Math.round(w.start * 1000), e: Math.round(w.end * 1000), c: null });

/**
 * Remove leaked tab audio from the refined mic words at the WORD level, before segmenting. Filtering whole
 * segments afterwards is wrong here: leaked words bridge the pause between two local turns, so both turns
 * become one segment spanning the remote speaker's turn and the merged transcript is out of order.
 */
export function dropEchoWords(guard: EchoGuard, words: BatchWord[]): BatchWord[] {
  const mask = guard.echoMask(words.map(asWord));
  guard.suppressedWords += mask.filter(Boolean).length;
  return words.filter((_, i) => !mask[i]);
}

export function buildRefinedSegments(
  source: AudioSource,
  batch: BatchWord[],
  live: Segment[],
  opts: { singleLocal: boolean; nextLabel: () => { label: string; speakerId: number }; labelIds: Map<string, number | null>; lowSpeakerConfidence: number },
): Segment[] {
  const map = mapSpeakers(batch, live);
  const fresh = new Map<number, { label: string; speakerId: number }>();
  const labelFor = (b: number | undefined): { label: string; speakerId: number | null; key: string | null } => {
    if (opts.singleLocal) return { label: "You", speakerId: opts.labelIds.get("You") ?? null, key: `${source}:local` };
    if (b === undefined) return { label: "Unknown", speakerId: null, key: null };
    const mapped = map.get(b);
    if (mapped) return { label: mapped, speakerId: opts.labelIds.get(mapped) ?? null, key: `${source}:batch:${b}` };
    if (!fresh.has(b)) fresh.set(b, opts.nextLabel());
    const f = fresh.get(b)!;
    return { ...f, key: `${source}:batch:${b}` };
  };

  const words = batch
    .map((w) => ({ w: (w.punctuated_word || w.word || "").trim(), s: Math.round(w.start * 1000), e: Math.round(w.end * 1000), c: w.confidence ?? null, sc: w.speaker_confidence ?? null, b: w.speaker }))
    .filter((w) => w.w);
  const segs: Segment[] = [];
  let cur: typeof words = [];
  let n = 0;
  const flush = () => {
    if (!cur.length) return;
    const sp = labelFor(cur[0].b);
    const confs = cur.map((w) => w.c).filter((c): c is number => c !== null);
    const scs = cur.map((w) => w.sc).filter((c): c is number => c !== null);
    const sc = scs.length ? Math.round((scs.reduce((a, b) => a + b, 0) / scs.length) * 1000) / 1000 : null;
    segs.push({
      id: `seg_ref_${source}_${String(++n).padStart(4, "0")}`,
      startMs: cur[0].s,
      endMs: cur[cur.length - 1].e,
      speaker: sp.label,
      speakerId: sp.speakerId,
      text: cur.map((w) => w.w).join(" "),
      source,
      speakerKey: sp.key ?? undefined,
      words: cur.map((w): Word => ({ w: w.w, s: w.s, e: w.e, c: w.c === null ? null : Math.round(w.c * 1000) / 1000, ...(w.sc !== null ? { sc: Math.round(w.sc * 1000) / 1000 } : {}) })),
      confidence: confs.length ? Math.round((confs.reduce((a, b) => a + b, 0) / confs.length) * 1000) / 1000 : null,
      speakerConfidence: sc,
      speakerUncertain: sp.key === null || (!opts.singleLocal && sc !== null && sc < opts.lowSpeakerConfidence),
      origin: "refined",
    });
    cur = [];
  };
  for (const w of words) {
    const prev = cur[cur.length - 1];
    if (prev && (w.b !== prev.b || w.s - prev.e > PAUSE_SPLIT_MS || cur.length >= MAX_WORDS)) flush();
    cur.push(w);
  }
  flush();
  return segs;
}

function editDistance(a: string[], b: string[]) {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length];
}
const toks = (segs: Segment[]) => segs.flatMap((s) => s.text.toLowerCase().replace(/[^\p{L}\p{M}\p{N}\s]/gu, " ").split(/\s+/).filter(Boolean));

export async function runRefinement(meetingId: string): Promise<boolean> {
  if (running.has(meetingId)) return false;
  running.add(meetingId);
  const m = await repo.getMeeting(meetingId);
  try {
    if (!m || !m.refinement || m.refinement.status === "disabled" || m.refinement.status === "done") return false;
    if (!config.deepgramKey) throw new Error("refinement needs a Deepgram key (mock STT has no batch mode)");
    if (!(await repo.richTranscripts)) throw new Error("database migration 003 is not applied");
    await setState(m, { status: "running", startedAt: new Date().toISOString(), error: null });
    const t0 = Date.now();

    const live = await repo.getSegments(meetingId);
    // tab first: its words are what the echo guard checks the mic against
    const sources: AudioSource[] = m.sourceMode === "tab+mic" ? ["tab", "mic"] : [m.sourceMode === "tab" ? "tab" : "mic"];
    const echo = m.sourceMode === "tab+mic" && config.echoGuard ? new EchoGuard() : null;
    const singleLocalMic = m.sourceMode === "tab+mic" && (m.localSpeakerMode ?? "single") === "single";

    // label registry continues from the live transcript so renames still apply and new labels never collide
    const labelIds = new Map<string, number | null>(live.map((s) => [s.speaker, s.speakerId]));
    let nextN = Math.max(0, ...live.map((s) => Number(/^Speaker (\d+)$/.exec(s.speaker)?.[1] ?? 0))) + 1;
    let nextId = Math.max(-1, ...live.map((s) => s.speakerId ?? -1)) + 1;
    const nextLabel = () => ({ label: `Speaker ${nextN++}`, speakerId: nextId++ });

    const refined: Segment[] = [];
    for (const source of sources) {
      const pcm = readRetainedAudio(meetingId, source);
      if (!pcm) throw new Error(`retained ${source} audio is unavailable (server restarted or audio expired)`);
      const singleLocal = source === "mic" && singleLocalMic;
      let words = await transcribeBatch(m, pcm, !singleLocal);
      if (echo && source === "tab") echo.addTabWords(words.map(asWord));
      if (echo && source === "mic") words = dropEchoWords(echo, words);
      const liveOfSource = live.filter((s) => (s.source ?? (m.sourceMode === "tab" ? "tab" : "mic")) === source);
      refined.push(...buildRefinedSegments(source, words, liveOfSource, { singleLocal, nextLabel, labelIds, lowSpeakerConfidence: config.lowSpeakerConfidence }));
    }

    let out = refined.sort((a, b) => a.startMs - b.startMs);

    // user corrections win: keep edited segments, drop refined segments overlapping them (same source)
    const edited = live.filter((s) => s.edited);
    const keep = new Set(edited.map((s) => s.id));
    out = out.filter((r) => !edited.some((e) => (e.source ?? r.source) === r.source && r.startMs < e.endMs && r.endMs > e.startMs));

    const ok = await repo.replaceSegments(meetingId, keep, out);
    if (!ok) throw new Error("store cannot replace segments");
    const stats = {
      liveWords: toks(live).length,
      refinedWords: toks(out).length,
      changedWords: editDistance(toks(live.filter((s) => !s.edited)), toks(out)),
      speakersLive: new Set(live.map((s) => s.speaker)).size,
      speakersRefined: new Set([...out, ...edited].map((s) => s.speaker)).size,
      keptEditedSegments: edited.length,
    };
    const fresh = (await repo.getMeeting(meetingId))!;
    await repo.updateMeeting(meetingId, { transcriptVersion: fresh.transcriptVersion + 1 });
    await setState(fresh, { status: "done", finishedAt: new Date().toISOString(), stats });
    console.log(`[refine] ${meetingId} done in ${Date.now() - t0} ms ${JSON.stringify(stats)}`);
    await runNotesJob(meetingId, true);
    return true;
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    console.error(`[refine] ${meetingId} failed: ${error}`);
    if (m) await setState(m, { status: "failed", finishedAt: new Date().toISOString(), error }).catch(() => {});
    return false;
  } finally {
    deleteRetainedAudio(meetingId);
    running.delete(meetingId);
  }
}
