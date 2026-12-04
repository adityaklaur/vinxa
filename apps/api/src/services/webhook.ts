/**
 * Stretch: send approved action items to ONE server-configured webhook (Jira Automation incoming webhook,
 * Azure DevOps service hook / Logic App, Zapier, n8n…). No user-supplied URLs → no SSRF.
 * Body is signed with HMAC-SHA256 in X-Vinxa-Signature when ACTION_WEBHOOK_SECRET is set.
 */
import crypto from "node:crypto";
import type { ActionItem, Meeting } from "@vinxa/contracts";
import { config } from "../config.ts";

export async function exportActions(m: Meeting, items: ActionItem[], names: Record<string, string>) {
  const payload = {
    source: "vinxa",
    idempotencyKey: `${m.id}:v${m.transcriptVersion}`,
    meeting: { title: m.title, startedAt: m.startedAt },
    actionItems: items.map((a) => ({
      title: a.task,
      assignee: a.owner ? (names[a.owner] ?? a.owner) : null,
      dueDate: a.dueDate,
    })),
  };
  const body = JSON.stringify(payload);
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (config.actionWebhookSecret)
    headers["x-vinxa-signature"] = crypto.createHmac("sha256", config.actionWebhookSecret).update(body).digest("hex");

  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const r = await fetch(config.actionWebhookUrl, { method: "POST", headers, body, signal: AbortSignal.timeout(8000) });
      if (r.ok) return { ok: true, sent: items.length, status: r.status };
      if (r.status < 500) return { ok: false, sent: 0, status: r.status };
    } catch {
      /* retry once */
    }
  }
  return { ok: false, sent: 0, status: 0 };
}
