import { formatElapsed } from "@/lib/format";

/**
 * RecordingControls — the red recording indicator, elapsed timer and the
 * Stop button. Stop is a large, keyboard-accessible button: ending a
 * recording is the most important action on this screen.
 */

export interface RecordingControlsProps {
  elapsedMs: number;
  stopping: boolean;
  onStop: () => void;
}

export function RecordingControls({ elapsedMs, stopping, onStop }: RecordingControlsProps) {
  return (
    <div className="flex flex-wrap items-center gap-3">
      <span className="flex items-center gap-2 rounded-full bg-red-50 px-3 py-1.5 text-sm font-semibold text-red-700 dark:bg-red-500/10 dark:text-red-300">
        <span className="relative flex h-2.5 w-2.5">
          <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-red-500 opacity-75" />
          <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-red-600" />
        </span>
        Recording
      </span>
      <span
        className="font-mono text-xl font-semibold tabular-nums text-slate-900 dark:text-white"
        aria-label={`Elapsed time ${formatElapsed(elapsedMs)}`}
      >
        {formatElapsed(elapsedMs)}
      </span>
      <button
        type="button"
        onClick={onStop}
        disabled={stopping}
        className="ml-auto rounded-full bg-red-600 px-5 py-2.5 text-sm font-semibold text-white hover:bg-red-700 disabled:cursor-not-allowed disabled:opacity-50"
      >
        {stopping ? "Stopping…" : "Stop"}
      </button>
    </div>
  );
}
