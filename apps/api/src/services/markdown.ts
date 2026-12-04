import type { Meeting, Notes } from "@vinxa/contracts";
import { fmt } from "./notes.ts";

export function notesToMarkdown(m: Meeting, n: Notes, names: Record<string, string>): string {
  const who = (s: string | null) => (s ? (names[s] ?? s) : "Unassigned");
  const ref = (ids: string[]) =>
    ids.length ? ` _(${ids.map((id) => (n.evidenceIndex[id] ? fmt(n.evidenceIndex[id].startMs) : id)).join(", ")})_` : "";
  const out = [`# ${m.title}`, `_${m.startedAt ? new Date(m.startedAt).toLocaleString() : ""}_`, ""];
  out.push("## Summary", ...(n.summary.length ? n.summary.map((i) => `- ${i.text}`) : ["- No speech detected."]), "");
  out.push("## Decisions", ...(n.decisions.length ? n.decisions.map((i) => `- ${i.text}${ref(i.evidence)}`) : ["- None recorded."]), "");
  out.push(
    "## Action items",
    ...(n.actionItems.length
      ? n.actionItems.map((a) => `- [ ] ${a.task} — **${who(a.owner)}**${a.dueDate ? `, due ${a.dueDate}` : ""}${ref(a.evidence)}`)
      : ["- None recorded."]),
    "",
  );
  if (n.openQuestions.length) out.push("## Open questions", ...n.openQuestions.map((i) => `- ${i.text}${ref(i.evidence)}`), "");
  return out.join("\n");
}
