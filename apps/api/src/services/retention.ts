/**
 * Temporary, encrypted retention of per-source meeting audio for post-meeting refinement.
 *
 * Only used when the meeting owner opted in (refinement.enabled + retainAudioConsent) and the server allows it
 * (REFINEMENT_ENABLED). Security properties:
 *  - Each meeting gets a random AES-256-GCM key that lives ONLY in this process's memory. Audio is written to
 *    disk encrypted in ~1 s authenticated chunks; files are 0600 in a 0700 directory under DATA_DIR/audio.
 *  - A server restart therefore makes retained audio unreadable; the startup sweep deletes it.
 *  - Audio is deleted as soon as refinement finishes (success or failure), when the meeting is deleted, and
 *    by an hourly sweep once AUDIO_RETENTION_HOURS have passed.
 *  - Audio is never served over HTTP and never leaves the server except to the STT provider.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { AudioSource } from "@vinxa/contracts";
import { config } from "../config.ts";

const ROOT = path.resolve(config.dataDir, "audio");
const keys = new Map<string, Buffer>();
const CHUNK_BYTES = 32000; // 1 s of 16 kHz s16le

const dirFor = (meetingId: string) => {
  if (!/^[0-9a-f-]{36}$/i.test(meetingId)) throw new Error("bad meeting id");
  return path.join(ROOT, meetingId);
};

export class AudioRetention {
  private buf: Buffer[] = [];
  private bytes = 0;
  private fd: number;
  private key: Buffer;
  written = 0;

  constructor(
    readonly meetingId: string,
    readonly source: AudioSource,
  ) {
    const dir = dirFor(meetingId);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!keys.has(meetingId)) keys.set(meetingId, crypto.randomBytes(32));
    this.key = keys.get(meetingId)!;
    this.fd = fs.openSync(path.join(dir, `${source}.vxa`), "a", 0o600);
  }

  write(pcm: Buffer) {
    this.buf.push(pcm);
    this.bytes += pcm.length;
    this.written += pcm.length;
    if (this.bytes >= CHUNK_BYTES) this.flush();
  }

  flush() {
    if (!this.bytes) return;
    const plain = Buffer.concat(this.buf);
    this.buf = [];
    this.bytes = 0;
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv("aes-256-gcm", this.key, iv);
    const enc = Buffer.concat([c.update(plain), c.final()]);
    const head = Buffer.alloc(4);
    head.writeUInt32LE(enc.length);
    fs.writeSync(this.fd, Buffer.concat([head, iv, c.getAuthTag(), enc]));
  }

  close() {
    this.flush();
    try {
      fs.closeSync(this.fd);
    } catch {
      /* already closed */
    }
  }
}

/** Decrypt one source's retained PCM (16 kHz mono s16le). Null if absent or the key is gone (server restarted). */
export function readRetainedAudio(meetingId: string, source: AudioSource): Buffer | null {
  const key = keys.get(meetingId);
  const file = path.join(dirFor(meetingId), `${source}.vxa`);
  if (!key || !fs.existsSync(file)) return null;
  const b = fs.readFileSync(file);
  const out: Buffer[] = [];
  for (let off = 0; off + 32 <= b.length; ) {
    const len = b.readUInt32LE(off);
    const iv = b.subarray(off + 4, off + 16);
    const tag = b.subarray(off + 16, off + 32);
    const d = crypto.createDecipheriv("aes-256-gcm", key, iv);
    d.setAuthTag(tag);
    out.push(Buffer.concat([d.update(b.subarray(off + 32, off + 32 + len)), d.final()]));
    off += 32 + len;
  }
  return Buffer.concat(out);
}

export function hasRetainedAudio(meetingId: string): boolean {
  return keys.has(meetingId) && fs.existsSync(dirFor(meetingId));
}

export function deleteRetainedAudio(meetingId: string) {
  keys.delete(meetingId);
  try {
    fs.rmSync(dirFor(meetingId), { recursive: true, force: true });
  } catch {
    /* nothing retained */
  }
}

/** Startup: keys are gone, so every retained file is unreadable — delete all. Hourly: enforce the time limit. */
export function startRetentionSweeper() {
  try {
    fs.rmSync(ROOT, { recursive: true, force: true });
  } catch {
    /* nothing to sweep */
  }
  const maxAge = config.audioRetentionHours * 3600_000;
  setInterval(() => {
    if (!fs.existsSync(ROOT)) return;
    for (const id of fs.readdirSync(ROOT)) {
      const st = fs.statSync(path.join(ROOT, id));
      if (Date.now() - st.mtimeMs > maxAge) {
        console.log(`[retention] deleting audio older than ${config.audioRetentionHours} h`);
        deleteRetainedAudio(id);
      }
    }
  }, 3600_000).unref();
}
