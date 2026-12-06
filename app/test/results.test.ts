import { test } from "node:test";
import assert from "node:assert/strict";
import { facebookPosts, facebookReels, statDate, tiktokVideos, youtubeVideos, type StatRow } from "../src/integrations/metricoolStats.ts";
import { matchStats, summarize, timeOfDay } from "../src/domain/results.ts";
import { Performance } from "../src/performance.ts";
import { MemoryRepository } from "../src/db/repository.ts";
import type { Post } from "../src/domain/types.ts";

const AT = "2026-12-06T12:00:00.000Z";

test("Metricool dates: {dateTime, timezone}, local text, epoch seconds and ms", () => {
  assert.equal(statDate({ dateTime: "2026-12-05T11:31:38", timezone: "America/Chicago" }), "2026-12-05T17:31:00.000Z");
  assert.equal(statDate(1764955898), "2025-12-05T17:31:38.000Z");
  assert.equal(statDate(1764955898000), "2025-12-05T17:31:38.000Z");
  assert.equal(statDate("2026-12-05T17:31:38Z"), "2026-12-05T17:31:38.000Z");
  assert.equal(statDate(null), null);
});

test("each network's rows become one shape", () => {
  const fb = facebookReels({ data: [{ reelId: "r1", created: { dateTime: "2026-12-05T10:31:00", timezone: "America/Chicago" }, description: "Before a single shingle", blueReelsPlayCount: 44, postImpressionsUnique: 40, postVideoAvgTimeWatchedSeconds: 3.2, reelUrl: "https://fb/r1" }] }, AT);
  assert.equal(fb[0]!.views, 44);
  assert.equal(fb[0]!.avgWatchSeconds, 3.2);
  const posts = facebookPosts([{ postId: "p1", created: 1764955898000, text: "Hail", impressionsUnique: 120, videoViews: 0, linkclicks: 3, reactions: 2 }], AT);
  assert.equal(posts[0]!.views, 120, "a photo post counts people reached");
  assert.equal(posts[0]!.clicks, 3);
  const tt = tiktokVideos({ data: [{ videoId: "t1", createTime: "1764955898", viewCount: 300, averageTimeWatched: 5 }] }, AT);
  assert.equal(tt[0]!.network, "tiktok");
  assert.equal(tt[0]!.views, 300);
  const yt = youtubeVideos({ data: [{ videoId: "y1", publishedAt: { dateTime: "2026-12-05T10:31:00", timezone: "America/Chicago" }, title: "Hi | Marva Roofing", views: "17" }] }, AT);
  assert.equal(yt[0]!.views, 17);
  assert.deepEqual(facebookReels({ nothing: true }, AT), []);
});

function post(id: string, over: Partial<Post>): Post {
  return {
    id, mediaIds: [], platform: "facebook_reel", language: "en", status: "published", body: "", topicTag: "", sitePath: null, hook: "", title: "",
    text: "", violations: [], mediaRef: null, mediaUrl: null, scheduledFor: null, approvedBy: null, approvedAt: null, metricoolPostId: null,
    error: null, createdAt: AT, updatedAt: AT, ...over,
  };
}
function row(over: Partial<StatRow>): StatRow {
  return {
    network: "facebook", kind: "reel", networkId: "x", publishedAt: AT, text: "", url: null, views: 10, reach: null, likes: null,
    comments: null, shares: null, clicks: null, avgWatchSeconds: null, postId: null, fetchedAt: AT, ...over,
  };
}

test("published items link to the Studio post with the same words, platform and time", () => {
  const body = "Before a single shingle goes on, our crew nails synthetic underlayment over the decking.";
  const posts = [
    post("en", { body, scheduledFor: "2026-12-05T16:00:00.000Z" }),
    post("yt", { platform: "youtube_short", body, hook: "What goes under your shingles?", scheduledFor: "2026-12-05T16:00:00.000Z" }),
    post("old", { body: "Something else entirely about metal roofs and how they pop.", scheduledFor: "2026-12-05T16:00:00.000Z" }),
  ];
  const out = matchStats([
    row({ networkId: "r1", text: body + "\n\n#MarvaRoofing", publishedAt: "2026-12-05T16:06:00.000Z" }),
    row({ network: "youtube", kind: "video", networkId: "v1", text: "What goes under your shingles? | Marva Roofing", publishedAt: "2026-12-05T16:01:00.000Z" }),
    row({ networkId: "r2", text: body, publishedAt: "2026-12-07T16:00:00.000Z" }), // two days off: not the same post
    row({ networkId: "r3", text: "A post from another tool", publishedAt: "2026-12-05T16:00:00.000Z" }),
  ], posts);
  assert.deepEqual(out.map((r) => r.postId), ["en", "yt", null, null]);
});

test("findings name what to make more and less of, scored within each platform", () => {
  const now = Date.parse("2026-12-20T18:00:00Z");
  const day = (d: number, h = 16) => new Date(Date.UTC(2026, 11, d, h)).toISOString();
  const rows: StatRow[] = [];
  // Metal reels do 3x, shingle reels typical, flat ones poorly; Spanish beats English.
  for (let i = 0; i < 4; i++) {
    rows.push(row({ networkId: `m${i}`, text: "Metal roof panels going on", views: 300, publishedAt: day(1 + i) }));
    rows.push(row({ networkId: `s${i}`, text: "Shingle tear off today", views: 100, publishedAt: day(1 + i, 23) }));
    rows.push(row({ networkId: `f${i}`, text: "Flat TPO roof membrane", views: 30, publishedAt: day(5 + i) }));
    rows.push(row({ network: "tiktok", kind: "video", networkId: `t${i}`, text: "Techos de metal en el Valle", views: 1000, publishedAt: day(1 + i) }));
  }
  rows.push(row({ networkId: "new", text: "Metal roof brand new", views: 1, publishedAt: day(20) })); // too new to count
  const r = summarize({ rows, posts: [], media: [], now, days: 28 });
  assert.equal(r.matured, 16);
  assert.equal(r.groups.topic[0]!.label, "Metal");
  assert.ok(r.findings.some((f) => f.kind === "more" && /Metal/.test(f.text)), JSON.stringify(r.findings));
  assert.ok(r.findings.some((f) => f.kind === "less" && /Flat/.test(f.text)));
  assert.equal(r.networks.find((n) => n.label === "TikTok")!.typicalViews, 1000);
  assert.equal(r.top[0]!.text.startsWith("Metal") || r.top[0]!.text.startsWith("Techos"), true);
  assert.ok(r.volumeTest, "the 2 + 2 test is compared with the same number of days before it");
  assert.equal(r.volumeTest!.during.days, 14);
});

test("too few posts: says so instead of guessing", () => {
  const r = summarize({ rows: [row({ networkId: "a", publishedAt: "2026-12-01T16:00:00Z" })], posts: [], media: [], now: Date.parse("2026-12-06T18:00:00Z"), days: 28 });
  assert.equal(r.findings[0]!.kind, "info");
});

test("time of day buckets use Central time", () => {
  assert.equal(timeOfDay("2026-12-05T16:30:00Z"), "Morning (before noon)"); // 10:30 AM CT
  assert.equal(timeOfDay("2026-12-06T00:30:00Z"), "Evening (after 6 PM)"); // 6:30 PM CT
});

test("results are read from Metricool at most every 6 hours, keep their links, and report errors", async () => {
  const repo = new MemoryRepository();
  let now = Date.parse("2026-12-06T18:00:00Z");
  let calls = 0;
  const body = "Before a single shingle goes on, our crew nails synthetic underlayment over the decking.";
  await repo.insertPost(post("p1", { body, scheduledFor: "2026-12-05T16:00:00.000Z" }));
  const perf = new Performance({
    repo, now: () => now,
    metricool: { stats: async () => (calls++, { rows: [row({ networkId: "r1", text: body, publishedAt: "2026-12-05T16:03:00.000Z", views: 50 + calls })], errors: ["TikTok: Metricool 403"] }) },
  });
  assert.equal((await perf.collect())!.saved, 1);
  assert.equal(await perf.collect(), null, "not again within 6 hours");
  now += 7 * 3600e3;
  await perf.collect();
  const [saved] = await repo.listStats("2026-01-01");
  assert.equal(saved!.postId, "p1");
  assert.equal(saved!.views, 52, "the newest numbers replace the old ones");
  const view = await perf.view();
  assert.deepEqual(view.lastRun!.errors, ["TikTok: Metricool 403"]);
});
