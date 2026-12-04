import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "vinxa-ret-"));
const { AudioRetention, readRetainedAudio, deleteRetainedAudio, hasRetainedAudio } = await import("./retention.ts");

test("retained audio round-trips, is encrypted at rest, and is deleted", () => {
  const id = "11111111-2222-3333-4444-555555555555";
  const r = new AudioRetention(id, "mic");
  const pcm = Buffer.alloc(3200 * 25);
  for (let i = 0; i < pcm.length; i += 2) pcm.writeInt16LE(((i * 37) % 20000) - 10000, i);
  for (let o = 0; o < pcm.length; o += 3200) r.write(pcm.subarray(o, o + 3200));
  r.close();
  const file = path.join(process.env.DATA_DIR!, "audio", id, "mic.vxa");
  const raw = fs.readFileSync(file);
  assert.equal(raw.includes(pcm.subarray(0, 64)), false, "plaintext PCM must not appear on disk");
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.ok(readRetainedAudio(id, "mic")!.equals(pcm));
  assert.equal(hasRetainedAudio(id), true);
  deleteRetainedAudio(id);
  assert.equal(fs.existsSync(file), false);
  assert.equal(readRetainedAudio(id, "mic"), null);
});

test("rejects path-traversal meeting ids", () => {
  assert.throws(() => new AudioRetention("../../etc", "mic"));
});
