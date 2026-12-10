import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryRepository } from "../src/db/repository.ts";
import { Alerts, ALERTS_KEY } from "../src/alerts.ts";
import { instantAlerts, morningSummary, type AlertSnapshot } from "../src/domain/alerts.ts";
import type { Post } from "../src/domain/types.ts";

const SECRET = "x".repeat(40);
// Dec 11 2026, 7:30 AM Central.
const NOW = Date.parse("2026-12-11T13:30:00Z");
const post = (id: string, over: Partial<Post>): Post => ({
  id, mediaIds: [], platform: "facebook_reel" as Post["platform"], language: "en", status: "scheduled", body: "", topicTag: "", sitePath: null, hook: "", title: "", text: "",
  violations: [], mediaRef: null, mediaUrl: null, scheduledFor: "2026-12-10T16:30:00Z", approvedBy: null, approvedAt: null, metricoolPostId: null, error: null,
  createdAt: "2026-12-10T00:00:00Z", updatedAt: "2026-12-10T00:00:00Z", ...over,
});
const snap = (over: Partial<AlertSnapshot> = {}): AlertSnapshot => ({
  now: NOW,
  posts: [
    post("a", {}), post("b", { platform: "tiktok_video" as Post["platform"] }),
    post("c", { status: "failed", error: "TikTok refused the video", updatedAt: "2026-12-10T20:00:00Z" }),
  ],
  autopilot: { on: true, days: [{ day: "2026-12-11", pieces: [{ label: "Metal roofs", kind: "reel", state: "sent" }], skipped: [{ label: "Tile", why: "No fresh files left." }] }], stock: [{ label: "Tile", videoSeconds: 0, photos: 2 }, { label: "Metal roofs", videoSeconds: 90, photos: 12 }] },
  youtube: { connected: true, lastRun: null },
  backup: { connected: true, waiting: 0, last: null },
  disk: { percent: 66, limitPercent: 70, alarmPercent: 85 },
  leads: { total: 2, bySource: [{ label: "Facebook", leads: 2 }, { label: "TikTok", leads: 0 }] },
  credits: 2400,
  ...over,
});

test("instant alerts: failed posts, sign-ins, full disk, low credits", () => {
  assert.deepEqual(instantAlerts(snap()).map((a) => a.title), ["1 post didn't send"]);
  const bad = instantAlerts(snap({
    youtube: { connected: true, lastRun: { at: "2026-12-11T12:00:00Z", error: "YouTube sign-in expired. Click Connect YouTube again." } },
    backup: { connected: true, waiting: 3, last: { at: "2026-12-11T12:00:00Z", error: "Google Drive sign-in expired. Click Connect Google Drive again." } },
    disk: { percent: 88, limitPercent: 70, alarmPercent: 85 },
    credits: 120,
  })).map((a) => a.key);
  assert.deepEqual(bad.slice(1), ["youtube-signin", "drive-signin", "disk-full", "credits-low"]);
});

test("morning summary says what went out, what didn't, and which systems need footage", () => {
  const m = morningSummary(snap());
  assert.match(m.subject, /2 posts went out, 1 problem$/);
  assert.match(m.text, /2 posts went out: Facebook Reel 1, TikTok video 1\./);
  assert.match(m.text, /TikTok refused the video/);
  assert.match(m.text, /Leads: 2 \(Facebook 2\)/);
  assert.match(m.text, /Left out: Tile \(No fresh files left\.\)/);
  assert.match(m.text, /FOOTAGE RUNNING LOW[\s\S]*- Tile: 0 s/);
  assert.doesNotMatch(m.text, /- Metal roofs:/);
  assert.match(m.text, /Video server disk: 66% full/);
});

test("emails each problem once and the summary once a day, after 7 AM Central", async () => {
  const repo = new MemoryRepository();
  const mails: { to: string[]; subject: string; password: string }[] = [];
  let now = Date.parse("2026-12-11T12:30:00Z"); // 6:30 AM Central
  let s = snap();
  const alerts = new Alerts({ repo, secret: SECRET, now: () => now, snapshot: async () => ({ ...s, now }), mailer: async (m) => void mails.push(m) });
  assert.deepEqual(await alerts.run(), { skipped: "not set up" });
  await alerts.set({ to: ["owner@example.com"], from: "studio@marvaroofing.com", password: "pw-123" }, "george");
  assert.notEqual(((await repo.getSetting(ALERTS_KEY)) as { password: string }).password, "pw-123"); // stored sealed
  await alerts.run();
  assert.deepEqual(mails.map((m) => m.subject), ["Marva Studio: 1 post didn't send"]);
  assert.equal(mails[0]!.password, "pw-123");
  now += 10 * 60e3;
  await alerts.run();
  assert.equal(mails.length, 1); // same failure: not again
  now = NOW; // 7:30 AM
  await alerts.run();
  assert.match(mails[1]!.subject, /morning summary/);
  await alerts.run();
  assert.equal(mails.length, 2);
  // A new failure is emailed on its own.
  s = snap({ posts: [...snap().posts, post("d", { status: "failed", error: "Metricool error", updatedAt: "2026-12-11T13:00:00Z" })] });
  await alerts.run();
  assert.equal(mails.length, 3);
  assert.match(mails[2]!.subject, /1 post didn't send/);
  const v = await alerts.view();
  assert.equal(v.hasPassword, true);
  assert.equal(v.lastSummary, "2026-12-11");
});

test("a failed email is shown on the page and tried again next time", async () => {
  const repo = new MemoryRepository();
  let fail = true;
  const alerts = new Alerts({ repo, secret: SECRET, now: () => NOW, snapshot: async () => snap(), mailer: async () => { if (fail) throw new Error("535 authentication failed"); } });
  await alerts.set({ to: ["owner@example.com"], from: "studio@marvaroofing.com", password: "wrong" }, "george");
  await alerts.run();
  assert.match((await alerts.view()).lastError!, /535/);
  fail = false;
  await alerts.run();
  assert.equal((await alerts.view()).lastError, null);
});
