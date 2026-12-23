// Browser tests of the Studio's main flows, run against the local demo (fake Drive, Claude,
// renderer and Metricool; nothing leaves the machine). They must pass before any merge to staging.
// Run: npm run e2e   (needs Playwright with Chromium: npx playwright install chromium)
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createRequire } from "node:module";
import type { Browser, Page } from "playwright";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright") as typeof import("playwright");
const PORT = 3000 + Math.floor(Math.random() * 900) + 100;
const BASE = `http://127.0.0.1:${PORT}`;
let server: ChildProcess;
let browser: Browser;
let page: Page;

const api = (method: string, path: string, body?: unknown) =>
  page.evaluate(async ([m, p, b]) => {
    const r = await fetch(p as string, { method: m as string, headers: { "content-type": "application/json", "x-requested-with": "ss2" }, body: b === undefined ? undefined : JSON.stringify(b) });
    return r.json();
  }, [method, path, body] as const);

before(async () => {
  server = spawn(process.execPath, ["scripts/demo.ts"], { env: { ...process.env, PORT: String(PORT) }, stdio: ["ignore", "pipe", "inherit"] });
  await new Promise<void>((ok, fail) => {
    const t = setTimeout(() => fail(new Error("demo did not start")), 30_000);
    server.stdout!.on("data", (d: Buffer) => { if (String(d).includes("Demo on")) { clearTimeout(t); ok(); } });
  });
  browser = await chromium.launch(process.env.PW_CHROMIUM ? { executablePath: process.env.PW_CHROMIUM } : {});
  page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.on("pageerror", (e) => assert.fail(`page error: ${e.message}`));
});
after(async () => {
  await browser?.close();
  server?.kill();
});

test("sign in", async () => {
  await page.goto(BASE);
  const inputs = page.locator("form input");
  await inputs.nth(0).fill("demo");
  await inputs.nth(1).fill("wrong-password");
  await page.click("form button[type=submit]");
  await page.getByText(/wrong|incorrect|didn't match|not right/i).first().waitFor({ timeout: 5000 });
  await inputs.nth(1).fill("demo-password-123");
  await page.click("form button[type=submit]");
  await page.getByRole("button", { name: "Start a new post →" }).waitFor();
  // Let the demo sort its Drive files (two are good to post).
  for (let i = 0; i < 40; i++) {
    await api("POST", "/api/tick", {});
    const lib = await api("GET", "/api/library");
    if (lib.media.filter((m: any) => m.status === "selected").length >= 2) return;
    await page.waitForTimeout(500);
  }
  const lib = await api("GET", "/api/library");
  assert.fail(`the demo's files were never sorted: ${lib.media.map((m: any) => `${m.name}=${m.status}`).join(", ")}`);
});

/** The 1-2-3-4 wizard: pick, choose where, check, approve into the plan. */
const nav = async (name: string) => {
  const b = page.locator("header button, nav button, button.link").filter({ hasText: new RegExp(`^${name}$`) });
  if (await b.count()) await b.first().click();
};

async function makePost(pick: number) {
  await nav("Home");
  await page.getByRole("button", { name: "Start a new post →" }).click();
  await page.locator("main .pics > *").nth(pick).click();
  await page.getByRole("button", { name: "Next →" }).click();
  await page.getByRole("button", { name: /Write my \d+ posts?/ }).click();
  const next = page.getByRole("button", { name: "All good: next →" });
  await next.waitFor();
  await page.waitForFunction(() => [...document.querySelectorAll("button")].some((b) => b.textContent === "All good: next →" && !(b as HTMLButtonElement).disabled), null, { timeout: 30_000 });
  await next.click();
  await page.getByText("Add to the posting plan").click();
  await page.getByRole("button", { name: /Approve and add \d+ to the plan/ }).click();
  await page.getByText(/added|plan/i).first().waitFor();
}

test("make two posts with the 1-2-3-4 wizard; they land in the posting plan", async () => {
  await makePost(0);
  // Files already in a post leave the picker, so the next one is first now.
  await makePost(0);
  const plan = await api("GET", "/api/plan?days=14");
  const planned = plan.days.flatMap((d: any) => d.items).filter((i: any) => i.state === "planned");
  assert.ok(planned.length >= 4, `expected 4 planned entries, got ${planned.length}`);
});

const openPlan = async () => {
  await nav("Posting plan");
  await page.locator(".slot.drag").first().waitFor();
};
const timeOf = (entry: string) => api("GET", "/api/plan?days=7").then((p: any) => p.days.flatMap((d: any) => d.items).find((i: any) => i.entry === entry)?.at);

/** Drags with the mouse the way a person does: press, move a little, move to the target, let go. */
async function drag(from: string, to: string) {
  const src = page.locator(from).first(), dst = page.locator(to).first();
  await src.scrollIntoViewIfNeeded();
  const a = (await src.boundingBox())!;
  await page.mouse.move(a.x + a.width / 2, a.y + 24);
  await page.mouse.down();
  await page.mouse.move(a.x + a.width / 2 + 12, a.y + 36, { steps: 4 });
  // Middle of the screen, away from the edges where the page scrolls by itself.
  await dst.evaluate((el) => el.scrollIntoView({ block: "center" }));
  const d = (await dst.boundingBox())!;
  await page.mouse.move(d.x + d.width / 2, d.y + d.height / 2, { steps: 12 });
  await page.mouse.up();
}

test("posting plan: drag a post onto an open time; it moves and is saved", async () => {
  await openPlan();
  const entry = (await page.locator(".slot.drag[data-entry]").first().getAttribute("data-entry"))!;
  const target = (await page.locator(".slot.open[data-drop]").last().getAttribute("data-drop"))!;
  await drag(`.slot.drag[data-entry="${entry}"]`, `.slot.open[data-drop="${target}"]`);
  await page.waitForFunction(async ([e, t]) => {
    const r = await fetch("/api/plan?days=7").then((x) => x.json());
    return r.days.flatMap((d: any) => d.items).some((i: any) => i.entry === e && Date.parse(i.at) === Date.parse(t));
  }, [entry, target], { timeout: 10_000 });
  // The page shows it there too, after its quiet refresh.
  await page.locator(`[data-entry="${entry}"]`).first().waitFor();
  assert.equal(Date.parse(await timeOf(entry)), Date.parse(target));
});

test("posting plan: drag a post onto another post; they swap times", async () => {
  await openPlan();
  const rows = page.locator(".slot.drag[data-entry]");
  assert.ok((await rows.count()) >= 2, "two movable posts");
  const a = (await rows.nth(0).getAttribute("data-entry"))!, b = (await rows.nth(1).getAttribute("data-entry"))!;
  const [atA, atB] = [await timeOf(a), await timeOf(b)];
  await drag(`.slot.drag[data-entry="${a}"]`, `.slot.drag[data-entry="${b}"]`);
  await page.waitForFunction(async ([x, y, tx, ty]) => {
    const items = (await fetch("/api/plan?days=7").then((r) => r.json())).days.flatMap((d: any) => d.items);
    const at = (e: string) => Date.parse(items.find((i: any) => i.entry === e)?.at);
    return at(x as string) === Date.parse(ty as string) && at(y as string) === Date.parse(tx as string);
  }, [a, b, atA, atB], { timeout: 10_000 });
});

test("posting plan: ⇅ Move then tap an open time (the phone way)", async () => {
  await openPlan();
  const entry = (await page.locator(".slot.drag[data-entry]").first().getAttribute("data-entry"))!;
  await page.locator(`.slot.drag[data-entry="${entry}"] .grab`).click();
  const target = (await page.locator(".slot.open[data-drop]").first().getAttribute("data-drop"))!;
  await page.locator(`.slot.open[data-drop="${target}"]`).click();
  await page.waitForFunction(async ([e, t]) => {
    const r = await fetch("/api/plan?days=7").then((x) => x.json());
    return r.days.flatMap((d: any) => d.items).some((i: any) => i.entry === e && Date.parse(i.at) === Date.parse(t));
  }, [entry, target], { timeout: 10_000 });
});

test("posting plan: drag a post onto another day's card; it moves to a free time that day", async () => {
  await openPlan();
  const entry = (await page.locator(".slot.drag[data-entry]").first().getAttribute("data-entry"))!;
  const from = new Date(await timeOf(entry)).toLocaleDateString("en-CA", { timeZone: "America/Chicago" });
  const days = await page.locator(".card.day[data-drop-day]").evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset.dropDay!));
  const day = days.filter((d) => d > from).at(-1)!;
  assert.ok(day, "a later day is on the page");
  await drag(`.slot.drag[data-entry="${entry}"]`, `.card.day[data-drop-day="${day}"] h2`);
  await page.waitForFunction(async ([e, d]) => {
    const r = await fetch("/api/plan?days=7").then((x) => x.json());
    const it = r.days.flatMap((x: any) => x.items).find((i: any) => i.entry === e);
    return it && new Date(it.at).toLocaleDateString("en-CA", { timeZone: "America/Chicago" }) === d;
  }, [entry, day], { timeout: 10_000 });
});

test("posting plan: several drags in a row without reloading (from the picture, from selected text)", async () => {
  await openPlan();
  const dayOf = (iso: string) => new Date(iso).toLocaleDateString("en-CA", { timeZone: "America/Chicago" });
  const days = await page.locator(".card.day[data-drop-day]").evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset.dropDay!));
  const grips = ["img, .ph", ".body p", ".time"];
  for (let round = 0; round < 6; round++) {
    const rows = page.locator(".slot.drag[data-entry]");
    const entry = (await rows.nth(round % Math.min(2, await rows.count())).getAttribute("data-entry"))!;
    const from = dayOf(await timeOf(entry));
    const day = days.filter((d) => d !== from && d > days[0]).at(round % 2 ? 1 : -1)!;
    const row = `.slot.drag[data-entry="${entry}"]`;
    // People often select text by accident; dragging selected text must still move the post.
    if (round === 2) await page.locator(`${row} .body p`).first().dblclick();
    const grip = page.locator(`${row} ${grips[round % grips.length]}`).first();
    await grip.scrollIntoViewIfNeeded();
    const a = (await grip.boundingBox())!;
    await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
    await page.mouse.down();
    await page.mouse.move(a.x + a.width / 2 + 12, a.y + a.height / 2 + 12, { steps: 4 });
    const dst = page.locator(`.card.day[data-drop-day="${day}"] h2`).first();
    // Middle of the screen, away from the edges where the page scrolls by itself.
    await dst.evaluate((el) => el.scrollIntoView({ block: "center" }));
    const d = (await dst.boundingBox())!;
    await page.mouse.move(d.x + d.width / 2, d.y + d.height / 2, { steps: 12 });
    await page.mouse.up();
    await page.waitForFunction(async ([e, want]) => {
      const r = await fetch("/api/plan?days=7").then((x) => x.json());
      const it = r.days.flatMap((x: any) => x.items).find((i: any) => i.entry === e);
      return it && new Date(it.at).toLocaleDateString("en-CA", { timeZone: "America/Chicago" }) === want;
    }, [entry, day], { timeout: 10_000 }).catch(() => assert.fail(`drag ${round + 1} (from ${grips[round % grips.length]}) did not move the post to ${day}`));
    // Wait for the page's quiet refresh to show it in its new day.
    await page.locator(`.card.day[data-drop-day="${day}"] [data-entry="${entry}"]`).first().waitFor({ timeout: 10_000 })
      .catch(async () => assert.fail(`after drag ${round + 1} the page doesn't show the post on ${day}; it shows it on ${await page.locator(`[data-entry="${entry}"]`).evaluateAll((els) => els.map((e) => (e.closest("[data-drop-day]") as HTMLElement)?.dataset.dropDay).join(","))}`));
  }
});

test("posting plan: posts already in Metricool (like Autopilot's) can be dragged too, more than once", async () => {
  const r = await api("POST", "/api/plan/send", {});
  assert.ok(r.sent > 0, `sent to the fake Metricool: ${JSON.stringify(r)}`);
  await nav("Home");
  await openPlan();
  const sent = page.locator(".slot.drag[data-entry]").filter({ hasText: "In Metricool" });
  assert.ok((await sent.count()) >= 2, "posts in Metricool are draggable");
  const done: string[] = [];
  for (let round = 0; round < 2; round++) {
    const ids = await sent.evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset.entry!));
    const entry = ids.find((id) => !done.includes(id))!;
    done.push(entry);
    const target = (await page.locator(".slot.open[data-drop]").last().getAttribute("data-drop"))!;
    await drag(`.slot.drag[data-entry="${entry}"]`, `.slot.open[data-drop="${target}"]`);
    await page.waitForFunction(async ([e, t]) => {
      const r = await fetch("/api/plan?days=7").then((x) => x.json());
      return r.days.flatMap((d: any) => d.items).some((i: any) => i.entry === e && Date.parse(i.at) === Date.parse(t) && i.state === "sent");
    }, [entry, target], { timeout: 10_000 });
    await page.waitForFunction(([e, t]) => [...document.querySelectorAll(`[data-entry="${e}"]`)].some((el) => Date.parse((el as HTMLElement).dataset.drop!) === Date.parse(t)), [entry, target], { timeout: 10_000 })
      .catch(async () => assert.fail(`page shows ${entry} at ${await page.locator(`[data-entry="${entry}"]`).evaluateAll((els) => els.map((x) => (x as HTMLElement).dataset.drop))}, wanted ${target}; api: ${JSON.stringify((await api("GET", "/api/plan?days=7")).days.flatMap((d: any) => d.items).filter((i: any) => i.entry === entry).map((i: any) => [i.at, i.state, i.posts.map((p: any) => p.status)]))}`));
  }
});

/** Safe areas on the review screen (George, Dec 22 2026), at desktop and iPhone size. */
test("safe areas: check a reel as an ad, move the words, and see it clear, on a computer and a phone", async () => {
  const lib = await api("GET", "/api/library");
  const video = lib.media.find((m: any) => m.status === "selected" && m.kind === "video");
  const [post] = await api("POST", "/api/posts", { mediaIds: [video.id], platforms: ["facebook_reel"], languages: ["en"], angle: "safe areas" });
  assert.ok(post?.id, JSON.stringify(post));
  const ready = async () => {
    for (let i = 0; i < 60; i++) {
      if ((await api("GET", `/api/posts/${post.id}/progress`)).media.state === "done") return;
      await page.waitForTimeout(500);
    }
    assert.fail("the demo reel never finished");
  };
  await ready();
  const open = () => page.evaluate((id) => { const g = globalThis as any; g.eval(`S.wiz = Object.assign(newWizard(), { step: 3, postIds: ["${id}"], active: 0 }); go("wizard")`); }, post.id);
  const shot = async (name: string) => { if (process.env.SHOTS) await page.locator(".review").screenshot({ path: `${process.env.SHOTS}/${name}.png` }); };
  const at = async (t: number) => {
    await page.evaluate((s) => new Promise<void>((ok) => { const v = document.querySelector("video")!; v.onseeked = () => setTimeout(ok, 150); v.currentTime = s; }), t);
    assert.ok(Math.abs((await page.evaluate(() => document.querySelector("video")!.currentTime)) - t) < 0.1, "the video jumps to the asked moment");
  };

  await open();
  await page.getByText("Where will this reel run?").waitFor();
  assert.equal(await page.locator(".guides .zone.organic").count(), 3, "the organic drawing shows the top bar, buttons and caption");
  assert.equal(await page.locator(".guides .ui").count(), 3);
  await at(17); await shot("desktop-organic");

  await page.getByRole("button", { name: "Facebook ad" }).click();
  await page.getByText(/Outside the safe area/).waitFor();
  assert.equal(await page.locator(".guides .zone:not(.organic)").count(), 4);
  await at(17);
  assert.ok(await page.locator(".guides .spot.hit").count() >= 1, "the subtitle on screen now is marked red");
  await shot("desktop-paid");
  await page.getByRole("button", { name: /^See 0:03$/ }).first().click();
  await page.waitForFunction(() => Math.floor(document.querySelector("video")!.currentTime) === 3);
  // The drawing never catches taps meant for the video, and the whole thing can be turned off.
  assert.equal(await page.locator(".guides").evaluate((e) => getComputedStyle(e).pointerEvents), "none");
  await page.getByLabel("Show on the video").uncheck();
  assert.equal(await page.locator(".guides .zone").count(), 0);
  await page.getByLabel("Show on the video").check();
  await page.getByLabel("Eye line guide").check();
  assert.equal(await page.locator(".guides .eye").count(), 1);
  const refused = await api("POST", `/api/posts/${post.id}/approve`, { scheduledFor: null });
  assert.match(refused.error, /outside the safe area for Facebook ad/);

  // Where the white caption letters really are in the picture on screen: rows with bright pixels, as a share of the height.
  const lettersAt = () => page.evaluate(() => {
    const v = document.querySelector("video")!, c = document.createElement("canvas");
    c.width = 270; c.height = 480;
    const g = c.getContext("2d")!; g.drawImage(v, 0, 0, 270, 480);
    const d = g.getImageData(0, 0, 270, 480).data; let sum = 0, n = 0;
    for (let y = 250; y < 400; y++) for (let x = 0; x < 270; x++) { const i = (y * 270 + x) * 4; if (Math.min(d[i]!, d[i + 1]!, d[i + 2]!) > 245) { sum += y; n++; } }
    return n > 20 ? sum / n / 480 : null;
  });
  await at(17);
  const videoBefore = await page.locator("video").getAttribute("src"), lettersBefore = await lettersAt();
  await page.getByRole("button", { name: "Move words into the safe area" }).click();
  await page.getByText(/Making the video again/).first().waitFor();
  await ready();
  await open();
  await page.getByText("✓ Words and logo are clear for Facebook ad").waitFor();
  await at(17); await shot("desktop-paid-fixed");
  assert.notEqual(await page.locator("video").getAttribute("src"), videoBefore, "the remade video has its own address, so the old one is never shown");
  if (process.env.DEMO_REELS) {
    const lettersAfter = await lettersAt();
    assert.ok(Math.abs(lettersBefore! - 0.69) < 0.03 && Math.abs(lettersAfter! - 0.62) < 0.03, `caption letters moved up on screen: ${lettersBefore} -> ${lettersAfter}`);
  }

  await page.setViewportSize({ width: 393, height: 852 });
  await open();
  await page.getByText("✓ Words and logo are clear for Facebook ad").waitFor();
  await at(17); await shot("phone-paid-fixed");
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, "no sideways scrolling on a phone");
  const stage = (await page.locator(".stage").boundingBox())!;
  assert.ok(Math.abs(stage.width / stage.height - 9 / 16) < 0.01, "the drawing has the video's exact shape");
  await page.getByLabel("Eye line guide").uncheck();
  await page.getByRole("button", { name: "Facebook Reel" }).click();
  await page.getByText("✓ Words and logo are clear for Facebook Reel").waitFor();
  await at(17); await shot("phone-organic");
  await page.setViewportSize({ width: 1280, height: 900 });
});
