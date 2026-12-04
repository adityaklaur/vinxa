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
  /** Language when a client does not send one (old clients never did). en | en-IN | hi | hinglish */
  defaultLanguage: env.DEFAULT_LANGUAGE ?? "en",
  /** Organisation-wide vocabulary (comma-separated) merged into every meeting's keyterms. Empty by default. */
  defaultKeyterms: list(env.DEEPGRAM_DEFAULT_KEYTERMS, []),
  /** Streaming endpointing (ms) for monolingual modes. Code-switching (hinglish) uses 100 ms per Deepgram docs. */
  endpointingMs: Number(env.DEEPGRAM_ENDPOINTING_MS ?? 300),
  /** Deepgram diarizer: "latest" (streaming → v1, batch → v2), or pin "v1"/"v2" (v2 is batch-only). */
  diarizeModel: env.DEEPGRAM_DIARIZE_MODEL ?? "latest",

  /** How long a recording waits for a dropped client to reconnect before it is finalized (seconds). */
  resumeGraceMs: Number(env.WS_RESUME_GRACE_SEC ?? 45) * 1000,
  /** Largest gap (frames that never arrived) filled with silence to keep the meeting clock; beyond it the STT
   *  stream restarts in a new epoch with a time offset instead of sending minutes of silence. */
  maxGapFillMs: Number(env.MAX_GAP_FILL_SEC ?? 30) * 1000,
  /** tab+mic: drop mic words that are the meeting tab's audio leaking from the speakers into the microphone. */
  echoGuard: (env.ECHO_GUARD ?? "true") !== "false",

  /** Post-meeting batch refinement is allowed on this server (each meeting must still opt in with consent). */
  refinementEnabled: (env.REFINEMENT_ENABLED ?? "true") !== "false",
  /** Retained audio is deleted when refinement finishes, or after this many hours at the latest. */
  audioRetentionHours: Number(env.AUDIO_RETENTION_HOURS ?? 24),
  /** Words below this recognition confidence are marked "(?)" in the transcript given to the notes LLM. */
  lowConfidence: Number(env.LOW_CONFIDENCE_THRESHOLD ?? 0.6),
  /** Refined (batch) segments below this mean diarization confidence are flagged speakerUncertain. */
  lowSpeakerConfidence: Number(env.LOW_SPEAKER_CONFIDENCE_THRESHOLD ?? 0.6),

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
