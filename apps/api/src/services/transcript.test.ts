import { test } from "node:test";
import assert from "node:assert/strict";
import { SpeakerRegistry, TranscriptEngine, type SttResult } from "./transcript.ts";

const w = (word: string, start: number, end: number, speaker?: number, confidence = 0.95) => ({ word, punctuated_word: word, start, end, speaker, confidence });
const final = (words: ReturnType<typeof w>[], extra: Partial<SttResult> = {}): SttResult => ({ isFinal: true, speechFinal: true, transcript: "", words, ...extra });
const interim = (words: ReturnType<typeof w>[]): SttResult => ({ isFinal: false, speechFinal: false, transcript: "", words });
const engine = (source: "mic" | "tab" = "mic", reg = new SpeakerRegistry(), single = false) => new TranscriptEngine({ source, registry: reg, singleLocalSpeaker: single });

test("interim results produce replaceable preview rows, not segments", () => {
  const e = engine();
  const r = e.ingest(interim([w("Hello", 0.1, 0.4, 0), w("there", 0.5, 0.8, 0)]));
  assert.equal(r.finals.length, 0);
  assert.equal(r.interim.length, 1);
  assert.equal(r.interim[0].text, "Hello there");
  assert.equal(r.interim[0].speaker, "Speaker 1");
  assert.equal(r.interim[0].id, "interim:mic:0");
  assert.equal(e.segments.length, 0);
});

test("REGRESSION: interim speaker is per word, not a majority vote over the whole result", () => {
  // old engine: 3 words of speaker 0 + 2 of speaker 1 → the whole row was labelled Speaker 1
  const r = engine().ingest(interim([w("I", 0, 0.2, 0), w("agree", 0.3, 0.6, 0), w("completely.", 0.7, 1.1, 0), w("Me", 1.4, 1.6, 1), w("too.", 1.7, 1.9, 1)]));
  assert.deepEqual(r.interim.map((i) => [i.speaker, i.text]), [
    ["Speaker 1", "I agree completely."],
    ["Speaker 2", "Me too."],
  ]);
});

test("interim words with no provider speaker are 'Pending', never invented", () => {
  const r = engine().ingest(interim([w("hmm", 0, 0.2)]));
  assert.equal(r.interim[0].speaker, "Pending");
  assert.equal(r.interim[0].speakerId, null);
});

test("final results split by speaker change and get globally unique ids + ms timestamps + words", () => {
  const e = engine("tab");
  const r = e.ingest(final([w("Keep", 1.0, 1.2, 0), w("pricing.", 1.3, 1.6, 0), w("Agreed.", 2.0, 2.4, 1)]));
  assert.deepEqual(
    r.finals.map((s) => [s.id, s.speaker, s.text, s.startMs, s.endMs, s.source]),
    [
      ["seg_tab_0001", "Speaker 1", "Keep pricing.", 1000, 1600, "tab"],
      ["seg_tab_0002", "Speaker 2", "Agreed.", 2000, 2400, "tab"],
    ],
  );
  assert.deepEqual(r.finals[0].words?.[0], { w: "Keep", s: 1000, e: 1200, c: 0.95 });
  assert.equal(r.finals[0].confidence, 0.95);
  assert.equal(r.finals[0].speakerConfidence, null, "streaming has no diarization confidence");
  assert.deepEqual(r.interim, []);
});

test("long pause splits a segment; missing speaker is Unknown and flagged uncertain", () => {
  const r = engine().ingest(final([w("One", 0, 0.3), w("two", 3, 3.3)]));
  assert.equal(r.finals.length, 2);
  assert.equal(r.finals[0].speaker, "Unknown");
  assert.equal(r.finals[0].speakerUncertain, true);
});

test("re-sent finalized words are deduplicated", () => {
  const e = engine();
  e.ingest(final([w("Alpha", 0, 0.5, 0)], { speechFinal: false }));
  const r = e.ingest(final([w("Alpha", 0, 0.5, 0), w("beta", 0.6, 0.9, 0)]));
  assert.equal(r.finals.length, 1);
  assert.equal(r.finals[0].text, "beta");
  assert.equal(e.segments.length, 2);
});

test("REGRESSION: a word whose start overlaps the previous final's end is kept (old watermark dropped it)", () => {
  const e = engine();
  e.ingest(final([w("still", 13.2, 13.6, 0)]));
  // provider timings overlap by 60 ms across the final boundary
  const r = e.ingest(final([w("open.", 13.54, 13.9, 0)]));
  assert.equal(r.finals.length, 1);
  assert.equal(r.finals[0].text, "open.");
});

test("interim words already finalized are not shown again", () => {
  const e = engine();
  e.ingest(final([w("Alpha", 0, 0.5, 0)], { speechFinal: false }));
  const r = e.ingest(interim([w("Alpha", 0, 0.5, 0), w("gamma", 0.7, 1, 0)]));
  assert.equal(r.interim[0].text, "gamma");
});

test("speaker namespaces: mic speaker 0 and tab speaker 0 get different labels from one registry", () => {
  const reg = new SpeakerRegistry();
  const mic = engine("mic", reg);
  const tab = engine("tab", reg);
  const a = mic.ingest(final([w("hi", 0, 0.3, 0)])).finals[0];
  const b = tab.ingest(final([w("hello", 0.5, 0.9, 0)])).finals[0];
  assert.equal(a.speaker, "Speaker 1");
  assert.equal(b.speaker, "Speaker 2");
  assert.notEqual(a.speakerKey, b.speakerKey);
  assert.equal(mic.ingest(final([w("again", 2, 2.3, 0)])).finals[0].speaker, "Speaker 1", "labels are stable");
});

test("single local speaker: every mic word is 'You' regardless of provider speaker ids", () => {
  const r = engine("mic", new SpeakerRegistry(), true).ingest(final([w("I", 0, 0.1, 0), w("will", 0.2, 0.4, 1), w("do", 0.5, 0.7)]));
  assert.equal(r.finals.length, 1);
  assert.equal(r.finals[0].speaker, "You");
  assert.equal(r.finals[0].speakerUncertain, false);
});

test("a new STT epoch offsets timestamps and opens a new speaker namespace", () => {
  const reg = new SpeakerRegistry();
  const e = engine("tab", reg);
  e.ingest(final([w("before", 1, 1.4, 0)]));
  e.newEpoch(60_000);
  const s = e.ingest(final([w("after", 0.5, 0.9, 0)])).finals[0];
  assert.equal(s.startMs, 60_500);
  assert.equal(s.speakerKey, "tab:e1:0");
  assert.equal(s.speaker, "Speaker 2", "not silently assumed to be the same person as before the reconnect");
});

test("very short turn at a speaker change is flagged uncertain; the same words mid-turn are not", () => {
  const e = engine("tab");
  e.ingest(final([w("Is", 0, 0.2, 0), w("it", 0.3, 0.4, 0), w("ready?", 0.5, 0.9, 0)]));
  const yes = e.ingest(final([w("Yes.", 1.5, 1.8, 1)])).finals[0];
  assert.equal(yes.speakerUncertain, true);
  const cont = e.ingest(final([w("Okay.", 2.0, 2.3, 1)])).finals[0];
  assert.equal(cont.speakerUncertain, false);
});

test("final result window advances finalizedThroughMs even when it has no words", () => {
  const e = engine();
  e.ingest(final([], { start: 0, duration: 2.5 }));
  assert.equal(e.finalizedThroughMs, 2500);
});

test("registry restores labels so numbering continues after a rebuild", () => {
  const reg = new SpeakerRegistry([{ key: "tab:e0:0", label: "Speaker 3", speakerId: 2 }]);
  assert.equal(reg.get("tab:e0:0").label, "Speaker 3");
  assert.equal(reg.get("tab:e0:1").label, "Speaker 4");
  assert.equal(reg.get("tab:e0:1").speakerId, 3);
});
