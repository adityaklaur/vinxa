import { useState } from "react";

/**
 * ConsentDialog — the recording consent gate (blueprint sections 04, 08).
 * Recording cannot start until the owner confirms every participant was
 * informed. This is a product rule, not a suggestion: no capture begins
 * without explicit action and participant consent.
 */

export interface ConsentDialogProps {
  open: boolean;
  sourceLabel: string;
  onCancel: () => void;
  onConfirm: () => void;
}

export function ConsentDialog({ open, sourceLabel, onCancel, onConfirm }: ConsentDialogProps) {
  const [confirmed, setConfirmed] = useState(false);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/50 p-4 sm:items-center"
      role="dialog"
      aria-modal="true"
      aria-labelledby="consent-title"
    >
      <div className="w-full max-w-md rounded-3xl bg-white p-6 shadow-xl dark:bg-slate-900">
        <h2 id="consent-title" className="text-lg font-semibold text-slate-900 dark:text-white">
          Before you record
        </h2>
        <p className="mt-2 text-sm leading-relaxed text-slate-600 dark:text-slate-400">
          Vinxa will record audio from <strong>{sourceLabel}</strong> and send it to
          speech-to-text and note-generation services. Only record meetings where
          every participant knows they are being recorded.
        </p>
        <label className="mt-4 flex cursor-pointer items-start gap-3 rounded-xl bg-slate-50 px-4 py-3 dark:bg-slate-800/70">
          <input
            type="checkbox"
            checked={confirmed}
            onChange={(e) => setConfirmed(e.target.checked)}
            className="mt-0.5 h-5 w-5 shrink-0 accent-[#1d7347]"
          />
          <span className="text-sm text-slate-700 dark:text-slate-300">
            I confirm all participants have been informed that this meeting is
            being recorded.
          </span>
        </label>
        <div className="mt-5 flex gap-3">
          <button
            type="button"
            onClick={onCancel}
            className="flex-1 rounded-full border border-slate-300 px-4 py-2.5 text-sm font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-600 dark:text-slate-200 dark:hover:bg-slate-800"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={!confirmed}
            className="flex-1 rounded-full bg-brand px-4 py-2.5 text-sm font-semibold text-white hover:bg-brand-dark disabled:cursor-not-allowed disabled:opacity-40"
          >
            Start recording
          </button>
        </div>
      </div>
    </div>
  );
}
