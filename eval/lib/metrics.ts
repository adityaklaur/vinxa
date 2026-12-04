/**
 * Accuracy metrics for the Vinxa evaluation harness.
 *
 *   WER   — word error rate        (S + D + I) / N_ref words
 *   CER   — character error rate   same, over characters (whitespace removed; works for Devanagari)
 *   DER   — diarization error rate (missed + false alarm + confusion) / reference speech time,
 *           frame-based (10 ms), optimal one-to-one speaker mapping, optional no-score collar
 *   cpWER — concatenated minimum-permutation WER (speaker-attributed WER): every speaker's words are
 *           concatenated, reference and hypothesis speakers are mapped one-to-one to minimise edits.
 *
 * All functions are pure and deterministic so they can be unit tested (metrics.test.ts).
 */

// ───────────────────────── text normalisation ─────────────────────────

const ONES = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve",
  "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen"];
const TENS = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];

function numberToWords(n: number): string {
  if (n < 20) return ONES[n];
  if (n < 100) return TENS[Math.floor(n / 10)] + (n % 10 ? " " + ONES[n % 10] : "");
  if (n < 1000) return ONES[Math.floor(n / 100)] + " hundred" + (n % 100 ? " " + numberToWords(n % 100) : "");
  return String(n);
}

const SPELLING: Record<string, string> = { ok: "okay", alright: "all right", "e-mail": "email" };

/**
 * Lower-case, Unicode-NFC, punctuation removed (apostrophes dropped so "let's" == "lets"),
 * hyphens split, small integers spelled out (Deepgram smart_format writes "2", references say "two").
 * Devanagari letters and combining marks are kept; the danda "।" is punctuation and is removed.
 */
export function normalizeText(s: string): string[] {
  return s
    .normalize("NFC")
    .toLowerCase()
    .replace(/[’'`]/g, "")
    .replace(/[-–—/]/g, " ")
    .replace(/[^\p{L}\p{M}\p{N}\s]/gu, " ")
    .split(/\s+/)
    .filter(Boolean)
    .flatMap((w) => (/^\d{1,3}$/.test(w) ? numberToWords(Number(w)).split(" ") : [SPELLING[w] ?? w]))
    .flatMap((w) => w.split(" "));
}

// ───────────────────────── edit distance ─────────────────────────

export interface EditCounts {
  sub: number;
  del: number;
  ins: number;
  hits: number;
  refLen: number;
}

/** Levenshtein alignment with S/D/I counts. O(n·m) time, O(m) memory per row + backtrace-free counting. */
export function editCounts<T>(ref: T[], hyp: T[]): EditCounts {
  const n = ref.length;
  const m = hyp.length;
  // cost, plus the op counts along the chosen path (ties broken: hit/sub, then del, then ins)
  let prevC = new Int32Array(m + 1);
  let prevS = new Int32Array(m + 1);
  let prevD = new Int32Array(m + 1);
  let prevI = new Int32Array(m + 1);
  for (let j = 0; j <= m; j++) (prevC[j] = j), (prevI[j] = j);
  for (let i = 1; i <= n; i++) {
    const curC = new Int32Array(m + 1);
    const curS = new Int32Array(m + 1);
    const curD = new Int32Array(m + 1);
    const curI = new Int32Array(m + 1);
    curC[0] = i;
    curD[0] = i;
    for (let j = 1; j <= m; j++) {
      const same = ref[i - 1] === hyp[j - 1];
      const diag = prevC[j - 1] + (same ? 0 : 1);
      const up = prevC[j] + 1; // deletion
      const left = curC[j - 1] + 1; // insertion
      if (diag <= up && diag <= left) {
        curC[j] = diag;
        curS[j] = prevS[j - 1] + (same ? 0 : 1);
        curD[j] = prevD[j - 1];
        curI[j] = prevI[j - 1];
      } else if (up <= left) {
        curC[j] = up;
        curS[j] = prevS[j];
        curD[j] = prevD[j] + 1;
        curI[j] = prevI[j];
      } else {
        curC[j] = left;
        curS[j] = curS[j - 1];
        curD[j] = curD[j - 1];
        curI[j] = curI[j - 1] + 1;
      }
    }
    prevC = curC;
    prevS = curS;
    prevD = curD;
    prevI = curI;
  }
  const sub = prevS[m];
  const del = prevD[m];
  const ins = prevI[m];
  return { sub, del, ins, hits: n - sub - del, refLen: n };
}

export interface ErrorRate extends EditCounts {
  rate: number;
}

const rate = (c: EditCounts): ErrorRate => ({ ...c, rate: c.refLen ? (c.sub + c.del + c.ins) / c.refLen : 0 });

export function wer(refText: string, hypText: string): ErrorRate {
  return rate(editCounts(normalizeText(refText), normalizeText(hypText)));
}

export function cer(refText: string, hypText: string): ErrorRate {
  const chars = (s: string) => Array.from(normalizeText(s).join(""));
  return rate(editCounts(chars(refText), chars(hypText)));
}

// ───────────────────────── optimal assignment ─────────────────────────

/**
 * Minimum-cost one-to-one assignment for a small rectangular cost matrix (rows ≤ 12 via bitmask DP over the
 * smaller side). Returns pairs [row, col]; rows or cols left unmatched are simply absent.
 */
export function minCostAssignment(cost: number[][]): [number, number][] {
  const R = cost.length;
  const C = R ? cost[0].length : 0;
  if (!R || !C) return [];
  const transpose = C < R;
  const A = transpose ? cost[0].map((_, c) => cost.map((row) => row[c])) : cost; // rows ≤ cols
  const rows = A.length;
  const cols = A[0].length;
  if (rows > 12) return greedyAssignment(cost);
  // dp over rows: choose a distinct column for each row (cols ≥ rows); bitmask over columns is too big when
  // cols is large, so do DP over rows with a column bitmask only when cols ≤ 16, else greedy.
  if (cols > 16) return greedyAssignment(cost);
  const size = 1 << cols;
  const dp = new Float64Array(size).fill(Infinity);
  const from = new Int32Array(size).fill(-1);
  dp[0] = 0;
  for (let mask = 0; mask < size; mask++) {
    if (dp[mask] === Infinity) continue;
    const r = popcount(mask);
    if (r >= rows) continue;
    for (let c = 0; c < cols; c++) {
      if (mask & (1 << c)) continue;
      const nm = mask | (1 << c);
      const v = dp[mask] + A[r][c];
      if (v < dp[nm]) (dp[nm] = v), (from[nm] = c);
    }
  }
  let best = -1;
  for (let mask = 0; mask < size; mask++) if (popcount(mask) === rows && (best < 0 || dp[mask] < dp[best])) best = mask;
  const pairs: [number, number][] = [];
  let mask = best;
  for (let r = rows - 1; r >= 0; r--) {
    const c = from[mask];
    pairs.push(transpose ? [c, r] : [r, c]);
    mask &= ~(1 << c);
  }
  return pairs.reverse();
}

function greedyAssignment(cost: number[][]): [number, number][] {
  const cells: [number, number, number][] = [];
  cost.forEach((row, r) => row.forEach((v, c) => cells.push([v, r, c])));
  cells.sort((a, b) => a[0] - b[0]);
  const ur = new Set<number>();
  const uc = new Set<number>();
  const out: [number, number][] = [];
  for (const [, r, c] of cells) if (!ur.has(r) && !uc.has(c)) ur.add(r), uc.add(c), out.push([r, c]);
  return out;
}

const popcount = (x: number) => {
  let n = 0;
  while (x) (x &= x - 1), n++;
  return n;
};

// ───────────────────────── diarization ─────────────────────────

export interface SpeakerSpan {
  speaker: string;
  startMs: number;
  endMs: number;
}

export interface DerResult {
  der: number;
  missedMs: number;
  falseAlarmMs: number;
  confusionMs: number;
  refSpeechMs: number;
  /** reference speaker → hypothesis speaker under the optimal mapping */
  mapping: Record<string, string | null>;
}

/**
 * Frame-based DER (10 ms frames). Overlapped reference speech counts once per speaker (standard NIST scoring):
 * per frame error = max(N_ref, N_hyp) − N_correct. A collar (ms) around every reference boundary is not scored.
 */
export function der(ref: SpeakerSpan[], hyp: SpeakerSpan[], collarMs = 250, frameMs = 10): DerResult {
  const end = Math.max(0, ...ref.map((s) => s.endMs), ...hyp.map((s) => s.endMs));
  const F = Math.ceil(end / frameMs) + 1;
  const refSpk = [...new Set(ref.map((s) => s.speaker))];
  const hypSpk = [...new Set(hyp.map((s) => s.speaker))];
  const refFrames = refSpk.map(() => new Uint8Array(F));
  const hypFrames = hypSpk.map(() => new Uint8Array(F));
  const scored = new Uint8Array(F).fill(1);
  const paint = (arr: Uint8Array, s: SpeakerSpan) => {
    for (let f = Math.floor(s.startMs / frameMs); f < Math.min(F, Math.ceil(s.endMs / frameMs)); f++) arr[f] = 1;
  };
  ref.forEach((s) => paint(refFrames[refSpk.indexOf(s.speaker)], s));
  hyp.forEach((s) => paint(hypFrames[hypSpk.indexOf(s.speaker)], s));
  if (collarMs > 0)
    for (const s of ref)
      for (const b of [s.startMs, s.endMs])
        for (let f = Math.max(0, Math.floor((b - collarMs) / frameMs)); f < Math.min(F, Math.ceil((b + collarMs) / frameMs)); f++)
          scored[f] = 0;

  // overlap matrix → optimal mapping (maximise co-occurrence)
  const overlap = refSpk.map((_, r) => hypSpk.map((_, h) => {
    let n = 0;
    for (let f = 0; f < F; f++) if (scored[f] && refFrames[r][f] && hypFrames[h][f]) n++;
    return n;
  }));
  const pairs = minCostAssignment(overlap.map((row) => row.map((v) => -v)));
  const mapRH = new Map<number, number>(pairs);
  const mapping: Record<string, string | null> = {};
  refSpk.forEach((s, r) => (mapping[s] = mapRH.has(r) ? hypSpk[mapRH.get(r)!] : null));

  let missed = 0, fa = 0, conf = 0, refSpeech = 0;
  for (let f = 0; f < F; f++) {
    if (!scored[f]) continue;
    let nRef = 0, nHyp = 0, nCorrect = 0;
    for (let r = 0; r < refSpk.length; r++) if (refFrames[r][f]) {
      nRef++;
      const h = mapRH.get(r);
      if (h !== undefined && hypFrames[h][f]) nCorrect++;
    }
    for (let h = 0; h < hypSpk.length; h++) if (hypFrames[h][f]) nHyp++;
    refSpeech += nRef;
    missed += Math.max(0, nRef - nHyp);
    fa += Math.max(0, nHyp - nRef);
    conf += Math.min(nRef, nHyp) - nCorrect;
  }
  const total = missed + fa + conf;
  return {
    der: refSpeech ? total / refSpeech : 0,
    missedMs: missed * frameMs,
    falseAlarmMs: fa * frameMs,
    confusionMs: conf * frameMs,
    refSpeechMs: refSpeech * frameMs,
    mapping,
  };
}

// ───────────────────────── speaker-attributed WER ─────────────────────────

export interface SpeakerText {
  speaker: string;
  text: string;
}

export interface CpWerResult extends ErrorRate {
  mapping: Record<string, string | null>;
}

/** cpWER: concatenate each speaker's words, map speakers one-to-one to minimise total edits. */
export function cpWer(ref: SpeakerText[], hyp: SpeakerText[]): CpWerResult {
  const group = (xs: SpeakerText[]) => {
    const m = new Map<string, string[]>();
    for (const x of xs) m.set(x.speaker, [...(m.get(x.speaker) ?? []), ...normalizeText(x.text)]);
    return m;
  };
  const R = group(ref);
  const H = group(hyp);
  const rk = [...R.keys()];
  const hk = [...H.keys()];
  // cost(r,h) = edits(r,h) − (cost of leaving both unmatched) so the assignment only pairs when it helps
  const counts = rk.map((r) => hk.map((h) => editCounts(R.get(r)!, H.get(h)!)));
  const errs = (c: EditCounts) => c.sub + c.del + c.ins;
  const cost = rk.map((r, i) => hk.map((h, j) => errs(counts[i][j]) - R.get(r)!.length - H.get(h)!.length));
  const pairs = minCostAssignment(cost).filter(([i, j]) => cost[i][j] < 0);
  const usedR = new Set(pairs.map((p) => p[0]));
  const usedH = new Set(pairs.map((p) => p[1]));
  const tot: EditCounts = { sub: 0, del: 0, ins: 0, hits: 0, refLen: 0 };
  const mapping: Record<string, string | null> = {};
  for (const [i, j] of pairs) {
    const c = counts[i][j];
    tot.sub += c.sub, tot.del += c.del, tot.ins += c.ins, tot.hits += c.hits;
    mapping[rk[i]] = hk[j];
  }
  rk.forEach((r, i) => {
    tot.refLen += R.get(r)!.length;
    if (!usedR.has(i)) (tot.del += R.get(r)!.length), (mapping[r] = null);
  });
  hk.forEach((h, j) => !usedH.has(j) && (tot.ins += H.get(h)!.length));
  return { ...rate(tot), mapping };
}

// ───────────────────────── stats ─────────────────────────

export function quantile(xs: number[], q: number): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const pos = (s.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return s[lo] + (s[hi] - s[lo]) * (pos - lo);
}

export const median = (xs: number[]) => quantile(xs, 0.5);
export const p95 = (xs: number[]) => quantile(xs, 0.95);
