import { useState } from "react";
import { ActionItemTable, EvidenceChips } from "./ActionItemTable";
import type { MeetingNotes, TranscriptSegment } from "@/lib/types";

/**
 * NotesPanel — the structured notes generated on stop (blueprint 07, 10).
 *
 * States: processing ("Finalizing transcript…" then "Generating notes…"),
 * failed (transcript kept, Retry offered), ready (Summary, Decisions,
 * Action items, Open questions, every item citing its evidence segments).
 * Only finalized transcript segments feed notes; empty results render as
 * "None recorded." instead of invented content.
 */

export type NotesStatus = "processing" | "ready" | "failed";

export interface NotesPanelProps {
  status: NotesStatus;
  processingLabel?: string;
  notes: MeetingNotes | null;
  segments: TranscriptSegment[];
  onEvidenceClick: (segmentId: string) => void;
  onRetry?: () => void;
  onShare?: () => void;
  readOnly?: boolean;
}

function notesToMarkdown(notes: MeetingNotes): string {
  const lines: string[] = ["# Meeting notes", ""];
  lines.push("## Summary");
  for (const item of notes.summary) lines.push(`- ${item.text}`);
  lines.push("", "## Decisions");
  for (const item of notes.decisions) lines.push(`- ${item.text}`);
  lines.push("", "## Action items");
  for (const item of notes.actionItems) {
    lines.push(`- [ ] ${item.task} — ${item.owner ?? "Unassigned"}${item.dueDate ? `, due ${item.dueDate}` : ""}`);
  }
  lines.push("", "## Open questions");
  for (const q of notes.openQuestions) lines.push(`- ${q}`);
  return lines.join("\n");
}

export function NotesPanel({
  status,
  processingLabel = "Generating notes…",
  notes,
  segments,
  onEvidenceClick,
  onRetry,
  onShare,
  readOnly = false,
}: NotesPanelProps) {
  const [copied, setCopied] = useState(false);

  if (status === "processing") {
    return (
      <div className="rounded-2xl border border-slate-200 bg-white p-8 text-center shadow-card dark:border-slate-700 dark:bg-slate-900">
        <div className="mx-auto h-8 w-8 animate-spin rounded-full border-2 border-brand border-t-transparent" aria-hidden="true" />
        <p className="mt-4 font-medium text-slate-800 dark:text-slate-100">{processingLabel}</p>
        <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">
          This usually takes a few seconds for a short meeting.
        </p>
      </div>
    );
  }

  if (status === "failed" || !notes) {
    return (
      <div className="rounded-2xl border border-red-200 bg-red-50 p-6 dark:border-red-500/30 dark:bg-red-500/10">
        <h3 className="font-semibold text-red-800 dark:text-red-300">Notes could not be generated</h3>
        <p className="mt-1 text-sm text-red-700 dark:text-red-200">
          Your transcript is safe. You can try generating the notes again.
        </p>
        {!readOnly && onRetry && (
          <button
            type="button"
            onClick={onRetry}
            className="mt-4 rounded-full bg-red-600 px-4 py-2 text-sm font-semibold text-white hover:bg-red-700"
          >
            Retry notes
          </button>
        )}
      </div>
    );
  }

  const copyNotes = async () => {
    try {
      await navigator.clipboard.writeText(notesToMarkdown(notes));
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard unavailable — the user can still select the text.
    }
  };

  return (
    <div className="rounded-2xl border border-slate-200 bg-white shadow-card dark:border-slate-700 dark:bg-slate-900">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 px-5 py-4 dark:border-slate-800">
        <h2 className="text-lg font-semibold text-slate-900 dark:text-white">Meeting notes</h2>
        <div className="flex gap-2">
          <button
            type="button"
            onClick={copyNotes}
            className="rounded-full border border-slate-300 px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-600 dark:text-slate-200 dark:hover:bg-slate-800"
          >
            {copied ? "Copied ✓" : "Copy notes"}
          </button>
          {!readOnly && onShare && (
            <button
              type="button"
              onClick={onShare}
              className="rounded-full bg-brand px-4 py-2 text-sm font-semibold text-white hover:bg-brand-dark"
            >
              Share link
            </button>
          )}
        </div>
      </div>

      <div className="space-y-6 px-5 py-5">
        <section>
          <h3 className="text-sm font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">Summary</h3>
          {notes.summary.length === 0 ? (
            <p className="mt-2 text-sm text-slate-500 dark:text-slate-400">No speech detected.</p>
          ) : (
            <ul className="mt-2 space-y-3">
              {notes.summary.map((item, i) => (
                <li key={i}>
                  <p className="text-[15px] leading-relaxed text-slate-800 dark:text-slate-100">{item.text}</p>
                  <EvidenceChips evidence={item.evidence} segments={segments} onEvidenceClick={onEvidenceClick} />
                </li>
              ))}
            </ul>
          )}
        </section>

        <section>
          <h3 className="text-sm font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">Decisions</h3>
          {notes.decisions.length === 0 ? (
            <p className="mt-2 text-sm text-slate-500 dark:text-slate-400">None recorded.</p>
          ) : (
            <ul className="mt-2 space-y-3">
              {notes.decisions.map((item, i) => (
                <li key={i}>
                  <p className="text-[15px] leading-relaxed text-slate-800 dark:text-slate-100">{item.text}</p>
                  <EvidenceChips evidence={item.evidence} segments={segments} onEvidenceClick={onEvidenceClick} />
                </li>
              ))}
            </ul>
          )}
        </section>

        <section>
          <h3 className="text-sm font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">Action items</h3>
          <div className="mt-2">
            <ActionItemTable items={notes.actionItems} segments={segments} onEvidenceClick={onEvidenceClick} />
          </div>
        </section>

        <section>
          <h3 className="text-sm font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">Open questions</h3>
          {notes.openQuestions.length === 0 ? (
            <p className="mt-2 text-sm text-slate-500 dark:text-slate-400">None recorded.</p>
          ) : (
            <ul className="mt-2 list-disc space-y-1 pl-5">
              {notes.openQuestions.map((q, i) => (
                <li key={i} className="text-[15px] text-slate-800 dark:text-slate-100">{q}</li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </div>
  );
}
