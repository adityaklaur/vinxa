/**
 * Cross-source echo guard for tab+mic recordings.
 *
 * Without headphones the meeting tab's audio plays on the laptop speakers and leaks back into the microphone,
 * typically 20–300 ms later and 10–25 dB quieter. Browser echo cancellation removes most of it, not all. Once
 * mic and tab are transcribed as SEPARATE streams, any residual leak would be transcribed twice — once from the
 * tab (correct speaker) and again from the mic (wrongly attributed to the local user).
 *
 * Because both sources share one meeting clock (frame seq), a leaked word appears on the mic stream with the
 * same text shortly AFTER the same word on the tab stream. This guard removes mic words that match a tab word
 * within that lag window. It works on words, so a genuine local reply spoken over remote audio keeps the local
 * words. It never touches tab words, and never runs in mic-only or tab-only recordings.
 *
 * Decision rule (per mic word): echo if some tab word with the same normalised text starts in
 * [mic.start − maxLagMs, mic.start + leadMs]. Short function words ("a", "the", "okay") are only
 * removed as part of a run of ≥ 2 consecutive echo words, so a local "okay" right after a remote "okay" survives.
 */
import type { Segment, Word } from "@vinxa/contracts";

export interface EchoGuardOptions {
  maxLagMs: number; // how late the leaked copy may arrive on the mic
  leadMs: number; // tolerance for timestamp jitter in the other direction
}

const DEFAULTS: EchoGuardOptions = { maxLagMs: 700, leadMs: 150 };
const STOP = new Set(["a", "an", "the", "i", "to", "and", "of", "is", "it", "yes", "no", "okay", "ok", "so", "um", "uh", "right", "yeah"]);

export const normWord = (w: string) =>
  w
    .normalize("NFC")
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]/gu, "");

export class EchoGuard {
  private tab: { t: string; s: number }[] = [];
  /** The tab's current (not yet final) words — replaced wholesale on every tab interim result. */
  private provisional: { t: string; s: number }[] = [];
  suppressedWords = 0;

  constructor(private o: EchoGuardOptions = DEFAULTS) {}

  /** Record finalized tab words (meeting-clock ms). */
  addTabWords(words: Word[]) {
    for (const w of words) {
      const t = normWord(w.w);
      if (t) this.tab.push({ t, s: w.s });
    }
    // keep ~60 s of history; mic finals are never older than that
    const horizon = (this.tab[this.tab.length - 1]?.s ?? 0) - 60_000;
    while (this.tab.length && this.tab[0].s < horizon) this.tab.shift();
  }

  /**
   * Record the tab's live (interim) words. Lets held mic finals be checked against tab speech the provider has
   * heard but not yet finalized, so they can be released without waiting for the tab's final.
   */
  setTabInterim(words: Word[]) {
    this.provisional = words.map((w) => ({ t: normWord(w.w), s: w.s })).filter((x) => x.t);
  }

  private isEchoWord(w: Word): boolean {
    const t = normWord(w.w);
    if (!t) return false;
    for (let i = this.tab.length - 1; i >= 0; i--) {
      const x = this.tab[i];
      if (x.s < w.s - this.o.maxLagMs) break;
      if (x.t === t && x.s <= w.s + this.o.leadMs) return true;
    }
    for (const x of this.provisional) if (x.t === t && x.s >= w.s - this.o.maxLagMs && x.s <= w.s + this.o.leadMs) return true;
    return false;
  }

  /** Mark echo words in a word list (exposed for interim rows and tests). */
  echoMask(words: Word[]): boolean[] {
    const raw = words.map((w) => this.isEchoWord(w));
    // stop-words only count as echo inside a run of ≥ 2 echo words
    return raw.map((e, i) => e && (!STOP.has(normWord(words[i].w)) || (raw[i - 1] ?? false) || (raw[i + 1] ?? false)));
  }

  /**
   * Remove echo words from a finalized mic segment. Returns the cleaned segment, or null when nothing of the
   * local speaker remains.
   */
  filterSegment(seg: Segment): Segment | null {
    const words = seg.words ?? [];
    if (!words.length) return seg;
    const mask = this.echoMask(words);
    const kept = words.filter((_, i) => !mask[i]);
    const removed = words.length - kept.length;
    if (!removed) return seg;
    this.suppressedWords += removed;
    if (!kept.length) return null;
    const confs = kept.map((w) => w.c).filter((c): c is number => c !== null);
    return {
      ...seg,
      words: kept,
      text: kept.map((w) => w.w).join(" "),
      startMs: kept[0].s,
      endMs: kept[kept.length - 1].e,
      confidence: confs.length ? Math.round((confs.reduce((a, b) => a + b, 0) / confs.length) * 1000) / 1000 : null,
    };
  }
}
