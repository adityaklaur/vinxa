import { useEffect, useRef, useState } from "react";
import { TranscriptLine } from "./TranscriptLine";
import type { Highlight, InterimLine, TranscriptSegment } from "@/lib/types";

/**
 * TranscriptPanel — the live transcript (blueprint section 10).
 *
 * - Finalized lines are stable; the interim line is a replaceable preview.
 * - Auto-scroll only while the viewer is near the bottom. If they scroll
 *   up to read, new lines do not yank the view — a "Jump to latest"
 *   button appears instead.
 * - Highlight marks the current moment (P1); evidence clicks from the
 *   notes scroll the matching line into view and flash it.
 */

export interface TranscriptPanelProps {
  segments: TranscriptSegment[];
  interim: InterimLine[];
  highlights: Highlight[];
  evidenceTargetId: string | null;
  onHighlight: () => void;
  highlightDisabled?: boolean;
  title?: string;
  /** Review mode: correct a line's text or speaker. */
  onCorrect?: (segmentId: string, change: { text?: string; speaker?: string }) => Promise<void>;
}

export function TranscriptPanel({
  segments,
  interim,
  highlights,
  evidenceTargetId,
  onHighlight,
  highlightDisabled = false,
  title = "Live transcript",
  onCorrect,
}: TranscriptPanelProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const nearBottomRef = useRef(true);
  const [showJump, setShowJump] = useState(false);

  const scrollToBottom = () => {
    const el = containerRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  };

  const handleScroll = () => {
    const el = containerRef.current;
    if (!el) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    nearBottomRef.current = nearBottom;
    setShowJump(!nearBottom && segments.length > 0);
  };

  useEffect(() => {
    if (nearBottomRef.current) scrollToBottom();
    else setShowJump(segments.length > 0);
  }, [segments, interim, segments.length]);

  useEffect(() => {
    if (!evidenceTargetId) return;
    const el = document.getElementById(`segment-${evidenceTargetId}`);
    el?.scrollIntoView({ behavior: "smooth", block: "center" });
  }, [evidenceTargetId]);

  const multiSource = new Set(segments.map((s) => s.source).filter(Boolean)).size > 1;
  const speakerOptions = Array.from(
    new Set(segments.map((s) => s.label).filter((l): l is string => !!l && l !== "Unknown" && l !== "Pending")),
  ).sort();

  const isHighlighted = (segment: TranscriptSegment): boolean =>
    highlights.some(
      (h) => h.offsetMs >= segment.startMs && h.offsetMs <= segment.endMs,
    );

  return (
    <div className="flex flex-col">
      <div className="mb-2 flex items-center justify-between">
        <h2 className="text-sm font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
          {title}
        </h2>
        <button
          type="button"
          onClick={onHighlight}
          disabled={highlightDisabled}
          className="rounded-full border border-slate-300 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-40 dark:border-slate-600 dark:text-slate-200 dark:hover:bg-slate-800"
        >
          ★ Highlight this moment
        </button>
      </div>

      <div
        ref={containerRef}
        onScroll={handleScroll}
        className="relative max-h-[52vh] min-h-[280px] overflow-y-auto rounded-2xl border border-slate-200 bg-white p-2 dark:border-slate-700 dark:bg-slate-900"
        aria-live="polite"
        aria-label="Live transcript"
      >
        {segments.length === 0 && interim.length === 0 && (
          <p className="px-3 py-8 text-center text-sm text-slate-400 dark:text-slate-500">
            Speak to see the transcript appear here, word by word.
          </p>
        )}
        {segments.map((segment) => (
          <TranscriptLine
            key={`${segment.id}:${segment.text.length}:${segment.label ?? ""}`}
            segment={segment}
            highlighted={isHighlighted(segment)}
            flash={evidenceTargetId === segment.id}
            showSource={multiSource}
            speakerOptions={speakerOptions}
            onCorrect={onCorrect}
          />
        ))}
        {interim.map((row) => (
          <TranscriptLine
            key={row.segmentId}
            segment={{
              id: row.segmentId,
              startMs: row.startMs,
              endMs: row.startMs,
              speaker: row.speaker,
              text: row.text,
              label: row.label,
              source: row.source,
              words: row.words,
            }}
            isInterim
            showSource={multiSource}
          />
        ))}
      </div>

      {showJump && (
        <button
          type="button"
          onClick={() => {
            scrollToBottom();
            setShowJump(false);
            nearBottomRef.current = true;
          }}
          className="mt-2 self-center rounded-full bg-brand px-4 py-1.5 text-xs font-semibold text-white hover:bg-brand-dark"
        >
          ↓ Jump to latest
        </button>
      )}

      {highlights.length > 0 && (
        <div className="mt-3 flex flex-wrap gap-2">
          {highlights.map((highlight) => (
            <span
              key={highlight.id}
              className="rounded-full bg-amber-100 px-3 py-1 text-xs font-medium text-amber-800 dark:bg-amber-500/15 dark:text-amber-300"
            >
              ★ {highlight.label}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}
