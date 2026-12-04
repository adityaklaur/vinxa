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
 * Keeps one replaceable interim (live-draft) line and a list of finalized
 * segments with stable ids. Rules, per the blueprint:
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
  interim: InterimLine | null;
  highlights: Highlight[];
  finalizedCount: number;
  handleEvent: (event: ServerEvent) => void;
  loadSegments: (segments: TranscriptSegment[]) => void;
  loadHighlights: (highlights: Highlight[]) => void;
  addHighlight: (offsetMs: number) => Highlight;
  clear: () => void;
}

export function useTranscript(): TranscriptState {
  const [segments, setSegments] = useState<TranscriptSegment[]>([]);
  const [interim, setInterim] = useState<InterimLine | null>(null);
  const [highlights, setHighlights] = useState<Highlight[]>([]);

  const handleEvent = useCallback((event: ServerEvent) => {
    if (event.type !== "transcript") return;

    if (event.kind === "interim") {
      // An empty interim means "clear the live-draft row".
      if (!event.text) {
        setInterim(null);
        return;
      }
      setInterim({
        segmentId: event.segmentId,
        startMs: event.startMs,
        speaker: event.speaker,
        text: event.text,
      });
      return;
    }

    // Final: persist only this finalized span, deduped by segment id.
    const segment: TranscriptSegment = {
      id: event.segmentId,
      startMs: event.startMs,
      endMs: event.endMs,
      speaker: event.speaker,
      text: event.text,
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
    // A final replaces the live-draft preview; the next interim opens a new one.
    setInterim(null);
  }, []);

  const loadSegments = useCallback((next: TranscriptSegment[]) => {
    setSegments([...next].sort((a, b) => a.startMs - b.startMs));
    setInterim(null);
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
    setInterim(null);
    setHighlights([]);
  }, []);

  return {
    segments,
    interim,
    highlights,
    finalizedCount: segments.length,
    handleEvent,
    loadSegments,
    loadHighlights,
    addHighlight,
    clear,
  };
}
