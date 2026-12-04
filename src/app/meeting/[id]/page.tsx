"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { AppHeader } from "@/components/AppHeader";
import { AudioMeter } from "@/components/AudioMeter";
import { ConnectionBanner } from "@/components/ConnectionBanner";
import { NotesPanel } from "@/components/NotesPanel";
import { RecordingControls } from "@/components/RecordingControls";
import { ShareDialog } from "@/components/ShareDialog";
import { TranscriptPanel } from "@/components/TranscriptPanel";
import { useAudioCapture } from "@/hooks/useAudioCapture";
import { useMeetingSocket } from "@/hooks/useMeetingSocket";
import { useMeetingStatus } from "@/hooks/useMeetingStatus";
import { useTranscript } from "@/hooks/useTranscript";
import { api, appConfig, mockApi } from "@/lib/api";
import { beginCapture, captureClockMs, captureStats } from "@/lib/audio/captureSession";
import { sourcesFor, type MicProcessing } from "@/lib/audio/recorder";
import { formatDateTime } from "@/lib/format";
import type {
  MeetingDetail,
  MeetingNotes,
  RefinementState,
  ServerEvent,
  SourceMode,
} from "@/lib/types";

/**
 * Live meeting (blueprint section 10, screens 2–3).
 *
 * Recording flow:
 *   created → connecting → recording → stopping → processing → ready
 * On stop the transcript is drained and frozen, then notes are generated;
 * the transcript is never lost when notes fail — the page offers Retry.
 *
 * A completed meeting (status `ready` / `notes_failed`) opens in review
 * mode instead: notes on top, full transcript below, share available.
 * In demo mode the whole flow is simulated — no microphone is used and
 * the UI labels the data as demo data.
 */

const SESSION_KEY = "vinxa:session";

interface SessionConfig {
  source: "mic" | "tab";
  includeMic: boolean;
  title: string;
  micProcessing: MicProcessing;
}

function readSessionConfig(): SessionConfig {
  const fallback: SessionConfig = { source: "mic", includeMic: false, title: "", micProcessing: "voice" };
  try {
    const raw = window.sessionStorage.getItem(SESSION_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<SessionConfig>;
    return {
      source: parsed.source === "tab" ? "tab" : "mic",
      includeMic: parsed.includeMic === true,
      title: typeof parsed.title === "string" ? parsed.title : "",
      micProcessing: parsed.micProcessing === "raw" ? "raw" : "voice",
    };
  } catch {
    return fallback;
  }
}

export default function MeetingPage() {
  const params = useParams();
  const router = useRouter();
  const meetingId = String(params.id);

  const [meeting, setMeeting] = useState<MeetingDetail | null>(null);
  const [phase, setPhase] = useState<"loading" | "live" | "review" | "error">("loading");
  const [loadError, setLoadError] = useState<string | null>(null);
  const [captureError, setCaptureError] = useState<string | null>(null);
  const [socketError, setSocketError] = useState<string | null>(null);
  const [notes, setNotes] = useState<MeetingNotes | null>(null);
  const [processingLabel, setProcessingLabel] = useState("Finalizing transcript…");
  const [elapsedMs, setElapsedMs] = useState(0);
  const [demoLevel, setDemoLevel] = useState(0);
  const [evidenceTargetId, setEvidenceTargetId] = useState<string | null>(null);
  const [shareOpen, setShareOpen] = useState(false);
  const [shareUrl, setShareUrl] = useState<string | null>(null);
  const [shareCreating, setShareCreating] = useState(false);
  const [shareLinkId, setShareLinkId] = useState<string | null>(null);
  const [sourceMode, setSourceMode] = useState<SourceMode>("mic");
  const [micProcessing, setMicProcessing] = useState<MicProcessing>("voice");
  const [notesStale, setNotesStale] = useState(false);
  const [refinement, setRefinement] = useState<RefinementState | null>(null);
  const [showDiagnostics, setShowDiagnostics] = useState(false);

  const machine = useMeetingStatus("created");
  const transcript = useTranscript();
  const capture = useAudioCapture();

  const startedAtRef = useRef<number | null>(null);
  const stopTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const flowStartedRef = useRef(false);

  /* ------------------------- notes polling ------------------------- */

  const pollNotes = useCallback(() => {
    let attempts = 0;
    const poll = async () => {
      attempts += 1;
      try {
        const detail = await api.getMeeting(meetingId);
        if (detail.notesStatus === "ready" && detail.notes) {
          setNotes(detail.notes);
          setRefinement(detail.refinement ?? null);
          machine.transition("ready");
          return;
        }
        if (detail.notesStatus === "failed") {
          machine.transition("notes_failed");
          return;
        }
      } catch {
        // Transient fetch failure — keep polling until the attempt budget ends.
      }
      if (attempts < 18) {
        pollTimerRef.current = setTimeout(poll, 1500);
      } else {
        machine.transition("notes_failed");
      }
    };
    void poll();
  }, [meetingId, machine]);

  const handleStopped = useCallback(() => {
    if (stopTimeoutRef.current) {
      clearTimeout(stopTimeoutRef.current);
      stopTimeoutRef.current = null;
    }
    machine.transition("processing");
    setProcessingLabel("Finalizing transcript…");
    if (appConfig.isDemoMode) {
      mockApi.markStopped(meetingId, transcript.segments);
    }
    setProcessingLabel("Generating notes…");
    pollNotes();
  }, [machine, meetingId, pollNotes, transcript.segments]);

  /* ------------------------- socket events ------------------------- */

  const handleSocketEvent = useCallback(
    (event: ServerEvent) => {
      if (event.type === "ready") {
        if (appConfig.isDemoMode) {
          startedAtRef.current = Date.now();
          machine.transition("recording");
          return;
        }
        capture
          .start(
            sourceMode,
            (frame) => socketRef.current?.sendFrame(frame),
            () => {
              // The audio source ended mid-recording (tab closed, device
              // unplugged). Stop cleanly instead of recording silence.
              setCaptureError(
                "The audio source ended — for example, the shared tab was closed. The recording was stopped and your transcript so far is kept.",
              );
              void handleStopRef.current();
            },
          )
          .then(() => {
            startedAtRef.current = Date.now();
            machine.transition("recording");
          })
          .catch((err: unknown) => {
            setCaptureError(
              err instanceof Error ? err.message : "Audio capture could not start.",
            );
            machine.transition("failed");
          });
        return;
      }
      if (event.type === "transcript") {
        transcript.handleEvent(event);
        return;
      }
      if (event.type === "stopped") {
        handleStopped();
        return;
      }
      if (event.type === "notes.ready") {
        void (async () => {
          try {
            const detail = await api.getMeeting(meetingId);
            if (detail.notes) {
              setNotes(detail.notes);
              setRefinement(detail.refinement ?? null);
              transcript.loadSegments(detail.segments);
              machine.transition("ready");
            }
          } catch {
            // Polling below will pick the notes up.
          }
        })();
        return;
      }
      if (event.type === "notes.failed") {
        machine.transition("notes_failed");
        return;
      }
      if (event.type === "error") {
        setSocketError(event.message);
        machine.transition("failed");
      }
    },
    [capture, handleStopped, machine, meetingId, sourceMode, transcript],
  );

  const socket = useMeetingSocket({
    demoMode: appConfig.isDemoMode,
    wsUrl: appConfig.wsUrl,
    onEvent: handleSocketEvent,
    onLevel: (level) => setDemoLevel(level),
  });
  const socketRef = useRef(socket);
  socketRef.current = socket;

  /* ------------------------- stop flow ------------------------- */

  const handleStop = useCallback(async () => {
    if (machine.status !== "recording") return;
    machine.transition("stopping");
    // Flush the last partial audio frame to the socket BEFORE sending stop,
    // so the final words are not lost (blueprint section 06).
    await capture.stop();
    await socketRef.current.sendStop();
    // Safety net: if the gateway never confirms the drain, proceed anyway
    // after 6 s — the transcript so far is already finalized.
    stopTimeoutRef.current = setTimeout(() => {
      if (machine.status === "stopping") handleStopped();
    }, 6000);
  }, [capture, handleStopped, machine]);
  const handleStopRef = useRef(handleStop);
  handleStopRef.current = handleStop;

  /* ------------------------- mount: load + begin ------------------------- */

  useEffect(() => {
    let cancelled = false;

    const begin = async () => {
      if (flowStartedRef.current) return;
      flowStartedRef.current = true;
      const config = readSessionConfig();
      const mode: SourceMode =
        config.source === "tab" ? (config.includeMic ? "tab+mic" : "tab") : "mic";
      setSourceMode(mode);
      setMicProcessing(config.micProcessing);

      try {
        const detail = await api.getMeeting(meetingId);
        if (cancelled) return;
        setMeeting(detail);
        if (detail.status === "ready" || detail.status === "notes_failed") {
          transcript.loadSegments(detail.segments);
          transcript.loadHighlights(detail.highlights ?? []);
          setNotes(detail.notes);
          setRefinement(detail.refinement ?? null);
          machine.reset(detail.status === "ready" ? "ready" : "notes_failed");
          setPhase("review");
          return;
        }
        if (["recording", "connecting", "stopping", "processing"].includes(detail.status)) {
          // Page was refreshed mid-meeting: the server finalizes that recording
          // on its own, so show what we have and wait for the notes.
          transcript.loadSegments(detail.segments);
          transcript.loadHighlights(detail.highlights ?? []);
          machine.reset("processing");
          setProcessingLabel("Generating notes…");
          setPhase("review");
          pollNotes();
          return;
        }
        setPhase("live");
        machine.transition("connecting");
        if (cancelled) return;
        socketRef.current.connect(meetingId, sourcesFor(mode), (resume) =>
          api.getTicket(meetingId, resume).then((t) => t.ticket),
        );
      } catch (err) {
        if (cancelled) return;
        setLoadError(
          err instanceof Error ? err.message : "Could not load this meeting.",
        );
        setPhase("error");
      }
    };

    void begin();
    return () => {
      cancelled = true;
      flowStartedRef.current = false;
      if (pollTimerRef.current) clearTimeout(pollTimerRef.current);
      if (stopTimeoutRef.current) clearTimeout(stopTimeoutRef.current);
      socketRef.current.disconnect();
      capture.stop();
    };
    // Intentionally run once on mount; the socket/capture objects are stable refs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [meetingId]);

  /* ------------------------- post-meeting refinement ------------------------- */

  // Preliminary notes are shown immediately. If the owner opted into refinement,
  // poll until the high-accuracy transcript replaces the live one, then reload
  // the transcript and the regenerated ("refined") notes. Corrections made in
  // the meantime are kept by the server.
  useEffect(() => {
    if (!refinement || !["pending", "running"].includes(refinement.status)) return;
    if (machine.status !== "ready" && phase !== "review") return;
    const t = setTimeout(async () => {
      try {
        const detail = await api.getMeeting(meetingId);
        setRefinement(detail.refinement ?? null);
        if (detail.refinement?.status === "done") {
          transcript.loadSegments(detail.segments);
          if (detail.notes) setNotes(detail.notes);
        }
      } catch {
        // try again on the next tick
      }
    }, 3000);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refinement, machine.status, phase, meetingId]);

  /* ------------------------- capture diagnostics ------------------------- */

  // Every 5 s while recording: send capture health (levels and counts only —
  // never audio or text) so the server log can explain a bad transcript.
  useEffect(() => {
    if (machine.status !== "recording" || appConfig.isDemoMode) return;
    const t = setInterval(() => {
      const c = captureStats();
      socketRef.current.sendDiagnostics({
        sampleRate: c?.sampleRate,
        bufferedFrames: socketRef.current.stats.queued,
      });
    }, 5000);
    return () => clearInterval(t);
  }, [machine.status]);

  /* ------------------------- elapsed timer ------------------------- */

  useEffect(() => {
    if (machine.status !== "recording") return;
    const timer = setInterval(() => {
      if (startedAtRef.current !== null) {
        setElapsedMs(Date.now() - startedAtRef.current);
      }
    }, 250);
    return () => clearInterval(timer);
  }, [machine.status]);

  /* ------------------------- actions ------------------------- */

  const retryRecording = () => {
    // Re-start capture inside this click so the tab picker is allowed.
    if (!appConfig.isDemoMode) beginCapture(sourceMode, micProcessing).catch(() => undefined);
    setCaptureError(null);
    setSocketError(null);
    machine.reset("created");
    machine.transition("connecting");
    socketRef.current.connect(meetingId, sourcesFor(sourceMode), (resume) =>
      api.getTicket(meetingId, resume).then((t) => t.ticket),
    );
  };

  const retryNotes = async () => {
    machine.transition("processing");
    setProcessingLabel("Generating notes…");
    try {
      const fresh = await api.retryNotes(meetingId);
      setNotes(fresh);
      setNotesStale(false);
      machine.transition("ready");
    } catch {
      machine.transition("notes_failed");
    }
  };

  const openShare = async () => {
    setShareOpen(true);
    setShareCreating(true);
    setShareUrl(null);
    try {
      const link = await api.createShare(meetingId);
      setShareUrl(link.url);
      setShareLinkId(link.id);
    } catch {
      setShareUrl(null);
    } finally {
      setShareCreating(false);
    }
  };

  const handleEvidenceClick = (segmentId: string) => {
    setEvidenceTargetId(segmentId);
    setTimeout(() => setEvidenceTargetId(null), 3000);
  };

  /** Correct a transcript line (review mode). Notes are regenerated on request, never silently. */
  const handleCorrect = async (segmentId: string, change: { text?: string; speaker?: string }) => {
    const { segment, notesStale: stale } = await api.correctSegment(meetingId, segmentId, change);
    transcript.updateSegment(segment);
    if (stale) setNotesStale(true);
  };

  const handleHighlight = () => {
    // The capture clock is the transcript's clock; wall-clock time drifts from it
    // when the audio thread stalls or the tab is throttled.
    const clock = captureClockMs();
    const offset = clock > 0 ? clock : startedAtRef.current !== null ? Date.now() - startedAtRef.current : elapsedMs;
    transcript.addHighlight(offset);
    socketRef.current.sendHighlight(offset);
  };

  /* ------------------------- render ------------------------- */

  const level = appConfig.isDemoMode ? demoLevel : capture.level;
  const sourceLabel =
    sourceMode === "mic"
      ? "Microphone"
      : sourceMode === "tab"
        ? "Shared meeting tab"
        : "Tab + microphone";

  if (phase === "loading") {
    return (
      <div className="min-h-screen">
        <AppHeader />
        <main className="mx-auto max-w-3xl px-4 py-16 text-center">
          <div className="mx-auto h-8 w-8 animate-spin rounded-full border-2 border-brand border-t-transparent" aria-hidden="true" />
          <p className="mt-4 text-slate-600 dark:text-slate-400">Preparing your meeting…</p>
        </main>
      </div>
    );
  }

  if (phase === "error") {
    return (
      <div className="min-h-screen">
        <AppHeader />
        <main className="mx-auto max-w-xl px-4 py-16">
          <div className="rounded-3xl border border-red-200 bg-white p-8 text-center shadow-card dark:border-red-500/30 dark:bg-slate-900">
            <h1 className="text-lg font-semibold text-slate-900 dark:text-white">Couldn’t open this meeting</h1>
            <p className="mt-2 text-sm text-slate-600 dark:text-slate-400">{loadError}</p>
            <Link href="/" className="mt-6 inline-block rounded-full bg-brand px-5 py-2.5 text-sm font-semibold text-white hover:bg-brand-dark">
              Back to home
            </Link>
          </div>
        </main>
      </div>
    );
  }

  const isLiveView =
    phase === "live" &&
    ["connecting", "recording", "stopping", "failed", "interrupted"].includes(machine.status);
  const isNotesView =
    phase === "review" ||
    ["processing", "ready", "notes_failed"].includes(machine.status);

  return (
    <div className="min-h-screen">
      <AppHeader />

      <main className="mx-auto max-w-3xl px-4 pb-16 pt-6">
        <div className="mb-4">
          <ConnectionBanner
            socketStatus={socket.status}
            droppedFrames={socket.droppedFrames}
            lastError={socket.lastError ?? socketError}
          />
        </div>

        <div className="mb-1 flex items-baseline justify-between gap-3">
          <h1 className="truncate text-2xl font-bold text-slate-900 dark:text-white">
            {meeting?.title ?? "Meeting"}
          </h1>
          {meeting && (
            <span className="shrink-0 text-xs text-slate-500 dark:text-slate-400">
              {formatDateTime(meeting.startedAt)}
            </span>
          )}
        </div>
        <p className="text-sm text-slate-500 dark:text-slate-400">
          Source: {sourceLabel}
          {appConfig.isDemoMode ? " · Demo data" : ""}
        </p>

        {isLiveView && (
          <section aria-label="Live recording" className="mt-5">
            <div className="rounded-3xl border border-slate-200 bg-white p-5 shadow-card sm:p-6 dark:border-slate-700 dark:bg-slate-900">
              <RecordingControls
                elapsedMs={elapsedMs}
                stopping={machine.status === "stopping"}
                onStop={() => void handleStop()}
              />
              <div className="mt-4">
                <AudioMeter level={machine.status === "recording" ? level : 0} />
              </div>

              {(captureError || socketError) && (
                <div role="alert" className="mt-4 rounded-xl bg-red-50 px-4 py-3 text-sm text-red-700 dark:bg-red-500/10 dark:text-red-300">
                  <p className="font-medium">Something went wrong</p>
                  <p className="mt-1">{captureError ?? socketError}</p>
                  <div className="mt-3 flex gap-2">
                    <button
                      type="button"
                      onClick={retryRecording}
                      className="rounded-full bg-red-600 px-4 py-2 text-xs font-semibold text-white hover:bg-red-700"
                    >
                      Try again
                    </button>
                    <button
                      type="button"
                      onClick={() => router.push("/")}
                      className="rounded-full border border-slate-300 px-4 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-600 dark:text-slate-200 dark:hover:bg-slate-800"
                    >
                      Back to home
                    </button>
                  </div>
                </div>
              )}

              {machine.status === "connecting" && !captureError && (
                <p className="mt-4 text-sm text-slate-500 dark:text-slate-400">
                  Connecting to the transcription service…
                </p>
              )}

              <div className="mt-5">
                <TranscriptPanel
                  segments={transcript.segments}
                  interim={transcript.interim}
                  highlights={transcript.highlights}
                  evidenceTargetId={evidenceTargetId}
                  onHighlight={handleHighlight}
                  highlightDisabled={machine.status !== "recording"}
                />
              </div>

              <p className="mt-3 text-xs text-slate-500 dark:text-slate-400">
                Connection:{" "}
                {socket.status === "live"
                  ? "Live"
                  : socket.status === "failed"
                    ? "Lost — transcript kept"
                    : socket.status === "degraded"
                      ? "Unstable"
                      : "Connecting…"}{" "}
                | Finalized lines: {transcript.finalizedCount}{" "}
                {!appConfig.isDemoMode && (
                  <button
                    type="button"
                    onClick={() => setShowDiagnostics((v) => !v)}
                    className="ml-1 underline decoration-dotted underline-offset-2 hover:text-brand"
                  >
                    {showDiagnostics ? "Hide details" : "Details"}
                  </button>
                )}
              </p>
              {showDiagnostics && (
                <div className="mt-2 rounded-xl bg-slate-50 px-3 py-2 font-mono text-[11px] leading-relaxed text-slate-600 dark:bg-slate-800 dark:text-slate-300">
                  <div>
                    client: queued {socket.stats.queued} · awaiting ack {socket.stats.unacked} · dropped{" "}
                    {socket.droppedFrames} · reconnects {socket.stats.reconnects}
                    {captureStats() ? ` · ${captureStats()!.sampleRate} Hz · audio glitches ${captureStats()!.glitches}` : ""}
                  </div>
                  {Object.entries(socket.diagnostics ?? {}).map(([src, d]) =>
                    d ? (
                      <div key={src}>
                        {src}: level {Math.round((capture.levels[src as "mic" | "tab"] ?? 0) * 100)}% · stt {d.sttState}
                        {d.sttReconnects ? ` (${d.sttReconnects} reconnects)` : ""} · frames {d.framesReceived} · missing{" "}
                        {d.framesMissing} · dup {d.framesDuplicate} · lag p50/p95 {d.sttLagMs.median ?? "–"}/{d.sttLagMs.p95 ?? "–"} ms
                        {d.echoSuppressedWords ? ` · echo words removed ${d.echoSuppressedWords}` : ""}
                      </div>
                    ) : null,
                  )}
                </div>
              )}
            </div>
          </section>
        )}

        {isNotesView && (
          <section aria-label="Meeting notes" className="mt-5 space-y-6">
            <NotesPanel
              status={
                machine.status === "processing"
                  ? "processing"
                  : machine.status === "notes_failed"
                    ? "failed"
                    : "ready"
              }
              processingLabel={processingLabel}
              notes={notes}
              segments={transcript.segments}
              onEvidenceClick={handleEvidenceClick}
              onRetry={retryNotes}
              onShare={openShare}
            />

            {refinement && refinement.status !== "disabled" && (
              <div
                role="status"
                className={`rounded-2xl px-4 py-3 text-sm ${
                  refinement.status === "failed"
                    ? "bg-amber-50 text-amber-800 dark:bg-amber-500/10 dark:text-amber-300"
                    : "bg-sky-50 text-sky-800 dark:bg-sky-500/10 dark:text-sky-300"
                }`}
              >
                {refinement.status === "pending" || refinement.status === "running" ? (
                  <>Preliminary notes. A higher-accuracy transcript is being prepared — refined notes will replace these automatically.</>
                ) : refinement.status === "done" ? (
                  <>Refined transcript and notes. The retained audio has been deleted.</>
                ) : (
                  <>Refinement did not complete ({refinement.error ?? "unknown error"}). Notes are from the live transcript; the retained audio has been deleted.</>
                )}
              </div>
            )}

            {notesStale && machine.status === "ready" && (
              <div className="flex items-center justify-between gap-3 rounded-2xl bg-amber-50 px-4 py-3 text-sm text-amber-800 dark:bg-amber-500/10 dark:text-amber-300">
                <span>You corrected the transcript. The notes were generated before that.</span>
                <button
                  type="button"
                  onClick={() => void retryNotes()}
                  className="shrink-0 rounded-full bg-amber-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-amber-700"
                >
                  Regenerate notes
                </button>
              </div>
            )}

            {transcript.segments.length > 0 && (
              <div>
                <h2 className="mb-2 text-lg font-semibold text-slate-900 dark:text-white">
                  Full transcript
                </h2>
                <TranscriptPanel
                  segments={transcript.segments}
                  interim={[]}
                  highlights={transcript.highlights}
                  evidenceTargetId={evidenceTargetId}
                  onHighlight={() => undefined}
                  highlightDisabled
                  title="Transcript — hover a line to correct it"
                  onCorrect={machine.status === "ready" || machine.status === "notes_failed" ? handleCorrect : undefined}
                />
              </div>
            )}
          </section>
        )}
      </main>

      <ShareDialog
        open={shareOpen}
        shareUrl={shareUrl}
        creating={shareCreating}
        onClose={() => setShareOpen(false)}
        onRevoke={async () => {
          try {
            if (shareLinkId) await api.revokeShare(meetingId, shareLinkId);
          } catch {
            // Revoke is best-effort in the UI; the link stays until confirmed.
          }
          setShareUrl(null);
          setShareOpen(false);
        }}
      />
    </div>
  );
}
