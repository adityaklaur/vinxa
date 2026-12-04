import { test } from "node:test";
import assert from "node:assert/strict";
import { cer, cpWer, der, minCostAssignment, normalizeText, quantile, wer } from "./metrics.ts";

test("normalizeText: case, punctuation, apostrophes, small numbers, Devanagari danda", () => {
  assert.deepEqual(normalizeText("Let's ship it, OK? 2 days."), ["lets", "ship", "it", "okay", "two", "days"]);
  assert.deepEqual(normalizeText("Azure-DevOps / Jira"), ["azure", "devops", "jira"]);
  assert.deepEqual(normalizeText("हमने pricing को final कर दिया।"), ["हमने", "pricing", "को", "final", "कर", "दिया"]);
});

test("wer counts substitutions, deletions and insertions", () => {
  // two equally cheap alignments exist (3 subs, or 1 sub + 1 del + 1 ins); the total is what matters
  const r = wer("the cat sat on the mat", "the cat sit on mat today");
  assert.equal(r.sub + r.del + r.ins, 3);
  assert.equal(r.refLen, 6);
  const d = wer("a b c d", "a c d");
  assert.deepEqual([d.sub, d.del, d.ins], [0, 1, 0]);
  const i = wer("a b", "a x b");
  assert.deepEqual([i.sub, i.del, i.ins], [0, 0, 1]);
  assert.ok(Math.abs(r.rate - 3 / 6) < 1e-9);
  assert.equal(wer("same words here", "Same words, here.").rate, 0);
});

test("cer works on Devanagari without whitespace", () => {
  assert.equal(cer("नमस्ते दुनिया", "नमस्ते दुनिया").rate, 0);
  assert.ok(cer("नमस्ते", "नमस्त").rate > 0);
});

test("minCostAssignment finds the optimum (not greedy)", () => {
  // greedy would take (0,0)=1 then (1,1)=100 → 101; optimum is (0,1)+(1,0) = 2+2 = 4
  const pairs = minCostAssignment([
    [1, 2],
    [2, 100],
  ]);
  assert.deepEqual(pairs.sort(), [
    [0, 1],
    [1, 0],
  ]);
  // rectangular: 3 hyp speakers, 2 ref speakers
  assert.equal(minCostAssignment([[5, 0, 9], [0, 5, 9]]).length, 2);
});

test("der: perfect diarization under relabelling is 0; swapped halves give confusion", () => {
  const ref = [
    { speaker: "A", startMs: 0, endMs: 2000 },
    { speaker: "B", startMs: 2000, endMs: 4000 },
  ];
  assert.equal(der(ref, [{ speaker: "x", startMs: 0, endMs: 2000 }, { speaker: "y", startMs: 2000, endMs: 4000 }], 0).der, 0);
  // everything attributed to one hypothesis speaker → half the speech is confusion
  const one = der(ref, [{ speaker: "x", startMs: 0, endMs: 4000 }], 0);
  assert.ok(Math.abs(one.der - 0.5) < 0.01, String(one.der));
  // nothing detected → all missed
  assert.ok(Math.abs(der(ref, [], 0).der - 1) < 1e-9);
});

test("der counts overlapped reference speech per speaker", () => {
  const ref = [
    { speaker: "A", startMs: 0, endMs: 1000 },
    { speaker: "B", startMs: 500, endMs: 1000 },
  ];
  const r = der(ref, [{ speaker: "x", startMs: 0, endMs: 1000 }], 0);
  // 1500 ms of reference speech, 500 ms of B missed (only one hyp speaker during overlap)
  assert.ok(Math.abs(r.der - 500 / 1500) < 0.01, String(r.der));
});

test("cpWer: correct words but merged speakers are penalised; relabelling is free", () => {
  const ref = [
    { speaker: "A", text: "hello there" },
    { speaker: "B", text: "general kenobi" },
  ];
  assert.equal(cpWer(ref, [{ speaker: "S2", text: "hello there" }, { speaker: "S1", text: "general kenobi" }]).rate, 0);
  const merged = cpWer(ref, [{ speaker: "S1", text: "hello there general kenobi" }]);
  assert.ok(merged.rate > 0.9, String(merged.rate)); // 2 ins + 2 del over 4 words = 1.0
  assert.equal(wer("hello there general kenobi", "hello there general kenobi").rate, 0);
});

test("quantile interpolates", () => {
  assert.equal(quantile([1, 2, 3, 4], 0.5), 2.5);
  assert.equal(quantile([], 0.5), null);
});
