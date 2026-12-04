import { test } from "node:test";
import assert from "node:assert/strict";
import { batchQuery, buildKeyterms, deepgramLanguage, normalizeLanguage, redactQuery, streamingQuery } from "./deepgramConfig.ts";

const base = { model: "nova-3", diarize: true, diarizeModel: "latest", keyterms: [], endpointingMs: 300 };

test("language modes map to Deepgram settings", () => {
  assert.deepEqual(deepgramLanguage("en-IN"), { language: "en-IN", hints: [], codeSwitching: false });
  assert.deepEqual(deepgramLanguage("hi"), { language: "hi", hints: [], codeSwitching: false });
  assert.equal(deepgramLanguage("hinglish").language, "multi");
  assert.equal(deepgramLanguage("multi").language, "multi");
  assert.equal(deepgramLanguage("xx").language, "en");
  assert.equal(normalizeLanguage(undefined, "en-IN"), "en-IN");
  assert.equal(normalizeLanguage("multi", "en"), "hinglish");
  assert.equal(normalizeLanguage("fr", "en"), "en");
});

test("hinglish uses multi + endpointing 100 + language hints; monolingual keeps configured endpointing", () => {
  const h = streamingQuery({ ...base, language: "hinglish" });
  assert.equal(h.get("language"), "multi");
  assert.equal(h.get("endpointing"), "100");
  assert.deepEqual(h.getAll("language_hint"), ["hi", "en"]);
  const e = streamingQuery({ ...base, language: "en-IN" });
  assert.equal(e.get("endpointing"), "300");
  assert.equal(e.getAll("language_hint").length, 0, "language_hint is only valid with multi");
});

test("diarization uses diarize_model, never together with diarize, and never v2 on streaming", () => {
  const q = streamingQuery({ ...base, language: "en" });
  assert.equal(q.get("diarize_model"), "latest");
  assert.equal(q.has("diarize"), false);
  assert.equal(streamingQuery({ ...base, language: "en", diarizeModel: "v2" }).get("diarize_model"), "latest");
  assert.equal(batchQuery({ ...base, language: "en", diarizeModel: "v2" }).get("diarize_model"), "v2");
  assert.equal(streamingQuery({ ...base, language: "en", diarize: false }).has("diarize_model"), false);
});

test("keyterms: repeated params, deduped case-insensitively, invalid separators stripped, token-capped", () => {
  const k = buildKeyterms(["Azure DevOps", "jira", "Bad, term", "x:2"], ["Jira", "Supabase"]);
  assert.deepEqual(k, ["Azure DevOps", "jira", "Bad term", "x", "Supabase"]);
  const q = streamingQuery({ ...base, language: "en", keyterms: k });
  assert.deepEqual(q.getAll("keyterm"), k);
  assert.ok(q.toString().includes("keyterm=Azure+DevOps"));
  const many = buildKeyterms(Array.from({ length: 500 }, (_, i) => `Productname${i}`));
  assert.ok(many.length < 100, "token budget enforced");
  assert.equal(redactQuery(q).includes("Supabase"), false, "logged query hides vocabulary");
});

test("batch query asks for utterances and keeps keyterms", () => {
  const b = batchQuery({ ...base, language: "hi", keyterms: ["Vinxa"] });
  assert.equal(b.get("utterances"), "true");
  assert.equal(b.get("language"), "hi");
  assert.deepEqual(b.getAll("keyterm"), ["Vinxa"]);
  assert.equal(b.has("interim_results"), false);
});
