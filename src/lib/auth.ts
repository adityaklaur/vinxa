/**
 * Owner access-token handling.
 *
 * The backend issues the token via Supabase Auth. The frontend only stores
 * it in localStorage and sends it as a Bearer token; it never holds any
 * provider key (Deepgram / LLM keys stay server-side, blueprint section 03).
 *
 * Sign-in itself is a backend-integration step: when the backend is ready,
 * add a Supabase Auth sign-in page that calls `setAccessToken` with the
 * session token. Until then the app runs in demo mode and this is unused.
 */

const TOKEN_KEY = "vinxa_access_token";

export function getAccessToken(): string | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

export function setAccessToken(token: string): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(TOKEN_KEY, token);
  } catch {
    // Storage unavailable (private mode, etc.) — requests go out unauthenticated.
  }
}

export function clearAccessToken(): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(TOKEN_KEY);
  } catch {
    // Ignore.
  }
}
