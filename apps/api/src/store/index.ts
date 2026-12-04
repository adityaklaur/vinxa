import { config } from "../config.ts";
import { FileRepo } from "./fileRepo.ts";
import { SupabaseRepo } from "./supabaseRepo.ts";
import type { Repo } from "./types.ts";

export const repo: Repo =
  config.supabaseUrl && config.supabaseSecretKey
    ? new SupabaseRepo(config.supabaseUrl, config.supabaseSecretKey)
    : new FileRepo(config.dataDir);

export const repoKind = config.supabaseUrl && config.supabaseSecretKey ? "supabase" : "file";
export type { Repo, ShareLink } from "./types.ts";
