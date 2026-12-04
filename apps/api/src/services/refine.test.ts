import { test } from "node:test";
import assert from "node:assert/strict";
import type { Segment } from "@vinxa/contracts";
import { buildRefinedSegments, dropEchoWords, mapSpeakers, type BatchWord } from "./refine.ts";
import { EchoGuard } from "./echoGuard.ts";

const bw = (text: string, startSec: number, speaker?: number, step = 0.3, sc?: number): BatchWord[] =>
  text.split(" ").map((w, i) => ({ word: w.toLowerCase(), punctuated_word: w, start: startSec + i * step, end: startSec + i * step + 0.25, confidence: 0.95, speaker, speaker_confidence: sc }));
const liveSeg = (speaker: string, startMs: number, endMs: number, speakerId = 0): Segment => ({ id: `seg_tab_${startMs}`, startMs, endMs, speaker, speakerId, text: "x", source: "tab" });
const opts = () => {
  let n = 3;
  return { singleLocal: false, nextLabel: () => ({ label: `Speaker ${n}`, speakerId: n++ }), labelIds: new Map<string, number | null>([["Speaker 1", 0], ["Speaker 2", 1]]), lowSpeakerConfidence: 0.6 };
};

test("mapSpeakers: batch speaker ids map one-to-one onto live labels by time overlap", () => {
  const batch = [...bw("hello there everyone", 0, 0), ...bw("thanks for joining", 2, 1)];
  const live = [liveSeg("Speaker 2", 0, 1000), liveSeg("Speaker 1", 2000, 3000)];
  const m = mapSpeakers(batch, live);
  assert.equal(m.get(0), "Speaker 2");
  assert.equal(m.get(1), "Speaker 1");
});

test("mapSpeakers: two batch speakers never collapse onto the same live label", () => {
  const batch = [...bw("one two three four", 0, 0), ...bw("five six", 1.3, 1)];
  const live = [liveSeg("Speaker 1", 0, 2000)]; // live merged both talkers into one label
  const m = mapSpeakers(batch, live);
  assert.equal(m.get(0), "Speaker 1");
  assert.equal(m.has(1), false);
});

test("buildRefinedSegments: a batch speaker the live pass missed gets a NEW label (no collision), splits at speaker change", () => {
  const batch = [...bw("one two three four", 0, 0), ...bw("five six", 1.3, 1)];
  const segs = buildRefinedSegments("tab", batch, [liveSeg("Speaker 1", 0, 2000)], opts());
  assert.deepEqual(segs.map((s) => [s.speaker, s.text]), [["Speaker 1", "one two three four"], ["Speaker 3", "five six"]]);
  assert.ok(segs.every((s) => s.origin === "refined" && s.id.startsWith("seg_ref_tab_")));
});

test("buildRefinedSegments: low batch speaker confidence marks the segment uncertain", () => {
  const segs = buildRefinedSegments("tab", bw("maybe me", 0, 0, 0.3, 0.2), [liveSeg("Speaker 1", 0, 1000)], opts());
  assert.equal(segs[0].speakerUncertain, true);
  assert.equal(segs[0].words![0].sc, 0.2);
});

test("buildRefinedSegments: splits on a long pause even for the same speaker", () => {
  const segs = buildRefinedSegments("mic", [...bw("first turn", 0), ...bw("second turn", 5)], [], { ...opts(), singleLocal: true, labelIds: new Map([["You", 2]]) });
  assert.deepEqual(segs.map((s) => [s.speaker, s.text]), [["You", "first turn"], ["You", "second turn"]]);
});

test("dropEchoWords: leaked tab words between two local turns are removed BEFORE segmentation (turns stay separate)", () => {
  const g = new EchoGuard();
  g.addTabWords(bw("Did you test it against staging", 9.4).map((w) => ({ w: w.punctuated_word!, s: w.start * 1000, e: w.end * 1000, c: 1 })));
  // the mic hears: local turn 1 … faint leak of the remote question (no long pause) … local turn 2
  const mic = [...bw("I finished the script", 7.9), ...bw("Did you test it against staging", 9.55), ...bw("Not yet", 11.6)];
  const kept = dropEchoWords(g, mic);
  assert.deepEqual(kept.map((w) => w.punctuated_word), ["I", "finished", "the", "script", "Not", "yet"]);
  const segs = buildRefinedSegments("mic", kept, [], { ...opts(), singleLocal: true, labelIds: new Map([["You", 2]]) });
  assert.equal(segs.length, 2, "the two local turns must not be merged into one segment spanning the remote turn");
});
