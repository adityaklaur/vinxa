"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { AppHeader } from "@/components/AppHeader";
import { NotesPanel } from "@/components/NotesPanel";
import { api, appConfig } from "@/lib/api";
import { formatDateTime, formatDuration, formatMs } from "@/lib/format";
import { speakerLabel } from "@/lib/types";
import type { PublicNotes } from "@/lib/types";

/**
 * Read-only share page (blueprint section 10, screen 4).
 *
 * A clean standalone page: title, time, notes sections and evidence links.
 * No recording button, no editor, no transcript audio. An invalid or
 * expired link gets its own page — never a partial view of someone else's
 * meeting. In demo mode the page shows clearly labeled demo notes.
 */

type LoadState =
  | { kind: "loading" }
  | { kind: "ready"; data: PublicNotes }
  | { kind: "invalid" };

export default function SharePage() {
  const params = useParams();
  const token = String(params.token);
  const [state, setState] = useState<LoadState>({ kind: "loading" });
  const [evidenceTargetId, setEvidenceTargetId] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    api
      .getPublicNotes(token)
      .then((data) => {
        if (!cancelled) setState({ kind: "ready", data });
      })
      .catch(() => {
        if (!cancelled) setState({ kind: "invalid" });
      });
    return () => {
      cancelled = true;
    };
  }, [token]);

  if (state.kind === "loading") {
    return (
      <div className="min-h-screen">
        <AppHeader />
        <main className="mx-auto max-w-3xl px-4 py-16 text-center">
          <div className="mx-auto h-8 w-8 animate-spin rounded-full border-2 border-brand border-t-transparent" aria-hidden="true" />
          <p className="mt-4 text-slate-600 dark:text-slate-400">Loading shared notes…</p>
        </main>
      </div>
    );
  }

  if (state.kind === "invalid") {
    return (
      <div className="min-h-screen">
        <AppHeader />
        <main className="mx-auto max-w-xl px-4 py-16">
          <div className="rounded-3xl border border-slate-200 bg-white p-8 text-center shadow-card dark:border-slate-700 dark:bg-slate-900">
            <h1 className="text-lg font-semibold text-slate-900 dark:text-white">
              This link is invalid or has expired
            </h1>
            <p className="mt-2 text-sm text-slate-600 dark:text-slate-400">
              The meeting owner may have revoked this link, or it may have
              expired. Ask them for a fresh link.
            </p>
            <Link
              href="/"
              className="mt-6 inline-block rounded-full bg-brand px-5 py-2.5 text-sm font-semibold text-white hover:bg-brand-dark"
            >
              Start a new meeting
            </Link>
          </div>
        </main>
      </div>
    );
  }

  const { data } = state;

  return (
    <div className="min-h-screen">
      <AppHeader />
      <main className="mx-auto max-w-3xl px-4 pb-16 pt-8">
        {appConfig.isDemoMode && (
          <p className="mb-4 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-300">
            <strong>Demo link</strong> — these are sample notes. Real share links open the
            meeting’s actual notes.
          </p>
        )}

        <p className="text-sm font-semibold uppercase tracking-[0.2em] text-brand">
          Shared meeting notes
        </p>
        <h1 className="mt-2 text-3xl font-bold tracking-tight text-slate-900 dark:text-white">
          {data.title}
        </h1>
        <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">
          {data.meetingDate ? `${formatDateTime(data.meetingDate)} · ` : ""}
          {data.durationMs ? `${formatDuration(data.durationMs)} · ` : ""}Read-only
        </p>

        <div className="mt-6">
          <NotesPanel
            status="ready"
            notes={data.notes}
            segments={data.evidence ?? []}
            onEvidenceClick={(segmentId) => {
              setEvidenceTargetId(segmentId);
              setTimeout(() => setEvidenceTargetId(null), 3000);
            }}
            readOnly
          />
          {evidenceTargetId && (() => {
            const ev = data.evidence?.find((e) => e.id === evidenceTargetId);
            return (
              <p role="status" className="mt-3 rounded-xl border border-slate-200 bg-white px-4 py-3 text-sm text-slate-700 shadow-card dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200">
                {ev ? (
                  <>
                    <span className="font-mono text-xs text-slate-500">{formatMs(ev.startMs)}</span>{" "}
                    <strong>{speakerLabel(ev.speaker)}:</strong> “{ev.text}”
                  </>
                ) : (
                  <>Evidence {evidenceTargetId} is in the transcript the owner holds.</>
                )}
              </p>
            );
          })()}
        </div>

        <footer className="mt-10 border-t border-slate-200 pt-5 text-center text-sm text-slate-500 dark:border-slate-800 dark:text-slate-400">
          Made with <strong className="text-slate-700 dark:text-slate-200">Vinxa Web</strong> — open a
          tab, start talking.
        </footer>
      </main>
    </div>
  );
}
