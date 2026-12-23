import { test } from "node:test";
import assert from "node:assert/strict";
import { checkPost, composePost, isBlocking, type Platform } from "../src/domain/rules.ts";
import { checkPlatformMedia, checkPlatformText, PLATFORM_RULES } from "../src/domain/platformRules.ts";
import { buildPayload } from "../src/integrations/metricool.ts";
import type { Post } from "../src/domain/types.ts";

const rules = (v: { rule: string }[]) => v.map((x) => x.rule);
const body = "Hail in the Valley can bruise shingles without breaking them. Ask your roofer to show you photos of each spot.";

test("every platform's composed post passes its own rules", () => {
  for (const platform of Object.keys(PLATFORM_RULES) as Platform[])
    for (const language of ["en", "es"] as const) {
      const input = { platform, language, body, topicTag: "HailDamage", sitePath: "/hail-damage-repair-mcallen/" };
      const text = composePost(input);
      const v = checkPost({ ...input, text });
      assert.equal(isBlocking(v), false, `${platform}/${language}: ${JSON.stringify(v)}`);
      assert.ok(text.length <= PLATFORM_RULES[platform].maxChars || PLATFORM_RULES[platform].maxChars === 0);
    }
});

test("Google Business: page link alone on the last line, no phone, no hashtags, no emoji", () => {
  const input = { platform: "gbp_post" as const, language: "en" as const, body, topicTag: "Hail", sitePath: "/hail-damage-repair-mcallen/" };
  const text = composePost(input);
  assert.match(text, /\nhttps:\/\/marvaroofing\.com\/hail-damage-repair-mcallen\/\?utm_source=google&utm_medium=organic&utm_campaign=gbp_post&utm_content=studio_en$/);
  assert.doesNotMatch(text, /956-217-9989|#/);
  // A link anywhere but the last line gets no Learn more button (seen on live posts), so it's blocked.
  const moved = `${body}\n\nhttps://marvaroofing.com/hail-damage-repair-mcallen/\n\nMarva Roofing`;
  assert.ok(rules(checkPlatformText("gbp_post", moved, body)).includes("gbp-learn-more"));
  assert.ok(rules(checkPlatformText("gbp_post", `${body} Call 956-217-9989.\n\nhttps://marvaroofing.com/`, body)).includes("no-phone"));
  assert.ok(rules(checkPlatformText("gbp_post", `${body} 🏠\n\nhttps://marvaroofing.com/`, body)).includes("no-emoji"));
});

test("TikTok text is one line (its API drops line breaks) and keeps Comment ROOF", () => {
  const text = composePost({ platform: "tiktok_video", language: "en", body, topicTag: "Hail" });
  assert.doesNotMatch(text, /\n/);
  assert.match(text, /Comment ROOF/);
});

test("YouTube description follows the Shorts finishing rules", () => {
  const text = composePost({ platform: "youtube_short", language: "es", body, topicTag: "Granizo" });
  assert.match(text, /📞 Llama a Marva Roofing: 956-217-9989\nhttps:\/\/marvaroofing\.com\/\?utm_source=youtube&utm_medium=social&utm_campaign=studio_\w+\nEl techero de confianza del Valle/);
  assert.match(text, /#Shorts #MarvaRoofing #Granizo #RGV #956 #McAllen$/);
});

test("blocks engagement bait, extra hashtags, outside links and Instagram's 6th hashtag", () => {
  assert.ok(rules(checkPlatformText("facebook_post", "Share this if you love your roof!", "Share this if you love your roof!")).includes("engagement-bait"));
  assert.ok(rules(checkPlatformText("facebook_post", "Tip. #a #b #c #d #e #f", "Tip.")).includes("hashtag-limit"));
  assert.ok(rules(checkPlatformText("tiktok_video", "Tip. https://example.com #a #b #c #d", "Tip.")).includes("outside-link"));
  assert.ok(rules(checkPlatformText("instagram_reel", "Tip. #a #b #c #d #e #f", "Tip.")).includes("hashtag-limit"));
});

test("media rules: Google Business takes photos only; Stories cap videos at 60 s", () => {
  assert.ok(rules(checkPlatformMedia("gbp_post", { kind: "video" })).includes("needs-photo"));
  assert.ok(rules(checkPlatformMedia("facebook_story", { kind: "video", seconds: 75 })).includes("video-length"));
  assert.equal(checkPlatformMedia("facebook_reel", { kind: "video", seconds: 45 }).length, 0);
});

function post(platform: Platform, over: Partial<Post> = {}): Post {
  const input = { platform, language: "en" as const, body, topicTag: "Hail", sitePath: "/hail-damage-repair-mcallen/" };
  return {
    id: "p", mediaIds: [], platform, language: "en", status: "sending", body, topicTag: "Hail",
    sitePath: input.sitePath, hook: "", title: "", text: composePost(input), violations: [],
    mediaRef: platform === "gbp_post" || platform === "facebook_post" ? "source:abcdefghijklmnop1234" : "job:abcdefghijklmnop1234",
    mediaUrl: "https://video.marvaroofing.com/out/a.mp4", scheduledFor: null, approvedBy: "george", approvedAt: "x",
    metricoolPostId: null, error: null, createdAt: "x", updatedAt: "x", ...over,
  };
}

test("Metricool payloads carry each platform's required fields", () => {
  const now = new Date("2026-12-04T12:00:00Z");
  const gbp = buildPayload(post("gbp_post"), now) as any;
  assert.deepEqual(gbp.providers, [{ network: "gmb" }]);
  assert.deepEqual(gbp.gmbData, { type: "publication" });
  const tt = buildPayload(post("tiktok_video"), now) as any;
  assert.equal(tt.tiktokData.commercialContentOwnBrand, true);
  assert.equal(tt.tiktokData.isAigc, true);
  const fb = buildPayload(post("facebook_reel"), now) as any;
  assert.equal(fb.facebookData.type, "REEL");
  assert.ok(fb.facebookData.title.length <= 100);
});

test("the payload refuses a post that breaks a platform rule, even if it was stored earlier", () => {
  const now = new Date();
  assert.throws(() => buildPayload(post("gbp_post", { mediaRef: "job:abcdefghijklmnop1234" }), now), /needs a photo/);
  assert.throws(() => buildPayload(post("gbp_post", { text: `${body} Call 956-217-9989.\n\nhttps://marvaroofing.com/` }), now), /phone/);
});

import { MemoryRepository } from "../src/db/repository.ts";
import { Studio } from "../src/domain/studio.ts";

async function readyPost(studio: Studio, platform: Platform, text = body) {
  const m = await studio.registerMedia({ driveFileId: `d${Math.random()}`, name: "v.mp4", mimeType: "video/mp4" });
  await studio.startAnalysis(m.id);
  await studio.finishAnalysis(m.id, { keep: true, score: 90, description: "Shingle roof", roofSystem: "shingle", reason: null });
  const p = await studio.createPost({ mediaIds: [m.id], platform, language: "en" });
  await studio.applyDraft(p.id, { body: text, topicTag: "Hail" });
  await studio.setMediaRef(p.id, "job:abcdefghijklmnop1234");
  return p.id;
}

test("approval refuses a reused caption, too many posts in a day, and TikTok posts under 5 minutes apart", async () => {
  const now = new Date("2026-12-04T12:00:00Z");
  const studio = new Studio(new MemoryRepository(), () => now);
  await studio.approve(await readyPost(studio, "facebook_reel"), "george", null);
  await assert.rejects(studio.approve(await readyPost(studio, "facebook_reel"), "george", null), /already used/);

  await studio.approve(await readyPost(studio, "tiktok_video", "One tip."), "george", "2026-12-05T15:00:00Z");
  await assert.rejects(studio.approve(await readyPost(studio, "tiktok_video", "Two tip."), "george", "2026-12-05T15:03:00Z"), /5 minutes/);
  for (let i = 0; i < 11; i++)
    await studio.approve(await readyPost(studio, "tiktok_video", `Tip number ${i}.`), "george", new Date(Date.parse("2026-12-05T16:00:00Z") + i * 3600e3).toISOString());
  await assert.rejects(studio.approve(await readyPost(studio, "tiktok_video", "Too many."), "george", "2026-12-06T03:30:00Z"), /daily limit/);
});

test("a video over the platform's length is refused at approval and again before sending", async () => {
  const studio = new Studio(new MemoryRepository());
  const p = await readyPost(studio, "facebook_reel");
  await assert.rejects(studio.approve(p, "george", null, 95), /takes videos from 3 to 90 seconds/);
  assert.equal((await studio.approve(p, "george", null, 60)).status, "approved");
  const recipe = { durationSeconds: 95 } as Post["reelRecipe"];
  assert.throws(() => buildPayload(post("facebook_reel", { reelRecipe: recipe }), new Date()), /3 to 90 seconds/);
  buildPayload(post("tiktok_video", { reelRecipe: recipe }), new Date());
});
