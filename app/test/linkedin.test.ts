import { test } from "node:test";
import assert from "node:assert/strict";
import { checkPost, composePost, isBlocking } from "../src/domain/rules.ts";
import { checkPlatformMedia, checkPlatformText } from "../src/domain/platformRules.ts";
import { buildPayload } from "../src/integrations/metricool.ts";
import { enabledPlatforms } from "../src/web/app.ts";
import { batchPrompt, kindOf } from "../src/ai/drafts.ts";
import type { Post } from "../src/domain/types.ts";

const body =
  "Water still sitting on a flat roof two days after a rain isn't normal.\n\nIt adds weight, wears the membrane faster and finds every weak seam. Check that drains and scuppers are clear before hurricane season.";
const rules = (v: { rule: string }[]) => v.map((x) => x.rule);

test("LinkedIn: no links, phone and commercial ask, exactly 3 hashtags", () => {
  for (const language of ["en", "es"] as const) {
    const input = { platform: "linkedin_post" as const, language, body, topicTag: "FlatRoof" };
    const text = composePost(input);
    assert.doesNotMatch(text, /https?:|www\.|marvaroofing\.com/i, "LinkedIn cuts reach for outside links");
    assert.match(text, /956-217-9989/);
    assert.match(text, language === "en" ? /free commercial roof assessment/ : /evaluación gratis/);
    assert.equal(text.match(/#[\p{L}\p{N}_]+/gu)!.length, 3);
    assert.match(text, language === "en" ? /#CommercialRoofing #FlatRoof #RGV$/ : /#TechosComerciales #FlatRoof #RGV$/);
    assert.equal(isBlocking(checkPost({ ...input, text })), false, JSON.stringify(checkPost({ ...input, text })));
  }
});

test("LinkedIn: a topic tag that repeats a fixed one is swapped so there are still 3", () => {
  const text = composePost({ platform: "linkedin_post", language: "en", body, topicTag: "CommercialRoofing" });
  assert.match(text, /#CommercialRoofing #Roofing #RGV$/);
});

test("LinkedIn: links and engagement bait are blocked; photos only", () => {
  const withLink = `${body} Read more at https://marvaroofing.com/commercial-roofing-mcallen/`;
  assert.ok(rules(checkPlatformText("linkedin_post", withLink, withLink)).includes("no-links"));
  const bait = "Like and share if you agree this helps a friend who manages buildings.";
  assert.ok(rules(checkPlatformText("linkedin_post", bait, bait)).includes("engagement-bait"));
  assert.ok(rules(checkPlatformMedia("linkedin_post", { kind: "video" })).includes("needs-photo"));
});

test("LinkedIn: Metricool payload goes to the company page as a post with no link preview", () => {
  const text = composePost({ platform: "linkedin_post", language: "en", body, topicTag: "FlatRoof" });
  const post: Post = {
    id: "p1", mediaIds: ["m1"], platform: "linkedin_post", language: "en", status: "approved", body, topicTag: "FlatRoof",
    sitePath: null, hook: "", title: "", text, violations: [], mediaRef: "source:abc", mediaUrl: "https://video.marvaroofing.com/out/a.jpg",
    scheduledFor: "2026-12-10T17:00:00Z", approvedBy: "george", approvedAt: null, metricoolPostId: null, error: null,
    createdAt: "", updatedAt: "",
  };
  const p = buildPayload(post, new Date("2026-12-09T00:00:00Z")) as any;
  assert.deepEqual(p.providers, [{ network: "linkedin" }]);
  assert.deepEqual(p.linkedinData, { type: "post", previewIncluded: false });
  assert.equal(p.publicationDate.dateTime, "2026-12-10T11:00:00");
});

test("LinkedIn stays off until it is named in ENABLED_PLATFORMS (waits for George's OK)", () => {
  assert.ok(!enabledPlatforms("").includes("linkedin_post"));
  assert.ok(enabledPlatforms("facebook_post,linkedin_post").includes("linkedin_post"));
});

test("LinkedIn gets its own business-reader draft, never a homeowner caption", () => {
  assert.equal(kindOf("linkedin_post"), "linkedin");
  const prompt = batchPrompt({ kinds: ["linkedin"], languages: ["en"], mediaFacts: ["Flat roof with ponding water"], angle: null, guide: null, sitePages: ["/"] });
  assert.match(prompt, /- linkedin: LinkedIn post \(Marva's company page\)/);
  assert.match(prompt, /- facebook: leave both empty/);
});
