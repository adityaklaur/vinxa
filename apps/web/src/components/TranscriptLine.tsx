import { useState } from "react";
import { formatMs } from "@/lib/format";
import { speakerLabel } from "@/lib/types";
import type { TranscriptSegment } from "@/lib/types";

/**
 * TranscriptLine — one transcript row: timestamp, speaker label, text. Every
 * row shows time and speaker, per the blueprint. Interim rows are rendered
 * dimmed with a "live" marker and are never treated as final.
 *
 * Quality cues (never hidden, never invented):
 * - words the recogniser was unsure of (confidence < LOW_CONFIDENCE) are
 *   underlined with a dotted line and show their confidence on hover;
 * - a "?" next to the speaker means the attribution is a guess (a short turn
 *   at a speaker change, an unknown speaker, or low diarization confidence);
 * - in tab + mic recordings a small tag shows which source the line came from.
 * In review mode an "Edit" control lets the owner correct the text or
 * reassign the speaker; corrected rows are marked "edited".
 */

/** Words below this recogniser confidence are flagged. Override with NEXT_PUBLIC_LOW_CONFIDENCE. */
export const LOW_CONFIDENCE = Number(process.env.NEXT_PUBLIC_LOW_CONFIDENCE ?? 0.6);

const PALETTE = [
  "bg-emerald-100 text-emerald-800 dark:bg-emerald-500/20 dark:text-emerald-300",
  "bg-sky-100 text-sky-800 dark:bg-sky-500/20 dark:text-sky-300",
  "bg-violet-100 text-violet-800 dark:bg-violet-500/20 dark:text-violet-300",
  "bg-amber-100 text-amber-800 dark:bg-amber-500/20 dark:text-amber-300",
  "bg-rose-100 text-rose-800 dark:bg-rose-500/20 dark:text-rose-300",
  "bg-teal-100 text-teal-800 dark:bg-teal-500/20 dark:text-teal-300",
];
const NEUTRAL = "bg-slate-100 text-slate-600 dark:bg-slate-700 dark:text-slate-300";

function chipClass(segment: TranscriptSegment): string {
  if (segment.label === "You") return "bg-brand-light text-brand dark:bg-brand/20 dark:text-emerald-300";
  if (segment.speaker === null || segment.label === "Unknown" || segment.label === "Pending") return NEUTRAL;
  return PALETTE[segment.speaker % PALETTE.length];
}

export interface TranscriptLineProps {
  segment: TranscriptSegment;
  highlighted?: boolean;
  flash?: boolean;
  isInterim?: boolean;
  showSource?: boolean;
  /** Labels the owner can reassign this line to (review mode). */
  speakerOptions?: string[];
  /** Present → the row is editable. Resolves when saved. */
  onCorrect?: (segmentId: string, change: { text?: string; speaker?: string }) => Promise<void>;
}

export function TranscriptLine({
  segment,
  highlighted = false,
  flash = false,
  isInterim = false,
  showSource = false,
  speakerOptions = [],
  onCorrect,
}: TranscriptLineProps) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(segment.text);
  const [speaker, setSpeaker] = useState(segment.label ?? speakerLabel(segment.speaker));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const label = speakerLabel(segment.speaker, segment.label);

  const save = async () => {
    if (!onCorrect) return;
    const change: { text?: string; speaker?: string } = {};
    if (text.trim() && text.trim() !== segment.text) change.text = text.trim();
    if (speaker !== label) change.speaker = speaker;
    if (!change.text && !change.speaker) return setEditing(false);
    setSaving(true);
    setError(null);
    try {
      await onCorrect(segment.id, change);
      setEditing(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save the correction.");
    } finally {
      setSaving(false);
    }
  };

  const options = Array.from(new Set([label, ...speakerOptions, "Unknown"]));
  const nextSpeaker = `Speaker ${
    Math.max(0, ...speakerOptions.map((o) => Number(/^Speaker (\d+)$/.exec(o)?.[1] ?? 0))) + 1
  }`;

  return (
    <div
      id={`segment-${segment.id}`}
      className={`group flex gap-3 rounded-xl px-3 py-2.5 transition-colors ${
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
      <span className="flex shrink-0 flex-col items-start gap-1">
        <span className={`mt-0.5 h-fit rounded-full px-2 py-0.5 text-[11px] font-semibold ${chipClass(segment)}`}>
          {label}
          {segment.speakerUncertain && !isInterim && (
            <span
              className="ml-1 text-amber-600 dark:text-amber-400"
              title="Speaker attribution is uncertain — check who said this."
              aria-label="speaker uncertain"
            >
              ?
            </span>
          )}
        </span>
        {showSource && segment.source && (
          <span className="pl-1 text-[10px] uppercase tracking-wide text-slate-400" title={segment.source === "mic" ? "From your microphone" : "From the shared tab"}>
            {segment.source === "mic" ? "🎙 mic" : "🖥 tab"}
          </span>
        )}
      </span>

      <div className="min-w-0 flex-1">
        {editing ? (
          <div className="space-y-2">
            <textarea
              value={text}
              onChange={(e) => setText(e.target.value)}
              rows={Math.min(6, Math.ceil(text.length / 70) + 1)}
              maxLength={5000}
              className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-[15px] text-slate-900 focus:border-brand focus:outline-none dark:border-slate-600 dark:bg-slate-800 dark:text-white"
              aria-label="Corrected text"
            />
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <label className="text-slate-600 dark:text-slate-300">
                Speaker{" "}
                <select
                  value={speaker}
                  onChange={(e) => setSpeaker(e.target.value)}
                  className="rounded-md border border-slate-300 bg-white px-2 py-1 dark:border-slate-600 dark:bg-slate-800"
                >
                  {options.map((o) => (
                    <option key={o} value={o}>
                      {o}
                    </option>
                  ))}
                  <option value={nextSpeaker}>{nextSpeaker} (new)</option>
                </select>
              </label>
              <button
                type="button"
                onClick={() => void save()}
                disabled={saving}
                className="rounded-full bg-brand px-3 py-1 font-semibold text-white hover:bg-brand-dark disabled:opacity-50"
              >
                {saving ? "Saving…" : "Save"}
              </button>
              <button
                type="button"
                onClick={() => {
                  setEditing(false);
                  setText(segment.text);
                  setSpeaker(label);
                }}
                className="rounded-full border border-slate-300 px-3 py-1 text-slate-700 dark:border-slate-600 dark:text-slate-200"
              >
                Cancel
              </button>
              {error && <span className="text-red-600">{error}</span>}
            </div>
          </div>
        ) : (
          <p
            className={`text-[15px] leading-relaxed ${
              isInterim ? "italic text-slate-500 dark:text-slate-400" : "text-slate-800 dark:text-slate-100"
            }`}
          >
            {segment.words?.length && !segment.edited
              ? segment.words.map((w, i) => (
                  <span key={i}>
                    {i > 0 && " "}
                    {w.c !== null && w.c < LOW_CONFIDENCE && !isInterim ? (
                      <span
                        className="underline decoration-amber-500 decoration-dotted underline-offset-4"
                        title={`Low recognition confidence (${Math.round(w.c * 100)}%)`}
                      >
                        {w.w}
                      </span>
                    ) : (
                      w.w
                    )}
                  </span>
                ))
              : segment.text}
            {isInterim && (
              <span className="ml-2 inline-flex items-center gap-1 text-xs not-italic text-brand">
                <span className="inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-brand" />
                live
              </span>
            )}
            {segment.edited && <span className="ml-2 text-[11px] text-slate-400">edited</span>}
            {onCorrect && !isInterim && (
              <button
                type="button"
                onClick={() => setEditing(true)}
                className="ml-2 text-[11px] text-slate-400 opacity-0 hover:text-brand focus:opacity-100 group-hover:opacity-100"
              >
                Edit
              </button>
            )}
          </p>
        )}
      </div>
    </div>
  );
}
