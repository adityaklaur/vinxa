import type { SourceMode } from "@/lib/types";

/**
 * SourcePicker — choose where the audio comes from (blueprint section 10).
 * Two clear cards, one choice. When "Shared meeting tab" is selected, an
 * extra toggle adds the microphone as a SEPARATE source (so the local participant
 * is heard too). The toggle is what turns `tab` into `tab+mic`.
 */

export interface SourcePickerProps {
  value: "mic" | "tab";
  includeMic: boolean;
  onChange: (value: "mic" | "tab") => void;
  onIncludeMicChange: (value: boolean) => void;
  disabled?: boolean;
}

function MicIcon() {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="9" y="2" width="6" height="12" rx="3" />
      <path d="M5 10a7 7 0 0 0 14 0" />
      <path d="M12 19v3" />
    </svg>
  );
}

function TabIcon() {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3" y="4" width="18" height="14" rx="2" />
      <path d="M3 9h18" />
      <path d="M10 21h4" />
    </svg>
  );
}

export function SourcePicker({
  value,
  includeMic,
  onChange,
  onIncludeMicChange,
  disabled = false,
}: SourcePickerProps) {
  const options: { id: "mic" | "tab"; title: string; description: string; icon: React.ReactNode }[] = [
    {
      id: "mic",
      title: "Microphone",
      description: "In-room conversations and solo dictation, straight from your mic.",
      icon: <MicIcon />,
    },
    {
      id: "tab",
      title: "Shared meeting tab",
      description: "Capture a Meet, Zoom or Teams tab with its audio — no install, works in Chrome and Edge.",
      icon: <TabIcon />,
    },
  ];

  return (
    <div>
      <div className="mb-2 text-sm font-medium text-slate-700 dark:text-slate-300">
        Audio source
      </div>
      <div className="grid gap-3 sm:grid-cols-2" role="radiogroup" aria-label="Audio source">
        {options.map((option) => {
          const selected = value === option.id;
          return (
            <button
              key={option.id}
              type="button"
              role="radio"
              aria-checked={selected}
              disabled={disabled}
              onClick={() => onChange(option.id)}
              className={`flex items-start gap-3 rounded-2xl border-2 p-4 text-left transition ${
                selected
                  ? "border-brand bg-brand-soft dark:bg-brand/15"
                  : "border-slate-200 bg-white hover:border-slate-300 dark:border-slate-700 dark:bg-slate-900 dark:hover:border-slate-600"
              } ${disabled ? "cursor-not-allowed opacity-60" : ""}`}
            >
              <span
                className={`mt-0.5 flex h-10 w-10 shrink-0 items-center justify-center rounded-xl ${
                  selected
                    ? "bg-brand text-white"
                    : "bg-brand-light text-brand dark:bg-brand/20 dark:text-emerald-300"
                }`}
              >
                {option.icon}
              </span>
              <span>
                <span className="block font-semibold text-slate-900 dark:text-white">
                  {option.title}
                </span>
                <span className="mt-0.5 block text-sm leading-snug text-slate-600 dark:text-slate-400">
                  {option.description}
                </span>
              </span>
            </button>
          );
        })}
      </div>

      {value === "tab" && (
        <label className="mt-3 flex cursor-pointer items-center gap-3 rounded-xl bg-slate-50 px-4 py-3 dark:bg-slate-800/70">
          <input
            type="checkbox"
            checked={includeMic}
            disabled={disabled}
            onChange={(e) => onIncludeMicChange(e.target.checked)}
            className="h-5 w-5 accent-[#1d7347]"
          />
          <span className="text-sm text-slate-700 dark:text-slate-300">
            <span className="font-medium">Also include my microphone</span>
            <span className="block text-slate-500 dark:text-slate-400">
              Hear the local participant alongside the meeting tab audio.
            </span>
          </span>
        </label>
      )}
    </div>
  );
}

export type { SourceMode };
