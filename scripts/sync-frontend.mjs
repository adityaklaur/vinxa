#!/usr/bin/env node
/**
 * Copies the shared capture code into the Next.js frontend (a separate repo without workspace links):
 *   packages/audio-kit/public/pcm-worklet.js  → <web>/public/worklets/pcm-worklet.js
 *   packages/audio-kit/src/recorder.ts        → <web>/src/lib/audio/recorder.ts   (import paths adapted)
 *   packages/contracts/src/frame.ts           → <web>/src/lib/audio/frame.ts
 * Usage: node scripts/sync-frontend.mjs [path/to/vinxa-web]   (default: ../vinxa-web frontend)
 *        --check   exit 1 if the frontend copies are out of date (CI)
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const check = argv.includes("--check");
const web = path.resolve(argv.find((a) => !a.startsWith("--")) ?? path.join(root, "../vinxa-web frontend"));

const files = [
  { from: "packages/audio-kit/public/pcm-worklet.js", to: "public/worklets/pcm-worklet.js", map: (s) => s },
  {
    from: "packages/audio-kit/src/recorder.ts",
    to: "src/lib/audio/recorder.ts",
    map: (s) =>
      "// Synced from vinxa/packages/audio-kit/src/recorder.ts — keep the two in step (scripts/sync-frontend.mjs).\n" +
      s
        .replace('import type { AudioSource } from "@vinxa/contracts";', 'import type { AudioSource, SourceMode } from "@/lib/types";')
        .replace('export type CaptureSource = "mic" | "tab" | "tab+mic";', "export type CaptureSource = SourceMode;"),
  },
  {
    from: "packages/contracts/src/frame.ts",
    to: "src/lib/audio/frame.ts",
    map: (s) => "// Synced from vinxa/packages/contracts/src/frame.ts — keep the two in step (scripts/sync-frontend.mjs).\n" + s,
  },
];

let stale = 0;
for (const f of files) {
  const want = f.map(fs.readFileSync(path.join(root, f.from), "utf8"));
  const dest = path.join(web, f.to);
  const have = fs.existsSync(dest) ? fs.readFileSync(dest, "utf8") : null;
  if (have === want) continue;
  stale++;
  if (check) console.error(`out of date: ${f.to}`);
  else {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, want);
    console.log(`synced ${f.from} → ${f.to}`);
  }
}
if (check && stale) process.exit(1);
if (!stale) console.log("frontend copies are up to date");
