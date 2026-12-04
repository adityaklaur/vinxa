/**
 * Builds Deepgram /v1/listen query strings. Pure functions (unit tested in deepgramConfig.test.ts).
 *
 * Every parameter used here was checked against the live API on 2026-12-04 (see eval/deepgram-probe.ts and
 * TRANSCRIPTION_IMPROVEMENTS.md §2): Deepgram SILENTLY ACCEPTS unknown parameters, so a typo would not fail —
 * keep this file the single place where parameters are spelled.
 *
 * Sources (developers.deepgram.com): models-languages-overview (nova-3: en, en-IN, hi, multi⊃hi),
 * keyterm (repeat `keyterm=`, ≤ 500 tokens, Nova-3 mono + multilingual), multilingual-code-switching
 * (`endpointing=100` recommended, `language_hint`), diarization (`diarize_model=latest`; v2 is batch-only;
 * `diarize` + `diarize_model` together is rejected).
 */
import type { TranscriptionLanguage } from "@vinxa/contracts";

export interface ListenOptions {
  model: string;
  language: TranscriptionLanguage | string;
  diarize: boolean;
  diarizeModel: string; // "latest" | "v1" | "v2"
  keyterms: string[];
  endpointingMs: number;
}

/** Vinxa language mode → Deepgram language settings. Unknown values fall back to plain English. */
export function deepgramLanguage(lang: string): { language: string; hints: string[]; codeSwitching: boolean } {
  switch (lang) {
    case "en-IN":
      return { language: "en-IN", hints: [], codeSwitching: false };
    case "hi":
      return { language: "hi", hints: [], codeSwitching: false };
    case "hinglish":
    case "multi":
      // language_hint biases (does not restrict) detection; only valid with language=multi.
      return { language: "multi", hints: ["hi", "en"], codeSwitching: true };
    default:
      return { language: "en", hints: [], codeSwitching: false };
  }
}

/** Normalise a language value from a request or an old stored meeting ("multi" → "hinglish"). */
export function normalizeLanguage(lang: string | undefined | null, fallback: string): TranscriptionLanguage {
  const v = (lang ?? fallback).trim();
  if (v === "multi") return "hinglish";
  return (["en", "en-IN", "hi", "hinglish"].includes(v) ? v : "en") as TranscriptionLanguage;
}

// Deepgram counts keyterm TOKENS (limit 500 per request). Its tokenizer is not published, so estimate
// conservatively (≈ 1 token per 3 characters, at least 1 per word) and stay well under the limit.
const KEYTERM_TOKEN_BUDGET = 400;
const MAX_KEYTERMS = 100;

export const estimateTokens = (term: string) =>
  term
    .split(/\s+/)
    .filter(Boolean)
    .reduce((n, w) => n + Math.max(1, Math.ceil(w.length / 3)), 0);

/**
 * Merge vocabularies in priority order (meeting-specific first, then organisation defaults), dedupe
 * case-insensitively, drop characters Deepgram documents as invalid inside a term (commas, semicolons, line
 * breaks, weights like "term:2"), and cap by estimated token budget.
 */
export function buildKeyterms(...lists: (string[] | undefined)[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  let tokens = 0;
  for (const list of lists)
    for (const raw of list ?? []) {
      const term = raw
        .replace(/[,;\r\n]+/g, " ")
        .replace(/:\d+(\.\d+)?$/, "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 60);
      if (!term) continue;
      const key = term.toLowerCase();
      if (seen.has(key)) continue;
      const t = estimateTokens(term);
      if (out.length >= MAX_KEYTERMS || tokens + t > KEYTERM_TOKEN_BUDGET) continue;
      seen.add(key);
      out.push(term);
      tokens += t;
    }
  return out;
}

/** Streaming (/v1/listen websocket) query for one audio source: 16 kHz mono linear16. */
export function streamingQuery(o: ListenOptions): URLSearchParams {
  const lang = deepgramLanguage(o.language);
  const p = new URLSearchParams({
    model: o.model,
    encoding: "linear16",
    sample_rate: "16000",
    channels: "1",
    language: lang.language,
    interim_results: "true",
    punctuate: "true",
    smart_format: "true",
    // Code-switching: Deepgram recommends 100 ms. Monolingual: configurable (default 300 ms).
    endpointing: String(lang.codeSwitching ? 100 : o.endpointingMs),
    utterance_end_ms: "1000",
    vad_events: "true",
  });
  for (const h of lang.hints) p.append("language_hint", h);
  // diarize_model replaces the deprecated diarize=true; never send both (HTTP 400). v2 is batch-only (HTTP 400).
  if (o.diarize) p.set("diarize_model", o.diarizeModel === "v2" ? "latest" : o.diarizeModel);
  for (const k of o.keyterms) p.append("keyterm", k);
  return p;
}

/** Pre-recorded (batch) query used by post-meeting refinement. Diarizer v2 is only available here. */
export function batchQuery(o: ListenOptions): URLSearchParams {
  const lang = deepgramLanguage(o.language);
  const p = new URLSearchParams({
    model: o.model,
    language: lang.language,
    punctuate: "true",
    smart_format: "true",
    utterances: "true",
  });
  for (const h of lang.hints) p.append("language_hint", h);
  if (o.diarize) p.set("diarize_model", o.diarizeModel);
  for (const k of o.keyterms) p.append("keyterm", k);
  return p;
}

/** Query string safe to log: keyterms (meeting vocabulary may contain names) are counted, not printed. */
export function redactQuery(p: URLSearchParams): string {
  const copy = new URLSearchParams(p);
  const n = copy.getAll("keyterm").length;
  copy.delete("keyterm");
  return copy.toString() + (n ? `&keyterm=[${n} terms]` : "");
}
