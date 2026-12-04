"use client";

import { useEffect, useState } from "react";

/**
 * ThemeToggle — light mode by default, dark mode when the user asks for it.
 * The choice is stored in localStorage; a tiny inline script in the root
 * layout applies it before first paint so the page never flashes.
 */

export function ThemeToggle() {
  const [dark, setDark] = useState(false);

  useEffect(() => {
    try {
      setDark(window.localStorage.getItem("vinxa-theme") === "dark");
    } catch {
      // Storage unavailable — stay on the light default.
    }
  }, []);

  const toggle = () => {
    const next = !dark;
    setDark(next);
    document.documentElement.classList.toggle("dark", next);
    try {
      window.localStorage.setItem("vinxa-theme", next ? "dark" : "light");
    } catch {
      // Ignore.
    }
  };

  return (
    <button
      type="button"
      onClick={toggle}
      aria-label={dark ? "Switch to light mode" : "Switch to dark mode"}
      className="flex items-center gap-2 rounded-full border border-slate-300 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-white dark:border-slate-600 dark:text-slate-200 dark:hover:bg-slate-800"
    >
      {dark ? (
        <>
          <span aria-hidden="true">☀️</span> Light mode
        </>
      ) : (
        <>
          <span aria-hidden="true">🌙</span> Dark mode
        </>
      )}
    </button>
  );
}
