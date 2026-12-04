import { test } from "node:test";
import assert from "node:assert/strict";
import { YOUTUBE_TAGS, youtubeTagChars } from "../src/integrations/metricool.ts";
import { composePost, youtubeTitle } from "../src/domain/rules.ts";

test("youtube: the proven vidIQ tag set fits YouTube's 500-character limit", () => {
  assert.equal(YOUTUBE_TAGS.length, 32);
  assert.ok(youtubeTagChars(YOUTUBE_TAGS) <= 500, `got ${youtubeTagChars(YOUTUBE_TAGS)}`);
  assert.ok(YOUTUBE_TAGS.includes("Marva Roofing"));
});

test("tiktok: exactly 5 hashtags, brand and local tags first", () => {
  const text = composePost({ platform: "tiktok_video", language: "en", body: "Hail cracked these shingles.", topicTag: "HailDamage" });
  const tags = text.match(/#\w+/g) ?? [];
  assert.deepEqual(tags, ["#MarvaRoofing", "#RGV", "#956", "#RioGrandeValley", "#HailDamage"]);
});

test("youtube title: the AI search title wins over the hook", () => {
  const t = youtubeTitle("Body sentence here.", "HOOK TEXT:", "Is your roof ready for Texas heat?");
  assert.equal(t, "Is your roof ready for Texas heat? | Marva Roofing");
  assert.ok(t.length <= 60);
});
