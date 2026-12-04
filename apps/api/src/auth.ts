import crypto from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import { createClient } from "@supabase/supabase-js";
import { config, DEV_OWNER_ID } from "./config.ts";
import { repo } from "./store/index.ts";
import type { Meeting } from "@vinxa/contracts";

declare global {
  namespace Express {
    interface Request {
      ownerId?: string;
    }
  }
}

const sb =
  config.authMode === "supabase" && config.supabaseUrl
    ? createClient(config.supabaseUrl, config.supabaseSecretKey, { auth: { persistSession: false } })
    : null;

/** Owner auth. dev mode: everyone is the demo user. supabase mode: `Authorization: Bearer <access_token>`. */
export async function requireOwner(req: Request, res: Response, next: NextFunction) {
  if (config.authMode === "dev") {
    req.ownerId = DEV_OWNER_ID;
    return next();
  }
  const token = req.headers.authorization?.replace(/^Bearer\s+/i, "");
  if (!token || !sb) return res.status(401).json({ error: "unauthorized" });
  const { data, error } = await sb.auth.getUser(token);
  if (error || !data.user) return res.status(401).json({ error: "unauthorized" });
  req.ownerId = data.user.id;
  next();
}

/** Loads a meeting and verifies ownership. 404 (not 403) so IDs of other owners are not confirmed. */
export async function ownedMeeting(req: Request, res: Response): Promise<Meeting | null> {
  const m = await repo.getMeeting(String(req.params.id));
  if (!m || m.ownerId !== req.ownerId) {
    res.status(404).json({ error: "not_found" });
    return null;
  }
  return m;
}

// ───────── Single-use, 60 s WebSocket tickets ─────────

interface Ticket {
  meetingId: string;
  ownerId: string;
  exp: number;
}
const tickets = new Map<string, Ticket>();

export function issueTicket(meetingId: string, ownerId: string) {
  const t = crypto.randomBytes(24).toString("base64url");
  tickets.set(t, { meetingId, ownerId, exp: Date.now() + 60_000 });
  return t;
}

export function redeemTicket(t: string | null): Ticket | null {
  if (!t) return null;
  const v = tickets.get(t);
  tickets.delete(t);
  if (!v || v.exp < Date.now()) return null;
  return v;
}

setInterval(() => {
  const now = Date.now();
  for (const [k, v] of tickets) if (v.exp < now) tickets.delete(k);
}, 30_000).unref();
