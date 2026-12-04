"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { AppHeader } from "@/components/AppHeader";
import { ConsentDialog } from "@/components/ConsentDialog";
import { ConnectionBanner } from "@/components/ConnectionBanner";
import { SourcePicker } from "@/components/SourcePicker";
import { api, appConfig } from "@/lib/api";
import { beginCapture, endCapture } from "@/lib/audio/captureSession";
import { describeCaptureError } from "@/hooks/useAudioCapture";
import { formatDate, formatDuration } from "@/lib/format";
import { LANGUAGE_OPTIONS, type LocalSpeakerMode, type Meeting, type SourceMode, type TranscriptionLanguage } from "@/lib/types";
import type { MicProcessing } from "@/lib/audio/recorder";

/**
 * Home / new meeting (blueprint section 10, screen 1).
 *
 * Product headline, meeting title, source selector, include-microphone
 * toggle for tab mode, consent confirmation, Record button. If a
 * permission is denied later, the meeting screen shows the recovery
 * message — this screen explains the requirement up front.
 */

const SESSION_KEY = "vinxa:session";
const PREFS_KEY = "vinxa:prefs";

interface Prefs {
  language: TranscriptionLanguage;
  vocabulary: string;
  localSpeakerMode: LocalSpeakerMode;
  micProcessing: MicProcessing;
  refine: boolean;
}

/** First visit: guess the language from the browser locale; afterwards, remember the last choice. */
function defaultPrefs(): Prefs {
  const nav = typeof navigator !== "undefined" ? navigator.language : "en";
  const language: TranscriptionLanguage = nav.startsWith("hi") ? "hi" : nav === "en-IN" ? "en-IN" : "en";
  const base: Prefs = { language, vocabulary: "", localSpeakerMode: "single", micProcessing: "voice", refine: false };
  try {
    const saved = JSON.parse(window.localStorage.getItem(PREFS_KEY) ?? "{}") as Partial<Prefs>;
    return { ...base, ...saved, refine: false }; // consent to keep audio is asked every time
  } catch {
    return base;
  }
}

/** One term per line (or comma-separated); trimmed, deduplicated, max 100 × 60 chars. */
function parseVocabulary(raw: string): string[] {
  const seen = new Set<string>();
  return raw
    .split(/[\n,;]/)
    .map((t) => t.trim().slice(0, 60))
    .filter((t) => t && !seen.has(t.toLowerCase()) && seen.add(t.toLowerCase()))
    .slice(0, 100);
}

export default function HomePage() {
  const router = useRouter();
  const [title, setTitle] = useState("");
  const [source, setSource] = useState<"mic" | "tab">("mic");
  const [includeMic, setIncludeMic] = useState(false);
  const [prefs, setPrefs] = useState<Prefs>({ language: "en", vocabulary: "", localSpeakerMode: "single", micProcessing: "voice", refine: false });
  const [showAdvanced, setShowAdvanced] = useState(false);
  useEffect(() => setPrefs(defaultPrefs()), []);
  const updatePrefs = (p: Partial<Prefs>) => setPrefs((prev) => ({ ...prev, ...p }));
  const [consentOpen, setConsentOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [history, setHistory] = useState<Meeting[]>([]);
  const [historyLoading, setHistoryLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    api
      .listMeetings()
      .then((meetings) => {
        if (!cancelled) setHistory(meetings);
      })
      .catch(() => {
        // History is a convenience, not a blocker.
      })
      .finally(() => {
        if (!cancelled) setHistoryLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const sourceMode: SourceMode =
    source === "tab" ? (includeMic ? "tab+mic" : "tab") : "mic";
  const sourceLabel =
    sourceMode === "mic"
      ? "your microphone"
      : sourceMode === "tab"
        ? "a shared meeting tab"
        : "a shared meeting tab plus your microphone";

  const startRecording = async () => {
    // Start capture FIRST, synchronously inside this click: the browser only
    // shows the tab-share picker during a user gesture. The capture keeps
    // running across the navigation to the meeting page (src/lib/audio).
    const captureStarted = appConfig.isDemoMode ? Promise.resolve() : beginCapture(sourceMode, prefs.micProcessing);
    setConsentOpen(false);
    setCreating(true);
    setError(null);
    try {
      await captureStarted;
    } catch (err) {
      setError(describeCaptureError(err, sourceMode));
      setCreating(false);
      return;
    }
    try {
      const vocabulary = parseVocabulary(prefs.vocabulary);
      const { meetingId } = await api.createMeeting({
        title: title.trim() || "Untitled meeting",
        sourceMode,
        consentConfirmed: true,
        language: prefs.language,
        vocabulary: vocabulary.length ? vocabulary : undefined,
        localSpeakerMode: sourceMode === "tab+mic" ? prefs.localSpeakerMode : undefined,
        refinement: prefs.refine ? { enabled: true, retainAudioConsent: true } : undefined,
      });
      try {
        const { refine: _consentIsPerMeeting, ...remembered } = prefs;
        window.localStorage.setItem(PREFS_KEY, JSON.stringify(remembered));
        window.sessionStorage.setItem(
          SESSION_KEY,
          JSON.stringify({ source, includeMic, title: title.trim(), micProcessing: prefs.micProcessing }),
        );
      } catch {
        // Session storage unavailable — the meeting screen falls back to mic.
      }
      router.push(`/meeting/${meetingId}`);
    } catch (err) {
      void endCapture();
      setError(
        err instanceof Error && !/failed to fetch/i.test(err.message)
          ? err.message
          : "Could not reach the Vinxa server. Is the API running?",
      );
    } finally {
      setCreating(false);
    }
  };

  return (
    <div className="min-h-screen">
      <AppHeader />

      <main className="mx-auto max-w-5xl px-4 pb-16">
        <div className="pt-10">
          {appConfig.isDemoMode && <ConnectionBanner socketStatus="idle" droppedFrames={0} />}
        </div>

        <section className="pt-6 text-center sm:pt-10">
          <p className="text-sm font-semibold uppercase tracking-[0.2em] text-brand">
            Live AI meeting assistant
          </p>
          <h1 className="mx-auto mt-3 max-w-2xl text-4xl font-bold leading-tight tracking-tight text-slate-900 sm:text-5xl dark:text-white">
            Open a tab. Start talking.
          </h1>
          <p className="mx-auto mt-4 max-w-xl text-lg leading-relaxed text-slate-600 dark:text-slate-400">
            Vinxa records from your microphone or a shared meeting tab, streams
            live transcription, and produces shareable notes the moment the call
            ends. No install.
          </p>
        </section>

        <section
          aria-label="Start a new meeting"
          className="mx-auto mt-8 max-w-2xl rounded-3xl border border-slate-200 bg-white p-6 shadow-card sm:p-8 dark:border-slate-700 dark:bg-slate-900"
        >
          <h2 className="text-lg font-semibold text-slate-900 dark:text-white">
            New meeting
          </h2>

          <label htmlFor="meeting-title" className="mt-5 block text-sm font-medium text-slate-700 dark:text-slate-300">
            Meeting title
          </label>
          <input
            id="meeting-title"
            type="text"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="e.g. Launch pricing review"
            maxLength={200}
            className="mt-1.5 w-full rounded-xl border border-slate-300 bg-white px-4 py-3 text-[15px] text-slate-900 placeholder:text-slate-400 focus:border-brand focus:outline-none focus:ring-2 focus:ring-brand/30 dark:border-slate-600 dark:bg-slate-800 dark:text-white"
          />

          <div className="mt-5">
            <SourcePicker
              value={source}
              includeMic={includeMic}
              onChange={setSource}
              onIncludeMicChange={setIncludeMic}
              disabled={creating}
            />
          </div>

          <div className="mt-5 grid gap-4 sm:grid-cols-2">
            <label className="block text-sm font-medium text-slate-700 dark:text-slate-300">
              Spoken language
              <select
                value={prefs.language}
                onChange={(e) => updatePrefs({ language: e.target.value as TranscriptionLanguage })}
                disabled={creating}
                className="mt-1.5 w-full rounded-xl border border-slate-300 bg-white px-3 py-2.5 text-[15px] text-slate-900 focus:border-brand focus:outline-none dark:border-slate-600 dark:bg-slate-800 dark:text-white"
              >
                {LANGUAGE_OPTIONS.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </select>
              <span className="mt-1 block text-xs font-normal text-slate-500 dark:text-slate-400">
                Choose Hinglish when people mix Hindi and English.
              </span>
            </label>
            <label className="block text-sm font-medium text-slate-700 dark:text-slate-300">
              Names &amp; terms <span className="font-normal text-slate-400">(optional)</span>
              <textarea
                value={prefs.vocabulary}
                onChange={(e) => updatePrefs({ vocabulary: e.target.value })}
                disabled={creating}
                rows={2}
                placeholder={"Priya Raman, Supabase, Q3 roadmap"}
                className="mt-1.5 w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-[15px] text-slate-900 placeholder:text-slate-400 focus:border-brand focus:outline-none dark:border-slate-600 dark:bg-slate-800 dark:text-white"
              />
              <span className="mt-1 block text-xs font-normal text-slate-500 dark:text-slate-400">
                People, products and jargon the transcript should spell correctly.
              </span>
            </label>
          </div>

          <button
            type="button"
            onClick={() => setShowAdvanced((v) => !v)}
            className="mt-4 text-xs font-medium text-slate-500 underline decoration-dotted underline-offset-2 hover:text-brand dark:text-slate-400"
          >
            {showAdvanced ? "Hide" : "More"} transcription options
          </button>
          {showAdvanced && (
            <div className="mt-3 space-y-3 rounded-2xl bg-slate-50 p-4 text-sm dark:bg-slate-800/60">
              {sourceMode === "tab+mic" && (
                <label className="block text-slate-700 dark:text-slate-300">
                  Who is on your microphone?{" "}
                  <select
                    value={prefs.localSpeakerMode}
                    onChange={(e) => updatePrefs({ localSpeakerMode: e.target.value as LocalSpeakerMode })}
                    className="ml-1 rounded-md border border-slate-300 bg-white px-2 py-1 dark:border-slate-600 dark:bg-slate-800"
                  >
                    <option value="single">Only me — label it “You”</option>
                    <option value="diarize">Several people (a meeting room)</option>
                  </select>
                </label>
              )}
              {sourceMode !== "tab" && (
                <label className="block text-slate-700 dark:text-slate-300">
                  Microphone processing{" "}
                  <select
                    value={prefs.micProcessing}
                    onChange={(e) => updatePrefs({ micProcessing: e.target.value as MicProcessing })}
                    className="ml-1 rounded-md border border-slate-300 bg-white px-2 py-1 dark:border-slate-600 dark:bg-slate-800"
                  >
                    <option value="voice">Speakers / laptop mic (echo cancellation on)</option>
                    <option value="raw">Headset (no processing — best fidelity)</option>
                  </select>
                </label>
              )}
              <label className="flex items-start gap-2 text-slate-700 dark:text-slate-300">
                <input
                  type="checkbox"
                  checked={prefs.refine}
                  onChange={(e) => updatePrefs({ refine: e.target.checked })}
                  className="mt-1"
                />
                <span>
                  Refine the transcript after the meeting with a higher-accuracy pass. You get notes right away;
                  refined notes replace them a little later. This keeps the meeting audio{" "}
                  <strong>encrypted on the server until refinement finishes</strong> (deleted automatically, at most 24 hours).
                </span>
              </label>
            </div>
          )}

          {error && (
            <p role="alert" className="mt-4 rounded-xl bg-red-50 px-4 py-3 text-sm text-red-700 dark:bg-red-500/10 dark:text-red-300">
              {error}
            </p>
          )}

          <button
            type="button"
            onClick={() => setConsentOpen(true)}
            disabled={creating}
            className="mt-6 w-full rounded-full bg-brand px-6 py-3.5 text-base font-semibold text-white hover:bg-brand-dark disabled:cursor-not-allowed disabled:opacity-50"
          >
            {creating ? "Starting…" : "●  Record"}
          </button>
          <p className="mt-3 text-center text-xs leading-relaxed text-slate-500 dark:text-slate-400">
            Works in desktop Chrome and Edge over HTTPS. You will be asked to
            confirm that everyone in the meeting knows it is being recorded.
          </p>
        </section>

        <section aria-label="How it works" className="mx-auto mt-10 max-w-2xl">
          <h2 className="text-center text-sm font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
            How it works
          </h2>
          <ol className="mt-4 grid gap-3 sm:grid-cols-3">
            {[
              { step: "1", title: "Choose a source", text: "Microphone, or a shared meeting tab — plus your mic, kept separate so your words are labelled “You”." },
              { step: "2", title: "Watch it transcribe", text: "Words appear live, with speaker labels and timestamps on every line." },
              { step: "3", title: "Stop and share", text: "Summary, decisions and action items appear — with a read-only link to send." },
            ].map((item) => (
              <li key={item.step} className="rounded-2xl border border-slate-200 bg-white p-4 shadow-card dark:border-slate-700 dark:bg-slate-900">
                <span className="flex h-7 w-7 items-center justify-center rounded-full bg-brand text-sm font-bold text-white">
                  {item.step}
                </span>
                <p className="mt-3 font-semibold text-slate-900 dark:text-white">{item.title}</p>
                <p className="mt-1 text-sm leading-relaxed text-slate-600 dark:text-slate-400">{item.text}</p>
              </li>
            ))}
          </ol>
        </section>

        <section aria-label="Past meetings" className="mx-auto mt-12 max-w-2xl">
          <h2 className="text-lg font-semibold text-slate-900 dark:text-white">Past meetings</h2>
          {historyLoading ? (
            <p className="mt-3 text-sm text-slate-500 dark:text-slate-400">Loading…</p>
          ) : history.length === 0 ? (
            <p className="mt-3 rounded-2xl border border-dashed border-slate-300 bg-white p-5 text-sm text-slate-500 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-400">
              No meetings yet. Record your first one above — it will show up here.
            </p>
          ) : (
            <ul className="mt-3 divide-y divide-slate-100 overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-card dark:divide-slate-800 dark:border-slate-700 dark:bg-slate-900">
              {history.map((meeting) => (
                <li key={meeting.id}>
                  <button
                    type="button"
                    onClick={() => router.push(`/meeting/${meeting.id}`)}
                    className="flex w-full items-center gap-3 px-5 py-4 text-left hover:bg-slate-50 dark:hover:bg-slate-800/60"
                  >
                    <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-brand-light text-brand dark:bg-brand/20 dark:text-emerald-300" aria-hidden="true">
                      ♪
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-medium text-slate-900 dark:text-white">
                        {meeting.title}
                      </span>
                      <span className="mt-0.5 block text-xs text-slate-500 dark:text-slate-400">
                        {formatDate(meeting.startedAt)} · {formatDuration(meeting.durationMs)} ·{" "}
                        {meeting.sourceMode === "mic"
                          ? "Microphone"
                          : meeting.sourceMode === "tab"
                            ? "Meeting tab"
                            : "Tab + microphone"}
                      </span>
                    </span>
                    <StatusBadge status={meeting.status} />
                  </button>
                </li>
              ))}
            </ul>
          )}
          {appConfig.isDemoMode && (
            <p className="mt-3 text-xs text-slate-400 dark:text-slate-500">
              Demo data — past meetings above are samples. Connect the backend to see real meetings.
            </p>
          )}
        </section>
      </main>

      <ConsentDialog
        open={consentOpen}
        sourceLabel={sourceLabel}
        onCancel={() => setConsentOpen(false)}
        onConfirm={() => void startRecording()}
      />
    </div>
  );
}

function StatusBadge({ status }: { status: Meeting["status"] }) {
  const map: Record<string, [string, string]> = {
    ready: ["Notes ready", "bg-emerald-100 text-emerald-800 dark:bg-emerald-500/15 dark:text-emerald-300"],
    processing: ["Generating notes", "bg-sky-100 text-sky-800 dark:bg-sky-500/15 dark:text-sky-300"],
    stopping: ["Finalizing", "bg-sky-100 text-sky-800 dark:bg-sky-500/15 dark:text-sky-300"],
    recording: ["Recording", "bg-red-100 text-red-700 dark:bg-red-500/15 dark:text-red-300"],
    notes_failed: ["Notes failed", "bg-red-100 text-red-700 dark:bg-red-500/15 dark:text-red-300"],
  };
  const [label, cls] = map[status] ?? ["Not recorded", "bg-slate-100 text-slate-600 dark:bg-slate-700 dark:text-slate-300"];
  return <span className={`shrink-0 rounded-full px-2.5 py-1 text-[11px] font-semibold ${cls}`}>{label}</span>;
}
