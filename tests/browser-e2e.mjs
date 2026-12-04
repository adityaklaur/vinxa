// Real-Chrome E2E (fake mic plays fixtures/two-voice-pricing.wav). Needs: API on :8080, web on :3000,
//   npm i -D puppeteer-core   then   node tests/browser-e2e.mjs
// Creates real meetings (uses Deepgram + LLM credit); delete them afterwards.
// Real-Chrome end-to-end: fake mic plays conv.wav → frontend → API → Deepgram/Gemini/Supabase → share page.
import puppeteer from "puppeteer-core";
import os from "node:os";
import path from "node:path";
const WAV = process.env.WAV ?? path.resolve(import.meta.dirname, "fixtures/two-voice-pricing.wav");
const S = process.env.OUT ?? os.tmpdir(); // screenshots go here
const WEB = process.env.WEB ?? "http://localhost:3000";
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

const browser = await puppeteer.launch({
  executablePath: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  headless: "new",
  args: [
    "--use-fake-ui-for-media-stream",
    "--use-fake-device-for-media-stream",
    `--use-file-for-fake-audio-capture=${WAV}`,
    "--autoplay-policy=no-user-gesture-required",
    "--disable-features=AudioServiceSandbox",
    `--user-data-dir=${S}/chrome-profile`,
  ],
});
const page = await browser.newPage();
await page.setViewport({ width: 1200, height: 900 });
const errors = [];
page.on("console", (m) => (m.type() === "error" || m.type() === "warning") && errors.push(`${m.type()}: ${m.text()}`));
page.on("pageerror", (e) => errors.push("pageerror: " + e.message));

await page.goto(WEB, { waitUntil: "networkidle0" });
await page.screenshot({ path: `${S}/shot-1-home.png` });
log("home loaded; badge:", await page.$eval("header", (h) => h.innerText.replace(/\s+/g, " ")));

await page.type("#meeting-title", "Browser E2E — launch pricing");
const clickText = async (txt) => {
  const ok = await page.evaluate((t) => {
    const b = [...document.querySelectorAll("button")].find((x) => x.innerText.includes(t) && !x.disabled);
    if (b) b.click();
    return !!b;
  }, txt);
  if (!ok) throw new Error(`button not found: ${txt}`);
};
await clickText("Record");
await page.waitForSelector('[role="dialog"] input[type=checkbox]');
await page.click('[role="dialog"] input[type=checkbox]');
// real user click (trusted gesture) on the confirm button
const confirm = await page.evaluateHandle(() => [...document.querySelectorAll('[role="dialog"] button')].find((b) => b.innerText.includes("Start recording")));
await confirm.asElement().click();
await page.waitForFunction(() => location.pathname.startsWith("/meeting/"), { timeout: 20000, polling: 300 });
log("navigated:", page.url());

const t0 = Date.now();
await page.waitForFunction(() => document.body.innerText.includes("Speaker 1"), { timeout: 25000, polling: 300 });
log(`first speaker label after ${Date.now() - t0} ms`);
await new Promise((r) => setTimeout(r, 12000));
await page.screenshot({ path: `${S}/shot-2-live.png`, fullPage: true });
const live = await page.$eval('[aria-label="Live transcript"]', (e) => e.innerText);
log("live transcript so far:\n" + live);

await new Promise((r) => setTimeout(r, 16000));
await clickText("Stop");
log("clicked Stop");
const tStop = Date.now();
await page.waitForFunction(() => document.body.innerText.includes("Meeting notes") || document.body.innerText.includes("could not be generated"), { timeout: 40000, polling: 300 });
log(`notes view after ${Date.now() - tStop} ms`);
await page.screenshot({ path: `${S}/shot-3-notes.png`, fullPage: true });
const notesText = await page.$eval('[aria-label="Meeting notes"]', (e) => e.innerText);
log("notes:\n" + notesText.slice(0, 1500));

await clickText("Share link");
await page.waitForFunction(() => [...document.querySelectorAll('[role="dialog"] span')].some((s) => s.innerText.includes("/s/")), { timeout: 10000, polling: 300 });
const shareUrl = await page.evaluate(() => [...document.querySelectorAll('[role="dialog"] span')].find((s) => s.innerText.includes("/s/")).innerText);
log("share url:", shareUrl.replace(/\/s\/.{6}.*/, "/s/<token>"));

const ctx = await browser.createBrowserContext(); // incognito-like
const p2 = await ctx.newPage();
await p2.setViewport({ width: 1000, height: 900 });
await p2.goto(shareUrl, { waitUntil: "networkidle0" });
await p2.waitForFunction(() => /shared meeting notes|invalid/i.test(document.body.innerText), { timeout: 10000, polling: 300 });
await p2.screenshot({ path: `${S}/shot-4-share.png`, fullPage: true });
const shareText = await p2.evaluate(() => document.body.innerText);
log("share page ok:", /shared meeting notes/i.test(shareText), "| has Record button:", /●\s*Record|Stop/.test(shareText));

// revoke and recheck
await clickText("Revoke this link");
await new Promise((r) => setTimeout(r, 1000));
await p2.reload({ waitUntil: "networkidle0" });
await new Promise((r) => setTimeout(r, 1000));
log("after revoke, share page says invalid:", (await p2.evaluate(() => document.body.innerText)).includes("invalid or has expired"));

// home history
await page.goto(WEB, { waitUntil: "networkidle0" });
await new Promise((r) => setTimeout(r, 1000));
log("history:", (await page.$eval('[aria-label="Past meetings"]', (e) => e.innerText)).split("\n").slice(0, 6).join(" | "));

log("console errors/warnings:", errors.length ? "\n  " + errors.join("\n  ") : "none");
await browser.close();
