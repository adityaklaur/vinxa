/**
 * Offline stand-in for Deepgram, used when DEEPGRAM_API_KEY is not set.
 * It ignores the audio content and "hears" a scripted two-person conversation,
 * timed by how much audio has actually arrived — so the frontend, notes and share
 * flows can all be built and tested without any API key. Clearly labelled "mock" in the ready event.
 */
import type { SttResult, SttWord } from "../transcript.ts";
import type { SttOptions, SttStream } from "./types.ts";

const SCRIPT: [number, string][] = [
  [0, "Okay, let's finalize the launch pricing before Friday."],
  [1, "I looked at the numbers. I think we should keep pricing at 999 rupees per month."],
  [0, "Agreed. We decided to keep pricing at 999 rupees."],
  [1, "I will update the pricing sheet by Monday."],
  [0, "Great. Can you also check whether annual billing needs a discount?"],
  [1, "Not sure yet. Let's revisit annual discounts next week."],
  [0, "Sounds good. I'll send the launch email draft to marketing tomorrow."],
];
const WORD_MS = 330;
const GAP_MS = 700;

export function createMockStream(opts?: Partial<SttOptions>): SttStream {
  // A tab+mic recording opens two streams; the scripted lines are split so mic gets speaker 0's lines
  // and the tab gets speaker 1's — still a scripted demo, not recognition.
  const only = opts?.tag?.endsWith(":mic-both") ? 0 : opts?.tag?.endsWith(":tab-both") ? 1 : null;
  // Pre-compute word timings on the audio timeline.
  const lines: { words: SttWord[]; end: number }[] = [];
  let t = 800;
  for (const [speaker, text] of SCRIPT.filter(([sp]) => only === null || sp === only)) {
    const words = text.split(" ").map((w, i) => ({
      word: w.toLowerCase().replace(/[^\w']/g, ""),
      punctuated_word: w,
      start: (t + i * WORD_MS) / 1000,
      end: (t + (i + 1) * WORD_MS - 40) / 1000,
      speaker,
      confidence: 0.99,
    }));
    t += words.length * WORD_MS + GAP_MS;
    lines.push({ words, end: words[words.length - 1].end });
  }

  let audioMs = 0;
  let lineIdx = 0;
  let lastInterimCount = -1;

  const emit = (final: boolean) => {
    const line = lines[lineIdx];
    if (!line) return;
    const heard = final ? line.words : line.words.filter((w) => w.end * 1000 <= audioMs);
    if (!heard.length) return;
    const r: SttResult = {
      isFinal: final,
      speechFinal: final,
      start: heard[0].start,
      duration: heard[heard.length - 1].end - heard[0].start,
      words: heard,
      transcript: heard.map((w) => w.punctuated_word).join(" "),
    };
    stream.onResult(r);
  };

  const stream: SttStream = {
    provider: "mock",
    ready: Promise.resolve(),
    sendAudio(pcm) {
      audioMs += pcm.length / 32; // 16 kHz * 2 bytes = 32 bytes per ms
      const line = lines[lineIdx];
      if (!line) return;
      if (audioMs >= line.end * 1000 + 250) {
        emit(true);
        lineIdx++;
        lastInterimCount = -1;
      } else {
        const n = line.words.filter((w) => w.end * 1000 <= audioMs).length;
        if (n > 0 && n !== lastInterimCount) {
          lastInterimCount = n;
          emit(false);
        }
      }
    },
    async finish() {
      // Finalize whatever partially-heard line exists, like a provider Finalize would.
      const line = lines[lineIdx];
      if (line) {
        const heard = line.words.filter((w) => w.start * 1000 <= audioMs);
        if (heard.length)
          stream.onResult({
            isFinal: true,
            speechFinal: true,
            words: heard,
            transcript: heard.map((w) => w.punctuated_word).join(" "),
          });
        lineIdx = lines.length;
      }
      return true;
    },
    abort() {},
    configure: () => true,
    onResult: () => {},
    onError: () => {},
    onClose: () => {},
    onLag: () => {},
  };
  return stream;
}
