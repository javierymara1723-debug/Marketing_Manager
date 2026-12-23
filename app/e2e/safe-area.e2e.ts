// The safe-area check in step 3, run in a browser against the local demo. It has its own demo
// because the main tests use up the sample pictures. The positions come from a real Marva reel.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createRequire } from "node:module";
import type { Browser, Page } from "playwright";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright") as typeof import("playwright");
const PORT = 4000 + Math.floor(Math.random() * 900) + 100;
let server: ChildProcess;
let browser: Browser;
let page: Page;

before(async () => {
  server = spawn(process.execPath, ["scripts/demo.ts"], { env: { ...process.env, PORT: String(PORT) }, stdio: ["ignore", "pipe", "inherit"] });
  await new Promise<void>((ok, fail) => {
    const t = setTimeout(() => fail(new Error("demo did not start")), 30_000);
    server.stdout!.on("data", (d: Buffer) => { if (String(d).includes("Demo on")) { clearTimeout(t); ok(); } });
  });
  browser = await chromium.launch(process.env.PW_CHROMIUM ? { executablePath: process.env.PW_CHROMIUM } : {});
  page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.on("pageerror", (e) => assert.fail(`page error: ${e.message}`));
  await page.goto(`http://127.0.0.1:${PORT}`);
  await page.locator("form input").nth(0).fill("demo");
  await page.locator("form input").nth(1).fill("demo-password-123");
  await page.click("form button[type=submit]");
  await page.getByRole("button", { name: "Start a new post →" }).waitFor();
  // Let the demo sort its Drive files first.
  for (let i = 0; i < 40; i++) {
    const ready = await page.evaluate(async () => {
      await fetch("/api/tick", { method: "POST", headers: { "content-type": "application/json", "x-requested-with": "ss2" }, body: "{}" });
      const lib = await (await fetch("/api/library", { headers: { "x-requested-with": "ss2" } })).json();
      return lib.media.some((m: any) => m.status === "selected" && m.kind === "video");
    });
    if (ready) return;
    await page.waitForTimeout(500);
  }
  assert.fail("the demo's videos were never sorted");
});
after(async () => {
  await browser?.close();
  server?.kill();
});

test("an ad holds Next until it is clear, and the preview plays the new video after a move", async () => {
  await page.getByRole("button", { name: "Start a new post →" }).click();
  await page.locator("main .pics .pic").filter({ hasText: "▶ Video" }).first().click();
  await page.getByRole("button", { name: "Next →" }).click();
  await page.getByRole("button", { name: /Write my \d+ posts?/ }).click();
  const next = page.getByRole("button", { name: "All good: next →" });
  await next.waitFor();
  const enabled = () => page.waitForFunction(() => [...document.querySelectorAll("button")].some((b) => b.textContent === "All good: next →" && !(b as HTMLButtonElement).disabled), null, { timeout: 45_000 });
  await enabled();
  await page.locator(".ptab").filter({ hasText: "Facebook Reel" }).first().click();
  // A regular reel only gets a warning: Next stays open.
  await page.getByText("The app may cover this:").waitFor();
  assert.equal(await next.isDisabled(), false);

  await page.getByRole("button", { name: "As an ad" }).click();
  await page.getByText("Covered or cut off in an ad:").waitFor();
  assert.equal(await next.isDisabled(), true);

  // Keeping it needs a reason, and the reason stays on the post.
  await page.getByLabel("Why it's fine like this").fill("Only for the website");
  await page.getByRole("button", { name: "Keep it like this" }).click();
  await page.getByText(/Kept like this by demo.*Only for the website/).waitFor();
  await enabled();

  const src = () => page.locator(".stage video").getAttribute("src");
  const old = await src();
  await page.getByRole("button", { name: "Move it for me" }).click();
  await page.getByText("✓ Words and logo are clear on").waitFor({ timeout: 45_000 });
  assert.notEqual(await src(), old, "the preview must load the new video, not the old one from the browser's memory");
  await enabled();
  // The guides cover exactly the video.
  const [v, g] = await Promise.all([".stage video", ".guides"].map((s) => page.locator(s).boundingBox()));
  for (const k of ["x", "y", "width", "height"] as const) assert.ok(Math.abs(v![k] - g![k]) < 0.6, `${k}: video ${v![k]} guides ${g![k]}`);
});
