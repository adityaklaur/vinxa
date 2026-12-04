// Synced from vinxa/packages/contracts/src/frame.ts — keep the two in step (scripts/sync-frontend.mjs).
/** Audio constants + protocol-2 binary frame codec. No dependencies (safe for small browser bundles). */
export type FrameSource = "mic" | "tab";

export const AUDIO = {
  sampleRate: 16000,
  frameMs: 100,
  samplesPerFrame: 1600,
  bytesPerFrame: 3200,
  maxBufferedBytes: 64 * 1024, // ~2 s of PCM in the socket's send buffer
  frameHeaderBytes: 8,
} as const;

export const SOURCE_CODE: Record<FrameSource, number> = { mic: 0, tab: 1 };
export const SOURCE_BY_CODE: FrameSource[] = ["mic", "tab"];

/** Encode a protocol-2 binary frame. */
export function encodeFrame(source: FrameSource, seq: number, pcm: ArrayBuffer | Uint8Array, last = false): Uint8Array {
  const body = pcm instanceof Uint8Array ? pcm : new Uint8Array(pcm);
  const out = new Uint8Array(AUDIO.frameHeaderBytes + body.byteLength);
  const dv = new DataView(out.buffer);
  out[0] = 0x56; // "V"
  out[1] = 0x32; // "2"
  out[2] = SOURCE_CODE[source];
  out[3] = last ? 1 : 0;
  dv.setUint32(4, seq >>> 0, true);
  out.set(body, AUDIO.frameHeaderBytes);
  return out;
}

/** Decode a protocol-2 binary frame; null if it is not one (wrong magic, unknown source, odd PCM length). */
export function decodeFrame(buf: Uint8Array): { source: FrameSource; seq: number; last: boolean; pcm: Uint8Array } | null {
  if (buf.byteLength < AUDIO.frameHeaderBytes || buf[0] !== 0x56 || buf[1] !== 0x32) return null;
  const source = SOURCE_BY_CODE[buf[2]];
  if (!source) return null;
  const pcm = buf.subarray(AUDIO.frameHeaderBytes);
  if (pcm.byteLength % 2 !== 0) return null;
  const seq = new DataView(buf.buffer, buf.byteOffset, buf.byteLength).getUint32(4, true);
  return { source, seq, last: (buf[3] & 1) === 1, pcm };
}
