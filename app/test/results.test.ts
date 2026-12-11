import { test } from "node:test";
import assert from "node:assert/strict";
import { facebookPosts, facebookReels, instagramPosts, instagramReels, statDate, statRequests, tiktokVideos, youtubeVideos, type StatRow } from "../src/integrations/metricoolStats.ts";
import { matchStats, REEL_LEAD_POINTS, summarize, timeOfDay } from "../src/domain/results.ts";
import { scoresFromGroups } from "../src/domain/autopilot.ts";
import { studioLink } from "../src/domain/leads.ts";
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
  const instagram = instagramReels({ data: [{ reelId: "i1", publishedAt: AT, views: 60, content: "Metal roof", averageWatchTime: 4.5, durationSeconds: 15, shares: 3 }] }, AT)[0]!;
  assert.equal(instagram.network, "instagram");
  assert.equal(instagram.views, 60);
  assert.equal(instagram.watchRatio, 0.3);
  assert.equal(instagram.shares, 3);
  assert.equal(instagramPosts([{ postId: "i2", publishedAt: AT, reach: 55 }], AT)[0]!.views, 55);
  const tt = tiktokVideos({ data: [
    { videoId: "t1", createTime: "1764955898", viewCount: 300, averageTimeWatched: 5, duration: 20 },
    { videoId: "t2", createTime: "1764955898", viewCount: 10, totalTimeWatched: 80, duration: 20 },
    { videoId: "t3", createTime: "1764955898", viewCount: 10, averageTimeWatched: "", duration: 20 },
  ] }, AT);
  assert.equal(tt[0]!.network, "tiktok");
  assert.equal(tt[0]!.views, 300);
  assert.equal(tt[0]!.watchRatio, 0.25);
  assert.equal(tt[1]!.watchRatio, 0.4, "total watch seconds can fill a missing average");
  assert.equal(tt[2]!.watchRatio, null);
  const routes = statRequests(AT, AT).map(({ path }) => path.split("?")[0]);
  assert.ok(routes.includes("/v2/analytics/reels/instagram"));
  assert.ok(routes.includes("/v2/analytics/posts/instagram"));
  assert.ok(routes.includes("/v2/analytics/posts/tiktok"));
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

test("tagged reel analytics reserve their exact post ahead of older fuzzy matches", () => {
  const exact = "6187fbef-ec75-4ecc-8cea-c85fe15fce8f";
  const wrong = "71ec3877-205b-4e57-afdf-2148ff5c5d9a";
  const words = "Before a single shingle goes on, the crew nails down its underlayment.";
  const posts = [post(exact, { body: words }), post(wrong, { body: words })];
  const tagged = studioLink("facebook", "shingles", exact);
  const out = matchStats([
    row({ networkId: "untagged", text: words, postId: exact }),
    row({ networkId: "tagged", text: `New caption ${tagged}`, postId: wrong }),
    row({ network: "instagram", kind: "reel", networkId: "other", text: tagged }),
  ], posts);
  assert.deepEqual(out.map((r) => r.postId), [wrong, exact, null]);

  const sameBody = [post("ig-post", { platform: "instagram_post", body: words }), post("ig-reel", { platform: "instagram_reel", body: words })];
  assert.deepEqual(matchStats([
    row({ network: "instagram", kind: "reel", text: words }),
    row({ network: "instagram", kind: "post", text: words }),
  ], sameBody).map((r) => r.postId), ["ig-reel", "ig-post"]);
});

test("watch share and actions can beat views, and an exact lead drives topic ranking", () => {
  const now = Date.parse("2026-12-15T18:00:00Z");
  const rows = [
    row({ networkId: "viral", text: "Metal roof panels", views: 1000, watchRatio: 0.1, shares: 0, comments: 0 }),
    row({ networkId: "watched", text: "Shingle tear off", views: 100, watchRatio: 0.7, shares: 4, comments: 2 }),
    row({ networkId: "usual", text: "Flat roof membrane", views: 100, watchRatio: 0.3, shares: 1, comments: 0 }),
  ];
  const result = summarize({ rows, posts: [], media: [], now, days: 28 });
  assert.equal(result.top[0]!.text, rows[1]!.text);

  const converted = post("conversion", { platform: "youtube_short", body: "A TPO roof before the rain" });
  const ranked = summarize({
    rows, posts: [converted], media: [], now, days: 28,
    leads: [{ postId: converted.id, at: "2026-12-09T16:00:00.000Z" }, { at: "2026-12-09T17:00:00.000Z" }],
  });
  assert.equal(ranked.leadReels.length, 1);
  assert.equal(ranked.leadReels[0]!.views, null);
  assert.equal(ranked.leadReels[0]!.leads, 1);
  assert.equal(ranked.top[0]!.text, converted.body);
  assert.equal(ranked.top[0]!.score, REEL_LEAD_POINTS);
  assert.equal(ranked.networks.some((n) => n.label === "YouTube Shorts"), false);
  assert.deepEqual(scoresFromGroups(ranked.groups.topic), { tpo: REEL_LEAD_POINTS });
});

test("a saved reel recipe supplies duration when Metricool only has watch seconds", () => {
  const withRecipe = post("recipe", { body: "A flat roof drained properly", reelRecipe: {
    hookStyle: "question", durationSeconds: 30, cutCount: 8, openingShot: null, musicTrack: null,
    voice: null, angle: "drainage", language: "en", roofSystem: "flat", postingSlot: null,
  } });
  const result = summarize({
    rows: [row({ avgWatchSeconds: 12, postId: withRecipe.id })], posts: [withRecipe], media: [],
    now: Date.parse("2026-12-15T18:00:00Z"), days: 28,
  });
  assert.equal(result.top[0]!.watchRatio, 0.4);
  assert.equal(result.top[0]!.leads, 0);
});

test("findings name what to make more and less of, scored within each platform", () => {
  const now = Date.parse("2026-12-20T18:00:00Z");
  const day = (d: number, h = 16) => new Date(Date.UTC(2026, 11, d, h)).toISOString();
  const rows: StatRow[] = [];
  // Metal reels do 3x, shingle reels typical, flat ones poorly; Spanish beats English.
  for (let i = 0; i < 4; i++) {
    rows.push(row({ networkId: `m${i}`, text: "Metal roof panels going on", views: 300, publishedAt: day(1 + i) }));
    rows.push(row({ networkId: `s${i}`, text: "Shingle tear off today", views: 100, publishedAt: day(1 + i, 23) }));
    rows.push(row({ networkId: `f${i}`, text: "Flat roof membrane", views: 30, publishedAt: day(5 + i) }));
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
    metricool: { stats: async () => (calls++, { rows: [row({ networkId: "r1", text: body, publishedAt: "2026-12-05T16:03:00.000Z", views: 50 + calls,
      avgWatchSeconds: calls === 1 ? 4 : null, watchRatio: calls === 1 ? 0.2 : null })], errors: ["TikTok: Metricool 403"] }) },
  });
  assert.equal((await perf.collect())!.saved, 1);
  assert.equal(await perf.collect(), null, "not again within 6 hours");
  now += 7 * 3600e3;
  await perf.collect();
  const [saved] = await repo.listStats("2026-01-01");
  assert.equal(saved!.postId, "p1");
  assert.equal(saved!.views, 52, "the newest numbers replace the old ones");
  assert.equal(saved!.watchRatio, 0.2, "a later refresh does not erase temporarily unavailable watch data");
  const view = await perf.view();
  assert.deepEqual(view.lastRun!.errors, ["TikTok: Metricool 403"]);
});
