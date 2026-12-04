import { config } from "../../config.ts";
import { createDeepgramStream } from "./deepgram.ts";
import { createMockStream } from "./mock.ts";
import type { SttOptions, SttStream } from "./types.ts";

export function createSttStream(opts: SttOptions): SttStream {
  return config.deepgramKey ? createDeepgramStream(opts) : createMockStream();
}
export type { SttStream } from "./types.ts";
