/**
 * AudioMeter — live input level (0–1) from the worklet or the demo session.
 * A segmented bar: it reads at a glance and never pretends to be a
 * measured latency or volume number.
 */

export interface AudioMeterProps {
  level: number;
  label?: string;
}

const SEGMENTS = 24;

export function AudioMeter({ level, label = "Audio level" }: AudioMeterProps) {
  const filled = Math.round(Math.max(0, Math.min(1, level)) * SEGMENTS);
  return (
    <div className="flex items-center gap-2">
      <span className="whitespace-nowrap text-xs font-medium text-slate-500 dark:text-slate-400">
        {label}
      </span>
      <div
        className="flex h-3 flex-1 items-center gap-[2px]"
        role="meter"
        aria-label={label}
        aria-valuenow={Math.round(level * 100)}
        aria-valuemin={0}
        aria-valuemax={100}
      >
        {Array.from({ length: SEGMENTS }, (_, i) => (
          <span
            key={i}
            className={`h-full flex-1 rounded-sm ${
              i < filled
                ? i < SEGMENTS * 0.7
                  ? "bg-brand"
                  : "bg-amber-500"
                : "bg-slate-200 dark:bg-slate-700"
            }`}
          />
        ))}
      </div>
    </div>
  );
}
