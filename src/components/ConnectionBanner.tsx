import { appConfig } from "@/lib/api";
import type { SocketStatus } from "@/lib/types";

/**
 * ConnectionBanner — one line that always tells the truth about the
 * connection. In demo mode it says so plainly: the transcript is
 * simulated and no backend is connected. Live mode shows the socket
 * state; a degraded or failed connection is shown, never hidden.
 */

export interface ConnectionBannerProps {
  socketStatus: SocketStatus;
  droppedFrames: number;
  lastError?: string | null;
}

export function ConnectionBanner({ socketStatus, droppedFrames, lastError }: ConnectionBannerProps) {
  if (appConfig.isDemoMode) {
    return (
      <div className="flex items-center gap-2 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-300">
        <span aria-hidden="true">●</span>
        <span>
          <strong>Demo mode</strong> — the transcript is simulated. Set{" "}
          <code className="rounded bg-amber-100 px-1 dark:bg-amber-500/20">NEXT_PUBLIC_API_URL</code>{" "}
          to connect the live backend.
        </span>
      </div>
    );
  }

  if (socketStatus === "failed") {
    return (
      <div className="rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800 dark:border-red-500/30 dark:bg-red-500/10 dark:text-red-300">
        <strong>Connection lost.</strong> {lastError ?? "Your finalized transcript is kept — stop and start a new recording to continue."}
      </div>
    );
  }

  if (socketStatus === "reconnecting") {
    return (
      <div className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-300">
        <strong>Reconnecting…</strong> Keep this tab open — audio is buffered (up to 30 s) and sent as soon as the
        connection is back, so nothing is lost.
      </div>
    );
  }

  if (socketStatus === "degraded") {
    return (
      <div className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-300">
        <strong>Slow connection</strong> —{" "}
        {droppedFrames > 0
          ? `${droppedFrames} audio ${droppedFrames === 1 ? "frame" : "frames"} could not be sent in time. The transcript may have small gaps.`
          : "audio is queued and catching up. Live text may lag."}
      </div>
    );
  }

  if (socketStatus === "live") {
    return (
      <div className="flex items-center gap-2 rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-800 dark:border-emerald-500/30 dark:bg-emerald-500/10 dark:text-emerald-300">
        <span className="inline-block h-2 w-2 animate-pulse rounded-full bg-emerald-600" aria-hidden="true" />
        <span>Live — connected to the transcription service.</span>
      </div>
    );
  }

  return (
    <div className="rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs text-slate-500 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-400">
      Connecting…
    </div>
  );
}
