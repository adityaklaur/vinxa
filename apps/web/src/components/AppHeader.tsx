import Link from "next/link";
import { ThemeToggle } from "./ThemeToggle";
import { appConfig } from "@/lib/api";

/**
 * AppHeader — product wordmark, mode badge, theme toggle.
 * The badge always says which world the app is in: demo (simulated data)
 * or live (connected backend). Nothing here pretends to be live when it
 * is not.
 */

export function AppHeader() {
  return (
    <header className="sticky top-0 z-40 border-b border-slate-200/70 bg-canvas/90 backdrop-blur dark:border-slate-800 dark:bg-[#101613]/90">
      <div className="mx-auto flex max-w-5xl items-center gap-3 px-4 py-3">
        <Link href="/" className="flex items-center gap-2">
          <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-brand text-lg font-bold text-white" aria-hidden="true">
            V
          </span>
          <span className="text-lg font-bold tracking-tight text-slate-900 dark:text-white">
            Vinxa <span className="font-medium text-slate-500 dark:text-slate-400">Web</span>
          </span>
        </Link>
        <span
          className={`ml-1 rounded-full px-2.5 py-1 text-[11px] font-semibold ${
            appConfig.isDemoMode
              ? "bg-amber-100 text-amber-800 dark:bg-amber-500/15 dark:text-amber-300"
              : "bg-emerald-100 text-emerald-800 dark:bg-emerald-500/15 dark:text-emerald-300"
          }`}
        >
          {appConfig.isDemoMode ? "Demo mode" : "Live"}
        </span>
        <div className="ml-auto flex items-center gap-2">
          <Link
            href="/"
            className="hidden rounded-full bg-brand px-4 py-2 text-sm font-semibold text-white hover:bg-brand-dark sm:block"
          >
            + New meeting
          </Link>
          <ThemeToggle />
        </div>
      </div>
    </header>
  );
}
