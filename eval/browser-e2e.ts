/**
 * Browser end-to-end check of the REAL capture path: Chrome's audio stack → AudioWorklet (shipped
 * pcm-worklet.js) → ChannelMerger graph → protocol-2 socket → API → STT → persisted transcript.
 *
 * Chrome plays a WAV file as a fake microphone (--use-file-for-fake-audio-capture), the script drives the
 * Next.js UI (choose language, enter vocabulary, Record → consent → Stop), then scores the saved
 * transcript against the reference with the same metrics as eval/run.ts.
 *
 * Limits: Chrome can fake a MICROPHONE only, not tab capture, so this covers mic-mode scenarios. The fake
 * device bypasses the OS input path, so it does not test real microphones, rooms or echo cancellation.
 *
 * Prereqs (not project dependencies): Google Chrome, and puppeteer-core resolvable via NODE_PATH, e.g.
 *   npm i --prefix /tmp/pp puppeteer-core && NODE_PATH=/tmp/pp/node_modules \
 *   npx tsx eval/browser-e2e.ts --web http://localhost:3000 --api http://localhost:8080 --scenario en-single --language en
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { cer, wer } from "./lib/metrics.ts";

const root = path.dirname(fileURLToPath(import.meta.url));
const args = new Map<string, string>();
process.argv.slice(2).forEach((a, i, all) => a.startsWith("--") && args.set(a.slice(2), all[i + 1]));
const WEB = args.get("web") ?? "http://localhost:3000";
const API = args.get("api") ?? "http://localhost:8080";
const SCENARIO = args.get("scenario") ?? "en-single";
const LANGUAGE = args.get("language");
const CHROME = args.get("chrome") ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const dir = path.join(root, "data/synthetic", SCENARIO);
const ref = JSON.parse(fs.readFileSync(path.join(dir, "reference.json"), "utf8"));
if (!ref.sources.mic || ref.sources.tab) throw new Error("browser-e2e supports mic-only scenarios (Chrome can only fake a microphone)");

const require = createRequire(path.join(process.env.NODE_PATH ?? process.cwd(), "x.js"));
let puppeteer: any;
try {
  puppeteer = require("puppeteer-core");
} catch {
  console.error("puppeteer-core not found. Install it outside the project and set NODE_PATH (see header).");
  process.exit(2);
}

// Chrome's flag parser does not accept spaces in the path: copy the WAV somewhere safe
let wavPath = path.join(dir, ref.sources.mic);
if (/\s/.test(wavPath)) {
  const tmp = path.join(os.tmpdir(), `vinxa-e2e-${SCENARIO}.wav`);
  fs.copyFileSync(wavPath, tmp);
  wavPath = tmp;
}

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: true,
  args: [
    "--use-fake-ui-for-media-stream",
    "--use-fake-device-for-media-stream",
    `--use-file-for-fake-audio-capture=${wavPath}%noloop`,
    "--autoplay-policy=no-user-gesture-required",
    // the sandboxed audio service cannot read the WAV (the fake mic then delivers pure silence)
    "--disable-features=AudioServiceSandbox,AudioServiceOutOfProcess",
  ],
});
const consoleErrors: string[] = [];
try {
  const page = await browser.newPage();
  page.on("console", (m: any) => m.type() === "error" && consoleErrors.push(m.text()));
  page.on("pageerror", (e: Error) => consoleErrors.push(e.message));
  await page.goto(WEB, { waitUntil: "networkidle2" });

  // settings: language + vocabulary
  if (LANGUAGE) await page.select("select", LANGUAGE);
  await page.type("textarea", ref.keyterms.join("\n"));
  const click = async (text: string) => {
    const el = await page.waitForFunction(
      (t: string) => [...document.querySelectorAll("button")].find((b) => b.textContent?.includes(t) && !b.disabled),
      { timeout: 15_000 },
      text,
    );
    await (el as any).click();
  };
  await click("Record");
  await page.waitForSelector("input[type=checkbox]");
  // the consent dialog's checkbox is the last one on the page
  const boxes = await page.$$("input[type=checkbox]");
  await boxes[boxes.length - 1].click();
  const t0 = Date.now();
  await click("Start recording");
  await page.waitForFunction(() => location.pathname.startsWith("/meeting/"), { timeout: 15_000 });
  const meetingId = new URL(page.url()).pathname.split("/").pop()!;
  await page.waitForFunction(() => document.body.innerText.includes("Live — connected"), { timeout: 20_000 });

  // the fake device starts with the capture; wait for the WAV to finish (+ 2.5 s for the last finals)
  const wait = ref.durationMs + 2500 - (Date.now() - t0);
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  const stopAt = Date.now();
  await click("Stop");
  await page.waitForFunction(() => /Summary|Notes failed|Generate|Retry/i.test(document.body.innerText) && !document.body.innerText.includes("Generating notes"), {
    timeout: 60_000,
  });
  const stopToNotesMs = Date.now() - stopAt;

  const detail = await (await fetch(`${API}/api/meetings/${meetingId}`)).json();
  const hyp = detail.segments.map((s: any) => s.text).join(" ");
  const refText = ref.turns.map((t: any) => t.text).join(" ");
  const w = wer(refText, hyp);
  const c = cer(refText, hyp);
  const lowConf = detail.segments.flatMap((s: any) => s.words ?? []).filter((x: any) => x.c !== null && x.c < 0.6).length;
  const out = {
    scenario: SCENARIO,
    synthetic: true,
    language: detail.meeting.language,
    vocabulary: detail.meeting.vocabulary?.length ?? 0,
    status: detail.meeting.status,
    incomplete: detail.meeting.incomplete,
    segments: detail.segments.length,
    wer: +w.rate.toFixed(4),
    cer: +c.rate.toFixed(4),
    lowConfidenceWords: lowConf,
    speakers: [...new Set(detail.segments.map((s: any) => s.speaker))],
    stopToNotesMs,
    consoleErrors,
    hypothesis: hyp,
  };
  console.log(JSON.stringify(out, null, 2));
  fs.mkdirSync(path.join(root, "results"), { recursive: true });
  fs.writeFileSync(path.join(root, "results", `browser-${SCENARIO}-${new Date().toISOString().replace(/[:.]/g, "-")}.json`), JSON.stringify(out, null, 2));
} finally {
  await browser.close();
}
