import { test } from "node:test";
import assert from "node:assert/strict";
import { TranscriptEngine } from "./transcript.ts";

const w = (word: string, start: number, end: number, speaker?: number) => ({ word, punctuated_word: word, start, end, speaker });

test("interim results produce a replaceable preview, not segments", () => {
  const e = new TranscriptEngine();
  const r = e.ingest({ isFinal: false, speechFinal: false, transcript: "", words: [w("Hello", 0.1, 0.4, 0), w("there", 0.5, 0.8, 0)] });
  assert.equal(r.finals.length, 0);
  assert.equal(r.interim?.text, "Hello there");
  assert.equal(r.interim?.speaker, "Speaker 1");
  assert.equal(e.segments.length, 0);
});

test("final results split by speaker change and get stable ids + ms timestamps", () => {
  const e = new TranscriptEngine();
  const r = e.ingest({
    isFinal: true,
    speechFinal: true,
    transcript: "",
    words: [w("Keep", 1.0, 1.2, 0), w("pricing.", 1.3, 1.6, 0), w("Agreed.", 2.0, 2.4, 1)],
  });
  assert.deepEqual(
    r.finals.map((s) => [s.id, s.speaker, s.text, s.startMs, s.endMs]),
    [
      ["seg_0001", "Speaker 1", "Keep pricing.", 1000, 1600],
      ["seg_0002", "Speaker 2", "Agreed.", 2000, 2400],
    ],
  );
  assert.equal(r.interim, null);
});

test("long pause splits a line; missing speaker is Unknown, never invented", () => {
  const e = new TranscriptEngine();
  const r = e.ingest({ isFinal: true, speechFinal: true, transcript: "", words: [w("One", 0, 0.3), w("two", 3, 3.3)] });
  assert.equal(r.finals.length, 2);
  assert.equal(r.finals[0].speaker, "Unknown");
});

test("re-sent finalized words are deduplicated by the watermark", () => {
  const e = new TranscriptEngine();
  e.ingest({ isFinal: true, speechFinal: false, transcript: "", words: [w("Alpha", 0, 0.5, 0)] });
  const r = e.ingest({ isFinal: true, speechFinal: true, transcript: "", words: [w("Alpha", 0, 0.5, 0), w("beta", 0.6, 0.9, 0)] });
  assert.equal(r.finals.length, 1);
  assert.equal(r.finals[0].text, "beta");
  assert.equal(e.segments.length, 2);
});

test("interim words already finalized are not shown again", () => {
  const e = new TranscriptEngine();
  e.ingest({ isFinal: true, speechFinal: false, transcript: "", words: [w("Alpha", 0, 0.5, 0)] });
  const r = e.ingest({ isFinal: false, speechFinal: false, transcript: "", words: [w("Alpha", 0, 0.5, 0), w("gamma", 0.7, 1, 0)] });
  assert.equal(r.interim?.text, "gamma");
});
