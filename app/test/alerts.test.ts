import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryRepository } from "../src/db/repository.ts";
import { Alerts, ALERTS_KEY, graphMailer } from "../src/alerts.ts";
import { footageShootList, instantAlerts, morningSummary, type AlertSnapshot } from "../src/domain/alerts.ts";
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

const footage = (): NonNullable<AlertSnapshot["autopilot"]> => {
  const reel = { topic: "metal", label: "Metal", kind: "reel", state: "sent" } as const;
  return {
    on: true,
    reelsPerDay: 2,
    days: [
      { day: "2026-12-04", pieces: [reel], skipped: [] },
      { day: "2026-12-05", pieces: [reel], skipped: [] },
      { day: "2026-12-08", pieces: [reel], skipped: [] },
      { day: "2026-12-10", pieces: [{ ...reel, state: "partly_sent" }], skipped: [] },
      { day: "2026-12-11", pieces: [{ ...reel, showcase: true }, { ...reel, state: "held" }], skipped: [] },
      { day: "2026-12-12", pieces: [reel], skipped: [] },
    ],
    stock: [
      { topic: "metal", label: "Metal", reelBatches: 1, videoSeconds: 120, photos: 1 },
      { topic: "tile", label: "Tile", reelBatches: 2, videoSeconds: 80, photos: 0 },
      { topic: "tips", label: "Tips & inspections", reelBatches: 0, videoSeconds: 0, photos: 0 },
    ],
  };
};

test("shoot list uses a week of reel demand and gives the crew counts for each missing shot", () => {
  const ap = footage();
  const list = footageShootList(snap({ autopilot: ap }));
  assert.match(list!.text, /Metal has footage for 1 of about 3 reels\. Film 4 action clips of standing seam alignment or crimping, 2 detail clips of trim or flashing, 2 wide shots/);
  assert.doesNotMatch(list!.text, /Tile|Tips/);
  assert.equal(footageShootList(snap({ autopilot: { ...ap, on: false } })), null);
  assert.equal(footageShootList(snap({ autopilot: { ...ap, reelsPerDay: 0 } })), null);
  assert.equal(footageShootList(snap({ autopilot: { ...ap, stock: ap.stock.filter((r) => r.topic !== "metal") } })), null);
});

test("shoot list retries failed mail and sends at most once a week while footage stays low", async () => {
  const repo = new MemoryRepository();
  const mails: string[] = [];
  let now = NOW;
  let fail = true;
  const alerts = new Alerts({
    repo, secret: SECRET, now: () => now,
    snapshot: async () => snap({ now, posts: [], autopilot: footage() }),
    mailer: async ({ subject }) => {
      if (fail) throw new Error("mail unavailable");
      mails.push(subject);
    },
  });
  await alerts.set({
    to: ["crew@example.com"], from: "studio@example.com", password: "test",
    tenantId: "11111111-2222-4333-8444-555555555555", clientId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
    summary: false,
  }, "george");
  await alerts.run();
  assert.equal((await alerts.view()).lastError, "mail unavailable");
  fail = false;
  await Promise.all([alerts.run(), alerts.run()]);
  assert.deepEqual(mails, ["Marva Studio: weekly footage shoot list"]);
  now += 6 * 86_400_000;
  await alerts.run();
  assert.equal(mails.length, 1);
  now += 86_400_000;
  await alerts.run();
  assert.deepEqual(mails, ["Marva Studio: weekly footage shoot list", "Marva Studio: weekly footage shoot list"]);
});

test("emails each problem once and the summary once a day, after 7 AM Central", async () => {
  const repo = new MemoryRepository();
  const mails: { to: string[]; subject: string; password: string }[] = [];
  let now = Date.parse("2026-12-11T12:30:00Z"); // 6:30 AM Central
  let s = snap();
  const alerts = new Alerts({ repo, secret: SECRET, now: () => now, snapshot: async () => ({ ...s, now }), mailer: async (m) => void mails.push(m) });
  assert.deepEqual(await alerts.run(), { skipped: "not set up" });
  await alerts.set({ via: "hostinger", to: ["owner@example.com"], from: "studio@marvaroofing.com", password: "pw-123" }, "george");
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
  await alerts.set({ via: "hostinger", to: ["owner@example.com"], from: "studio@marvaroofing.com", password: "wrong" }, "george");
  await alerts.run();
  assert.match((await alerts.view()).lastError!, /535/);
  fail = false;
  await alerts.run();
  assert.equal((await alerts.view()).lastError, null);
});

test("Office 365: needs tenant + client id + secret, then sends through Microsoft Graph", async () => {
  const repo = new MemoryRepository();
  const mails: { via: string; tenantId: string; clientId: string; password: string }[] = [];
  const alerts = new Alerts({ repo, secret: SECRET, now: () => NOW, snapshot: async () => snap(), mailer: async (m) => void mails.push(m) });
  const T = "11111111-2222-4333-8444-555555555555", C = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  await alerts.set({ to: ["owner@example.com"], from: "alerts@marvaroofing.com", password: "sec~ret" }, "george");
  let v = await alerts.view();
  assert.equal(v.via, "office365"); // the default
  assert.equal(v.ready, false); // ids still missing
  await assert.rejects(alerts.test(), /aren't set up/);
  await alerts.set({ tenantId: T, clientId: C.toUpperCase() }, "george");
  v = await alerts.view();
  assert.equal(v.ready, true);
  assert.equal(v.clientId, C);
  await alerts.test();
  assert.deepEqual(mails[0], { ...mails[0], via: "office365", tenantId: T, clientId: C, password: "sec~ret" });
});

test("graphMailer gets an app token, then calls sendMail for the mailbox", async () => {
  const calls: { url: string; body: string; auth?: string }[] = [];
  const fake = (async (url: string, init: RequestInit) => {
    calls.push({ url, body: String(init.body), auth: (init.headers as Record<string, string>).authorization });
    if (url.includes("login.microsoftonline.com")) return new Response(JSON.stringify({ access_token: "tok" }), { status: 200 });
    return new Response(null, { status: 202 });
  }) as unknown as typeof fetch;
  await graphMailer(fake)({ via: "office365", tenantId: "t-id", clientId: "c-id", password: "s3cret", from: "alerts@marvaroofing.com", to: ["a@x.com", "b@x.com"], subject: "Hi", text: "Body" });
  assert.match(calls[0]!.url, /\/t-id\/oauth2\/v2\.0\/token$/);
  assert.match(calls[0]!.body, /grant_type=client_credentials/);
  assert.match(calls[0]!.body, /client_secret=s3cret/);
  assert.match(calls[0]!.body, /scope=https%3A%2F%2Fgraph\.microsoft\.com%2F\.default/);
  assert.equal(calls[1]!.url, "https://graph.microsoft.com/v1.0/users/alerts%40marvaroofing.com/sendMail");
  assert.equal(calls[1]!.auth, "Bearer tok");
  const msg = JSON.parse(calls[1]!.body);
  assert.deepEqual(msg.message.toRecipients.map((r: { emailAddress: { address: string } }) => r.emailAddress.address), ["a@x.com", "b@x.com"]);
  assert.equal(msg.message.body.contentType, "Text");

  // Plain-English errors.
  const bad = (status: number, body: object) => (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
  await assert.rejects(graphMailer(bad(401, { error: "invalid_client", error_description: "AADSTS7000215: Invalid client secret provided." }))({ via: "office365", tenantId: "t", clientId: "c", password: "x", from: "a@b.co", to: ["c@d.co"], subject: "s", text: "t" }), /client secret/);
  let n = 0;
  const denied = (async () => (n++ === 0 ? new Response(JSON.stringify({ access_token: "tok" }), { status: 200 }) : new Response(JSON.stringify({ error: { code: "ErrorAccessDenied", message: "Access is denied." } }), { status: 403 }))) as unknown as typeof fetch;
  await assert.rejects(graphMailer(denied)({ via: "office365", tenantId: "t", clientId: "c", password: "x", from: "a@b.co", to: ["c@d.co"], subject: "s", text: "t" }), /Mail\.Send/);
});

test("an alert goes out when the reel voice isn't connected, since no reel is made without it", () => {
  assert.ok(!instantAlerts(snap({ voice: true })).some((a) => a.key === "voice-off"));
  assert.ok(!instantAlerts(snap()).some((a) => a.key === "voice-off"));
  const off = instantAlerts(snap({ voice: false })).find((a) => a.key === "voice-off");
  assert.match(off!.title, /voice over isn't connected/);
});
