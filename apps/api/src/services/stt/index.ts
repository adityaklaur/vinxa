import { config } from "../../config.ts";
import { createDeepgramStream } from "./deepgram.ts";
import { createMockStream } from "./mock.ts";
import type { SttOptions, SttStream } from "./types.ts";

/**
 * Provider selection. Real Deepgram whenever DEEPGRAM_API_KEY is set; the scripted mock otherwise.
 * The mock never recognises audio — it is labelled "mock" in every `ready` event and in /health, and the
 * evaluation harness refuses to score it. Add another provider by implementing SttStream (see types.ts).
 */
export function createSttStream(opts: SttOptions): SttStream {
  return config.deepgramKey ? createDeepgramStream(opts) : createMockStream(opts);
}
export const sttProviderName = () => (config.deepgramKey ? `deepgram:${config.deepgramModel}` : "mock");
export type { SttStream, SttOptions } from "./types.ts";
