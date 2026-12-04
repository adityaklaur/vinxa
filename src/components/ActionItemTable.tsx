import { useState } from "react";
import { formatMs } from "@/lib/format";
import type { MeetingNotes, TranscriptSegment } from "@/lib/types";

/**
 * ActionItemTable — action items with owner, due date and evidence.
 * Owners and due dates show "Unassigned" / "—" when absent — the notes
 * service never invents them (blueprint section 07). Checking an item
 * off is local to this view.
 */

export interface ActionItemTableProps {
  items: MeetingNotes["actionItems"];
  segments: TranscriptSegment[];
  onEvidenceClick: (segmentId: string) => void;
}

export function ActionItemTable({ items, segments, onEvidenceClick }: ActionItemTableProps) {
  const [done, setDone] = useState<Set<number>>(new Set());

  if (items.length === 0) {
    return <p className="text-sm text-slate-500 dark:text-slate-400">None recorded.</p>;
  }

  const toggle = (index: number) => {
    setDone((prev) => {
      const next = new Set(prev);
      if (next.has(index)) next.delete(index);
      else next.add(index);
      return next;
    });
  };

  return (
    <ul className="divide-y divide-slate-100 dark:divide-slate-800">
      {items.map((item, index) => {
        const isDone = done.has(index);
        return (
          <li key={`${item.task}-${index}`} className="flex items-start gap-3 py-3">
            <input
              type="checkbox"
              checked={isDone}
              onChange={() => toggle(index)}
              aria-label={`Mark "${item.task}" as done`}
              className="mt-0.5 h-5 w-5 shrink-0 accent-[#1d7347]"
            />
            <div className="min-w-0 flex-1">
              <p className={`text-[15px] ${isDone ? "text-slate-400 line-through dark:text-slate-500" : "text-slate-800 dark:text-slate-100"}`}>
                {item.task}
              </p>
              <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                Owner: {item.owner ?? "Unassigned"}
                {" · "}Due: {item.dueDate ?? "—"}
              </p>
              <EvidenceChips evidence={item.evidence} segments={segments} onEvidenceClick={onEvidenceClick} />
            </div>
          </li>
        );
      })}
    </ul>
  );
}

export function EvidenceChips({
  evidence,
  segments,
  onEvidenceClick,
}: {
  evidence: string[];
  segments: TranscriptSegment[];
  onEvidenceClick: (segmentId: string) => void;
}) {
  if (evidence.length === 0) return null;
  return (
    <div className="mt-1.5 flex flex-wrap gap-1.5">
      {evidence.map((id) => {
        const segment = segments.find((s) => s.id === id);
        return (
          <button
            key={id}
            type="button"
            onClick={() => onEvidenceClick(id)}
            title={segment ? `“${segment.text}”` : id}
            className="rounded-full bg-brand-light px-2 py-0.5 text-[11px] font-medium text-brand-dark hover:bg-emerald-200 dark:bg-brand/20 dark:text-emerald-300 dark:hover:bg-brand/30"
          >
            {segment ? `${id} · ${formatMs(segment.startMs)}` : id} ↗
          </button>
        );
      })}
    </div>
  );
}
