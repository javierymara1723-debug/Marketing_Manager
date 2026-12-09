import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryRepository } from "../src/db/repository.ts";
import { Studio } from "../src/domain/studio.ts";
import { buildPayload, isTrialReel, MetricoolClient, MetricoolError, networksOf, sendApproved, trialLanguage, syncStatuses, toLocalDateTime, youtubeTitle } from "../src/integrations/metricool.ts";

const now = new Date("2026-12-04T12:00:00Z");

async function approvedPost(scheduledFor: string | null = null) {
  const repo = new MemoryRepository();
  const studio = new Studio(repo, () => now);
  const m = await studio.registerMedia({ driveFileId: "d", name: "v.mp4", mimeType: "video/mp4" });
  await studio.startAnalysis(m.id);
  await studio.finishAnalysis(m.id, { keep: true, score: 90, description: "Metal roof install", roofSystem: "metal", reason: null });
  const post = await studio.createPost({ mediaIds: [m.id], platform: "youtube_short", language: "en" });
  await studio.applyDraft(post.id, { body: "Metal roofs reflect Valley heat. Ask which panel gauge your roofer uses.", topicTag: "MetalRoof" });
  await studio.setMediaRef(post.id, "job:abcdefghijklmnop1234");
  await studio.approve(post.id, "george", scheduledFor);
  const publishMedia = async () => "https://video.marvaroofing.com/out/abc.mp4";
  const p = (await repo.getPost(post.id))!;
  p.mediaUrl = await publishMedia(); // what sendApproved does, for the payload tests
  return { repo, studio, publishMedia, post: p };
}

test("local time conversion uses Central time", () => {
  assert.equal(toLocalDateTime("2026-12-05T15:00:00Z"), "2026-12-05T09:00:00");
  assert.equal(toLocalDateTime("2026-07-05T15:00:00Z"), "2026-07-05T10:00:00");
});

test("payload: no approved time means a Metricool draft", async () => {
  const { post } = await approvedPost();
  const p = buildPayload(post, now) as any;
  assert.equal(p.draft, true);
  assert.equal(p.autoPublish, false);
  assert.deepEqual(p.providers, [{ network: "youtube" }]);
  assert.equal(p.youtubeData.title, "Metal roofs reflect Valley heat. | Marva Roofing");
  assert.equal(p.youtubeData.privacy, "private");
  assert.equal(p.youtubeData.madeForKids, false);
  assert.deepEqual(p.media, ["https://video.marvaroofing.com/out/abc.mp4"]);
});

test("payload: an approved time schedules it", async () => {
  const { post } = await approvedPost("2026-12-05T15:00:00Z");
  const p = buildPayload(post, now) as any;
  assert.equal(p.draft, false);
  assert.deepEqual(p.publicationDate, { dateTime: "2026-12-05T09:00:00", timezone: "America/Chicago" });
});

test("youtube titles stay under 60 characters and end with the brand", () => {
  const t = youtubeTitle("Valley hail can crack old shingles in ways you never see from the ground below.");
  assert.ok(t.length < 60, t);
  assert.match(t, /\| Marva Roofing$/);
  assert.doesNotMatch(youtubeTitle("Use <b>tags</b>"), /[<>]/);
});

test("client sends auth header and ids, and reads the new post id", async () => {
  const seen: { url: string; init: RequestInit }[] = [];
  const fake = (async (url: URL, init: RequestInit) => {
    seen.push({ url: String(url), init });
    return new Response(JSON.stringify({ data: { id: 777 } }), { status: 200 });
  }) as unknown as typeof fetch;
  const c = new MetricoolClient({ token: "tok", userId: "1", blogId: "2" }, fake);
  assert.equal(await c.createPost({ a: 1 }), "777");
  assert.equal(seen[0]!.url, "https://app.metricool.com/api/v2/scheduler/posts?userId=1&blogId=2");
  assert.equal((seen[0]!.init.headers as any)["X-Mc-Auth"], "tok");
});

test("send: success marks scheduled; a timeout marks failed with a warning to check Metricool", async () => {
  const a = await approvedPost();
  const ok = await sendApproved({ ...a, metricool: { createPost: async () => "55" }, now: () => now }, a.post.id);
  assert.equal(ok.status, "scheduled");
  assert.equal(ok.metricoolPostId, "55");

  const b = await approvedPost();
  const bad = await sendApproved({ ...b, metricool: { createPost: async () => { throw new MetricoolError("Could not reach Metricool: timeout", true); } } }, b.post.id);
  assert.equal(bad.status, "failed");
  assert.match(bad.error!, /Check Metricool's calendar/);
});

test("status sync records published posts", async () => {
  const a = await approvedPost();
  await sendApproved({ ...a, metricool: { createPost: async () => "55" } }, a.post.id);
  await syncStatuses({ ...a, metricool: { getStatus: async () => "PUBLISHED" } });
  assert.equal((await a.repo.getPost(a.post.id))!.status, "published");
});

test("Instagram: connected accounts are read from Metricool's brand, in either shape", () => {
  assert.deepEqual(networksOf({ id: 7510156, networksData: { facebookData: "1077", instagramData: "marvaroofing", gbpData: "accounts/1" } }), ["facebook", "instagram", "gmb"]);
  assert.deepEqual(networksOf({ id: 7510156, facebook: "1077", instagram: "", tiktok: "marvaroofing" }), ["facebook", "tiktok"]);
});

test("Instagram payloads: photo POST, reel REEL on the feed with the AI-voice label", async () => {
  const { studio } = await approvedPost();
  const m = await studio.registerMedia({ driveFileId: "p", name: "p.jpg", mimeType: "image/jpeg" });
  await studio.startAnalysis(m.id);
  await studio.finishAnalysis(m.id, { keep: true, score: 90, description: "Shingle roof", roofSystem: "shingles", reason: null });
  for (const [platform, ref, want] of [
    ["instagram_post", "source:abcdefghijklmnop", { type: "POST", isAiGenerated: false }],
    ["instagram_reel", "job:abcdefghijklmnop", { type: "REEL", showReelOnFeed: true, isAiGenerated: true }],
  ] as const) {
    let p = await studio.createPost({ mediaIds: [m.id], platform, language: "en" });
    p = await studio.applyDraft(p.id, { body: "Hail can crack shingles you can't see from the street. Ask for a close look after every storm.", topicTag: "HailDamage" });
    p = await studio.setMediaRef(p.id, ref);
    p.mediaUrl = "https://video.marvaroofing.com/out/x";
    const payload = buildPayload(p, now);
    assert.deepEqual(payload.providers, [{ network: "instagram" }]);
    assert.deepEqual(payload.instagramData, want);
    assert.match(String(payload.text), /Send us a DM for a free inspection\./);
    assert.match(String(payload.text), /#MarvaRoofing #RGV #956 #RioGrandeValley #HailDamage$/);
  }
});

test("Instagram Trial Reels: one language a day goes to non-followers first; drafts are never trials", async () => {
  assert.equal(trialLanguage("2026-12-09"), "en");
  assert.equal(trialLanguage("2026-12-10"), "es");
  const { post } = await approvedPost();
  const reel = (lang: "en" | "es", at: string | null) => ({ ...post, platform: "instagram_reel" as const, language: lang, scheduledFor: at });
  assert.equal(isTrialReel(reel("en", "2026-12-09T15:00:00Z")), true);
  assert.equal(isTrialReel(reel("es", "2026-12-09T16:30:00Z")), false);
  assert.equal(isTrialReel(reel("en", null)), false);
});

test("Instagram carousel: every picked photo goes, cropped for Instagram, each with alt text", async () => {
  const repo = new MemoryRepository();
  const studio = new Studio(repo, () => now);
  const ids: string[] = [];
  for (const [i, d] of ["New architectural shingles on a two-story home in McAllen", "Ridge vent installed along the peak", "Drip edge and synthetic underlayment at the eave of a home in Edinburg, seen up close before the new shingles go on top of it"].entries()) {
    const m = await studio.registerMedia({ driveFileId: `p${i}`, name: `p${i}.jpg`, mimeType: "image/jpeg" });
    await studio.startAnalysis(m.id);
    await studio.setMediaSource(m.id, `photosource${i}abcdefghij`, 0);
    await studio.finishAnalysis(m.id, { keep: true, score: 90, description: d, roofSystem: "shingles", reason: null });
    ids.push(m.id);
  }
  const sent: Record<string, any>[] = [];
  const published: string[] = [];
  for (const platform of ["instagram_post", "gbp_post"] as const) {
    let p = await studio.createPost({ mediaIds: ids, platform, language: "en" });
    p = await studio.applyDraft(p.id, { body: "A new shingle roof starts with the edges. Ask your roofer how they finish the eaves.", topicTag: "NewRoof" });
    await studio.setMediaRef(p.id, "source:photosource0abcdefghij");
    await studio.approve(p.id, "george", "2026-12-09T15:00:00Z");
    const done = await sendApproved({
      studio, repo, now: () => now,
      metricool: { createPost: async (x) => (sent.push(x), "9") },
      publishMedia: async (ref, plat) => (published.push(`${ref} ${plat}`), `https://video.marvaroofing.com/out/${ref.slice(7, 19)}.jpg`),
    }, p.id);
    assert.equal(done.status, "scheduled", done.error ?? "");
  }
  const [ig, gbp] = sent;
  assert.equal(ig!.media.length, 3);
  assert.ok(published.slice(0, 3).every((x) => x.endsWith("instagram_post")));
  assert.equal(ig!.mediaAltText[0], "New architectural shingles on a two-story home in McAllen");
  assert.ok(ig!.mediaAltText[2].length <= 100 && ig!.mediaAltText[2].endsWith("…"));
  // Google Business keeps one photo and no alt text.
  assert.equal(gbp!.media.length, 1);
  assert.equal(gbp!.mediaAltText, undefined);
});

test("reels get a cover frame after the intro, not the first frame; a refused cover never blocks the send", async () => {
  // George, Dec 9: TikTok covers came out blank white (the intro's first frame).
  const a = await approvedPost();
  await a.repo.setSetting("reel_kit", { intro: { seconds: 2.4 } });
  const sent: any[] = [];
  await sendApproved({ ...a, metricool: { createPost: async (p) => (sent.push(p), "55") }, now: () => now }, a.post.id);
  assert.equal(sent[0].videoCoverMilliseconds, 5400, "YouTube takes its cover from a later shot than TikTok");
  assert.equal((buildPayload(a.post, now) as any).videoCoverMilliseconds, undefined);
  // Metricool refuses the cover: sent again without it.
  const b = await approvedPost();
  const tries: any[] = [];
  const ok = await sendApproved({ ...b, metricool: { createPost: async (p) => {
    tries.push(p);
    if (tries.length === 1) throw new MetricoolError("Metricool said 400: VIDEO_THUMBNAIL_NOT_APPLICABLE", false);
    return "56";
  } }, now: () => now }, b.post.id);
  assert.equal(ok.status, "scheduled");
  assert.equal(tries.length, 2);
  assert.ok(tries[0].videoCoverMilliseconds && tries[1].videoCoverMilliseconds === undefined);
});
