import { formatMs } from "@/lib/format";
import { speakerLabel } from "@/lib/types";
import type { TranscriptSegment } from "@/lib/types";

/**
 * TranscriptLine — one finalized transcript row: timestamp, speaker label,
 * text. Every row shows time and speaker, per the blueprint. Interim rows
 * are rendered dimmed with a "live" marker and are never treated as final.
 */

export interface TranscriptLineProps {
  segment: TranscriptSegment;
  highlighted?: boolean;
  flash?: boolean;
  isInterim?: boolean;
}

export function TranscriptLine({
  segment,
  highlighted = false,
  flash = false,
  isInterim = false,
}: TranscriptLineProps) {
  return (
    <div
      id={`segment-${segment.id}`}
      className={`flex gap-3 rounded-xl px-3 py-2.5 transition-colors ${
        flash
          ? "bg-amber-100 dark:bg-amber-500/20"
          : highlighted
            ? "bg-brand-light dark:bg-brand/20"
            : "hover:bg-slate-50 dark:hover:bg-slate-800/50"
      }`}
    >
      <span className="w-11 shrink-0 pt-0.5 font-mono text-xs tabular-nums text-slate-500 dark:text-slate-400">
        {formatMs(segment.startMs)}
      </span>
      <span
        className={`mt-0.5 h-fit shrink-0 rounded-full px-2 py-0.5 text-[11px] font-semibold ${
          segment.speaker === 0
            ? "bg-emerald-100 text-emerald-800 dark:bg-emerald-500/20 dark:text-emerald-300"
            : segment.speaker === 1
              ? "bg-sky-100 text-sky-800 dark:bg-sky-500/20 dark:text-sky-300"
              : "bg-slate-100 text-slate-600 dark:bg-slate-700 dark:text-slate-300"
        }`}
      >
        {speakerLabel(segment.speaker)}
      </span>
      <p
        className={`text-[15px] leading-relaxed ${
          isInterim
            ? "italic text-slate-500 dark:text-slate-400"
            : "text-slate-800 dark:text-slate-100"
        }`}
      >
        {segment.text}
        {isInterim && (
          <span className="ml-2 inline-flex items-center gap-1 text-xs not-italic text-brand">
            <span className="inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-brand" />
            live
          </span>
        )}
      </p>
    </div>
  );
}
