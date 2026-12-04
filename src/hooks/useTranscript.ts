import { useCallback, useState } from "react";
import type {
  Highlight,
  InterimLine,
  ServerEvent,
  TranscriptSegment,
} from "@/lib/types";

/**
 * useTranscript — transcript normalization (blueprint section 06).
 *
 * Keeps replaceable interim (live-draft) lines — one set per audio source,
 * since mic and tab are transcribed separately and a source can have several
 * live rows when the speaker changes — and a list of finalized segments with
 * stable ids, kept in time order (sources finalize independently, so finals
 * can arrive out of order). Rules, per the blueprint:
 * - Interim lines never become notes input and never duplicate finalized text.
 * - On `is_final`, only the new finalized span is persisted; an
 *   overlapping interim preview is replaced, any unfinalized tail kept.
 * - Finalized ranges are deduplicated by segment id, so a repeated or
 *   re-sent final event cannot duplicate a line.
 * - Missing speakers render as "Unknown"; interim rows may show "Pending".
 *   Names are never invented.
 */

export interface TranscriptState {
  segments: TranscriptSegment[];
  /** Live rows across sources, in time order (empty when nobody is talking). */
  interim: InterimLine[];
  highlights: Highlight[];
  finalizedCount: number;
  handleEvent: (event: ServerEvent) => void;
  loadSegments: (segments: TranscriptSegment[]) => void;
  /** Replace one segment after a user correction. */
  updateSegment: (segment: TranscriptSegment) => void;
  loadHighlights: (highlights: Highlight[]) => void;
  addHighlight: (offsetMs: number) => Highlight;
  clear: () => void;
}

export function useTranscript(): TranscriptState {
  const [segments, setSegments] = useState<TranscriptSegment[]>([]);
  const [interims, setInterims] = useState<Record<string, InterimLine[]>>({});
  const [highlights, setHighlights] = useState<Highlight[]>([]);

  const handleEvent = useCallback((event: ServerEvent) => {
    if (event.type === "interim") {
      // protocol 2: the complete set of live rows for one source (empty = clear)
      setInterims((prev) => ({ ...prev, [event.source]: event.segments }));
      return;
    }
    if (event.type !== "transcript") return;

    if (event.kind === "interim") {
      // protocol 1 / demo: a single live row. An empty interim clears it.
      setInterims((prev) => ({
        ...prev,
        legacy: event.text
          ? [{ segmentId: event.segmentId, startMs: event.startMs, speaker: event.speaker, label: event.label, text: event.text }]
          : [],
      }));
      return;
    }

    // Final: persist only this finalized span, deduped by segment id.
    const segment: TranscriptSegment = {
      id: event.segmentId,
      startMs: event.startMs,
      endMs: event.endMs,
      speaker: event.speaker,
      text: event.text,
      label: event.label,
      source: event.source,
      words: event.words,
      confidence: event.confidence,
      speakerUncertain: event.speakerUncertain,
    };
    setSegments((prev) => {
      const existing = prev.findIndex((s) => s.id === segment.id);
      if (existing >= 0) {
        const next = [...prev];
        next[existing] = segment;
        return next;
      }
      return [...prev, segment].sort((a, b) => a.startMs - b.startMs);
    });
    // A final replaces its source's live-draft preview; the next interim opens a new one.
    setInterims((prev) => ({ ...prev, [event.source ?? "legacy"]: [] }));
  }, []);

  const loadSegments = useCallback((next: TranscriptSegment[]) => {
    setSegments([...next].sort((a, b) => a.startMs - b.startMs));
    setInterims({});
  }, []);

  const updateSegment = useCallback((segment: TranscriptSegment) => {
    setSegments((prev) => prev.map((s) => (s.id === segment.id ? segment : s)));
  }, []);

  const loadHighlights = useCallback((next: Highlight[]) => setHighlights(next), []);

  const addHighlight = useCallback((offsetMs: number): Highlight => {
    const highlight: Highlight = {
      id: `hl_${Date.now().toString(36)}`,
      offsetMs,
      label: `Highlight ${highlights.length + 1}`,
    };
    setHighlights((prev) => [...prev, highlight]);
    return highlight;
  }, [highlights.length]);

  const clear = useCallback(() => {
    setSegments([]);
    setInterims({});
    setHighlights([]);
  }, []);

  const interim = Object.values(interims)
    .flat()
    .sort((a, b) => a.startMs - b.startMs);

  return {
    segments,
    interim,
    highlights,
    finalizedCount: segments.length,
    handleEvent,
    loadSegments,
    updateSegment,
    loadHighlights,
    addHighlight,
    clear,
  };
}
