/**
 * React binding. In a Next.js client component:
 *
 *   "use client";
 *   import { useVinxaRecording, VinxaApi } from "@vinxa/audio-kit";
 *   const api = new VinxaApi({ apiUrl: process.env.NEXT_PUBLIC_API_URL! });
 *   const { snapshot, start, stop, highlight } = useVinxaRecording(api);
 *   <button onClick={() => start({ title, source: "tab+mic", consentConfirmed: true })}>Record</button>
 */
import { useEffect, useRef, useState } from "react";
import { VinxaRecording, type RecordingSnapshot, type StartOptions } from "./controller.ts";
import type { VinxaApi } from "./session.ts";

export function useVinxaRecording(api: VinxaApi, workletUrl?: string) {
  const ref = useRef<VinxaRecording | null>(null);
  if (!ref.current) ref.current = new VinxaRecording(api, workletUrl);
  const [snapshot, setSnapshot] = useState<RecordingSnapshot>(ref.current.snapshot);

  useEffect(() => ref.current!.subscribe(setSnapshot), []);
  // Stop capture if the component unmounts mid-recording.
  useEffect(() => () => void ref.current?.stop(), []);

  return {
    snapshot,
    start: (o: StartOptions) => ref.current!.start(o),
    stop: () => ref.current!.stop(),
    highlight: (label?: string) => ref.current!.highlight(label),
  };
}
