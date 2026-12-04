import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeFrame, encodeFrame } from "@vinxa/contracts";

test("protocol-2 frame codec round-trips source, seq (u32 LE), last flag and PCM", () => {
  const pcm = new Uint8Array([1, 2, 3, 4, 250, 251]);
  for (const [source, seq, last] of [["mic", 0, false], ["tab", 4_000_000_000, true]] as const) {
    const f = decodeFrame(encodeFrame(source, seq, pcm, last))!;
    assert.deepEqual([f.source, f.seq, f.last, [...f.pcm]], [source, seq, last, [...pcm]]);
  }
  const b = encodeFrame("tab", 0x01020304, pcm);
  assert.deepEqual([...b.subarray(0, 8)], [0x56, 0x32, 1, 0, 4, 3, 2, 1]);
});

test("decodeFrame rejects legacy raw PCM, unknown sources and odd-length PCM", () => {
  assert.equal(decodeFrame(new Uint8Array(3200)), null); // protocol-1 frame (no magic)
  const bad = encodeFrame("mic", 1, new Uint8Array(4));
  bad[2] = 7;
  assert.equal(decodeFrame(bad), null);
  assert.equal(decodeFrame(encodeFrame("mic", 1, new Uint8Array(5))), null);
});
