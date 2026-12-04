function list(v: string | undefined, fallback: string[]): string[] {
  return v ? v.split(",").map((s) => s.trim()).filter(Boolean) : fallback;
}

const env = process.env;

export const config = {
  port: Number(env.PORT ?? 8080),
  /** Origins allowed for REST CORS and the WebSocket upgrade. */
  webOrigins: list(env.WEB_ORIGIN, ["http://localhost:3000", "http://localhost:8080"]),
  /** Base URL of the web app, used to build absolute share links. */
  publicWebUrl: (env.PUBLIC_WEB_URL ?? "http://localhost:3000").replace(/\/$/, ""),
  /** Public URL clients use to open the WebSocket (wss:// in production). */
  publicWsUrl: env.PUBLIC_WS_URL ?? `ws://localhost:${env.PORT ?? 8080}/ws`,

  deepgramKey: env.DEEPGRAM_API_KEY ?? "",
  deepgramModel: env.DEEPGRAM_MODEL ?? "nova-3",

  llmProvider: (env.LLM_PROVIDER ??
    (env.ANTHROPIC_API_KEY ? "anthropic" : env.GEMINI_API_KEY ? "gemini" : env.OPENAI_API_KEY ? "openai" : "none")) as
    | "anthropic"
    | "gemini"
    | "openai"
    | "none",
  geminiKey: env.GEMINI_API_KEY ?? "",
  llmModel: env.LLM_MODEL ?? "",

  supabaseUrl: env.SUPABASE_URL ?? "",
  supabaseSecretKey: env.SUPABASE_SECRET_KEY ?? "",

  /** dev = no login, every request is the demo user. supabase = Bearer JWT required. */
  authMode: (env.AUTH_MODE ?? (env.SUPABASE_URL ? "supabase" : "dev")) as "dev" | "supabase",

  /** Optional stretch: action items are POSTed here (Jira/Azure DevOps automation, Zapier, etc.). */
  actionWebhookUrl: env.ACTION_WEBHOOK_URL ?? "",
  actionWebhookSecret: env.ACTION_WEBHOOK_SECRET ?? "",

  maxRecordingMs: Number(env.MAX_RECORDING_MIN ?? 90) * 60_000,
  dataDir: env.DATA_DIR ?? "./data",
};

export const DEV_OWNER_ID = "00000000-0000-0000-0000-000000000001";
