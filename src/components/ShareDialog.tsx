import { useState } from "react";

/**
 * ShareDialog — create and manage the read-only share link (blueprint 08).
 * The link is a bearer secret: anyone holding it can read the notes until
 * it expires or is revoked. The raw token is never logged.
 */

export interface ShareDialogProps {
  open: boolean;
  shareUrl: string | null;
  creating: boolean;
  onClose: () => void;
  onRevoke?: () => void;
}

export function ShareDialog({ open, shareUrl, creating, onClose, onRevoke }: ShareDialogProps) {
  const [copied, setCopied] = useState(false);

  if (!open) return null;

  const copyLink = async () => {
    if (!shareUrl) return;
    try {
      await navigator.clipboard.writeText(shareUrl);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard unavailable — the link text is selectable.
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/50 p-4 sm:items-center"
      role="dialog"
      aria-modal="true"
      aria-labelledby="share-title"
    >
      <div className="w-full max-w-md rounded-3xl bg-white p-6 shadow-xl dark:bg-slate-900">
        <h2 id="share-title" className="text-lg font-semibold text-slate-900 dark:text-white">
          Share these notes
        </h2>
        <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
          Anyone with this link can read the notes. They cannot edit anything.
          Revoke the link any time to cut off access.
        </p>

        {creating || !shareUrl ? (
          <p className="mt-5 text-center text-sm text-slate-500 dark:text-slate-400">
            Creating your link…
          </p>
        ) : (
          <>
            <div className="mt-4 flex items-center gap-2 rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 dark:border-slate-700 dark:bg-slate-800">
              <span className="min-w-0 flex-1 truncate text-sm text-slate-700 dark:text-slate-200">
                {shareUrl}
              </span>
              <button
                type="button"
                onClick={copyLink}
                className="shrink-0 rounded-full bg-brand px-3 py-1.5 text-xs font-semibold text-white hover:bg-brand-dark"
              >
                {copied ? "Copied ✓" : "Copy link"}
              </button>
            </div>
            {onRevoke && (
              <button
                type="button"
                onClick={onRevoke}
                className="mt-3 text-sm font-medium text-red-600 hover:underline dark:text-red-400"
              >
                Revoke this link
              </button>
            )}
          </>
        )}

        <button
          type="button"
          onClick={onClose}
          className="mt-5 w-full rounded-full border border-slate-300 px-4 py-2.5 text-sm font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-600 dark:text-slate-200 dark:hover:bg-slate-800"
        >
          Done
        </button>
      </div>
    </div>
  );
}
