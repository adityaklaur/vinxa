import { test } from "node:test";
import assert from "node:assert/strict";
import type { Segment, Word } from "@vinxa/contracts";
import { EchoGuard } from "./echoGuard.ts";

const words = (text: string, startMs: number, step = 300): Word[] =>
  text.split(" ").map((w, i) => ({ w, s: startMs + i * step, e: startMs + i * step + 250, c: 0.9 }));
const seg = (ws: Word[]): Segment => ({ id: "seg_mic_0001", startMs: ws[0].s, endMs: ws[ws.length - 1].e, speaker: "You", speakerId: 0, text: ws.map((w) => w.w).join(" "), source: "mic", words: ws });

test("a delayed copy of tab speech on the mic is removed entirely", () => {
  const g = new EchoGuard();
  g.addTabWords(words("Did you test it against the staging environment?", 10_000));
  assert.equal(g.filterSegment(seg(words("Did you test it against the staging environment?", 10_150))), null);
  assert.equal(g.suppressedWords, 8);
});

test("local speech overlapping remote echo keeps only the local words", () => {
  const g = new EchoGuard();
  g.addTabWords(words("please update the documentation", 5_000));
  const mixed = [...words("please update", 5_120), ...words("sure I will", 5_800)];
  const out = g.filterSegment(seg(mixed))!;
  assert.equal(out.text, "sure I will");
  assert.equal(out.startMs, 5_800);
});

test("a local one-word reply that repeats a remote stop-word is NOT removed", () => {
  const g = new EchoGuard();
  g.addTabWords(words("okay", 1_000));
  const out = g.filterSegment(seg(words("okay", 1_200)));
  assert.equal(out?.text, "okay");
});

test("the same words outside the lag window (a genuine repeat seconds later) are kept", () => {
  const g = new EchoGuard();
  g.addTabWords(words("migration script", 1_000));
  const out = g.filterSegment(seg(words("migration script", 4_000)));
  assert.equal(out?.text, "migration script");
});

test("text normalisation: punctuation and case do not defeat matching; Devanagari works", () => {
  const g = new EchoGuard();
  g.addTabWords([{ w: "Thursday.", s: 100, e: 400, c: 1 }, { w: "ठीक", s: 500, e: 700, c: 1 }, { w: "है", s: 750, e: 900, c: 1 }]);
  assert.deepEqual(g.echoMask([{ w: "thursday", s: 300, e: 500, c: 1 }, { w: "ठीक", s: 650, e: 800, c: 1 }, { w: "है", s: 900, e: 1000, c: 1 }]), [true, true, true]);
});

test("live (interim) tab words are matched too, and a tab final clears them", () => {
  const g = new EchoGuard();
  g.setTabInterim(words("ship the release on Friday", 2_000));
  assert.equal(g.filterSegment(seg(words("ship the release on Friday", 2_180))), null);
  g.setTabInterim([]);
  assert.equal(g.filterSegment(seg(words("ship the release on Friday", 2_180)))?.text, "ship the release on Friday");
});
