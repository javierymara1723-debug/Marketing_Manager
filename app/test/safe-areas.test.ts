// Safe areas (George's brief, Dec 22 2026). The two fixtures are real measurements: a branded reel rendered by
// renderer.py in each text position, read back from the drawn frames.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { MemoryRepository } from "../src/db/repository.ts";
import { DEFAULT_REEL_RULES, readReelRules } from "../src/domain/reelRules.ts";
import { checkLayout, defaultDestination, PROFILES, type Box, type LayoutItem, type ReelLayout } from "../src/domain/safeAreas.ts";
import { Studio } from "../src/domain/studio.ts";
import { Pipeline } from "../src/pipeline.ts";

const fixture = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/layout-${name}.json`, import.meta.url), "utf8")) as ReelLayout;
const item = (type: LayoutItem["type"], box: Box, over: Partial<LayoutItem> = {}): LayoutItem =>
  ({ id: `${type}-1`, type, text: "x", start: 0, end: 4, box, track: [[0, ...box]], ...over });
const { instagram_paid: paid, instagram_organic: organic, facebook_paid: fbPaid } = PROFILES;

test("a subtitle near the bottom is caught, and clears once it moves to the middle", () => {
  const low = item("caption", [0.2, 0.88, 0.8, 0.92]);
  for (const p of [paid, organic]) {
    const [found, ...rest] = checkLayout([low], p);
    assert.equal(rest.length, 0);
    assert.deepEqual(found!.zones, ["bottom"]);
    assert.match(found!.move, /^Move it up \d+% of the screen\.$/);
    assert.deepEqual(checkLayout([item("caption", [0.2, 0.55, 0.8, 0.6])], p), []);
  }
  // The advice is enough: moving by what it says clears the check.
  const [found] = checkLayout([low], paid);
  const up = Number(found!.move.match(/up (\d+)%/)![1]) / 100;
  assert.deepEqual(checkLayout([item("caption", [0.2, 0.88 - up, 0.8, 0.92 - up])], paid), []);
});

test("paid ads: a phone number at .72 and a logo at .97 get a strong warning; the organic drawing allows the first", () => {
  const phone = item("contact", [0.3, 0.7, 0.7, 0.74]), logo = item("logo", [0.9, 0.3, 0.99, 0.36]);
  for (const p of [paid, fbPaid]) {
    const found = checkLayout([phone, logo], p);
    assert.deepEqual(found.map((x) => [x.type, x.zones, x.severity]), [["contact", ["bottom"], "strong"], ["logo", ["right"], "strong"]]);
  }
  assert.deepEqual(checkLayout([phone], organic), []);
});

test("paid ads: a graphic above the head must stay under the top 14%; a torso graphic may not cross .65", () => {
  assert.deepEqual(checkLayout([item("hook", [0.2, 0.15, 0.8, 0.25])], paid), []);
  assert.deepEqual(checkLayout([item("hook", [0.2, 0.1, 0.8, 0.2])], paid)[0]!.zones, ["top"]);
  assert.deepEqual(checkLayout([item("hook", [0.2, 0.55, 0.8, 0.7])], paid)[0]!.zones, ["bottom"]);
  assert.match(checkLayout([item("hook", [0.2, 0.05, 0.8, 0.9])], paid)[0]!.move, /too big/);
});

test("a call to action that slides out of the safe area is caught at the moment it leaves", () => {
  const track: LayoutItem["track"] = [];
  for (let f = 0; f <= 60; f++) { const y = 0.5 + 0.2 * (f / 60); track.push([f / 30, 0.2, y, 0.8, y + 0.05]); }
  const [found] = checkLayout([item("contact", [0.2, 0.5, 0.8, 0.75], { track, end: 3 })], paid);
  // Its bottom edge passes .65 half way through the slide.
  assert.ok(Math.abs(found!.from - 1.03) < 0.05, String(found!.from));
  assert.equal(found!.to, 3);
  // In and out between two resting places that are both fine: still caught.
  const dip: LayoutItem["track"] = [[0, 0.2, 0.5, 0.8, 0.55], [1, 0.2, 0.62, 0.8, 0.67], [1.033, 0.2, 0.5, 0.8, 0.55]];
  assert.deepEqual(checkLayout([item("logo", [0, 0, 1, 1], { track: dip })], paid).map((x) => [x.from, x.to]), [[1, 1.033]]);
  // Off screen is not a problem.
  assert.deepEqual(checkLayout([item("logo", [0, 0, 1, 1], { track: [[0, null, null, null, null]] })], paid), []);
});

test("words over a marked roof detail are caught, for organic too, only while both show", () => {
  const words = item("caption", [0.2, 0.5, 0.8, 0.56]);
  const mark = { id: "d1", label: "Cracked shingle", box: [0.4, 0.48, 0.6, 0.6] as Box, start: 1, end: 3 };
  const [found] = checkLayout([words], organic, [mark]);
  assert.match(found!.message, /covers "Cracked shingle"/);
  assert.deepEqual([found!.from, found!.to], [1, 3]);
  assert.deepEqual(checkLayout([words], organic, [{ ...mark, start: 5, end: 6 }]), []);
  assert.equal(checkLayout([], paid, [{ ...mark, box: [0.4, 0.8, 0.6, 0.9] }])[0]!.type, "detail");
});

test("a roof-only reel with no words has nothing to fix", () => {
  for (const p of Object.values(PROFILES)) assert.deepEqual(checkLayout([], p), []);
});

test("measured reels: today's look breaks the ad area, the safe position clears all four places", () => {
  const today = fixture("approved"), safe = fixture("safe");
  assert.equal(today.textPosition, "approved");
  const kinds = new Set(checkLayout(today.items, paid).map((x) => x.type));
  for (const kind of ["caption", "logo", "signature", "hook"] as const) assert.ok(kinds.has(kind), kind);
  for (const p of Object.values(PROFILES)) assert.deepEqual(checkLayout(safe.items, p), [], p.id);
  assert.deepEqual(new Set(safe.items.map((x) => x.id)), new Set(today.items.map((x) => x.id)), "nothing disappeared");
});

test("Meta's numbers are never used for TikTok or Shorts", () => {
  assert.equal(defaultDestination("tiktok_video"), null);
  assert.equal(defaultDestination("youtube_short"), null);
  assert.equal(defaultDestination("instagram_reel"), "instagram_organic");
  assert.equal(defaultDestination("facebook_reel"), "facebook_organic");
});

// George's rule (AGENTS.md 1): how reels look changes only when he says so.
test("new reels keep the approved text position until George changes it", () => {
  assert.equal(DEFAULT_REEL_RULES.textPosition, "approved");
  assert.equal(readReelRules({ hookSeconds: 3 }).textPosition, "approved", "rules saved before the choice existed");
});

function harness(measured = true) {
  const repo = new MemoryRepository();
  const studio = new Studio(repo, () => new Date("2026-12-22T12:00:00Z"));
  const made: string[] = [], released: string[] = [];
  let measures = 0;
  const pipeline = new Pipeline({
    studio, repo, folderId: "folder",
    drive: { listMedia: async () => [{ id: "v1", name: "ridge.mp4", mimeType: "video/mp4", size: 1000, createdTime: "" }], download: async (id) => Buffer.from(id) },
    renderer: {
      upload: async () => ({ sourceId: "src_v1_aaaaaaaaaaaa", width: 1, height: 1, duration: 20, hasAudio: true, isImage: false }),
      frames: async () => [{ mediaType: "image/jpeg", base64: "x" }],
      submit: async () => assert.fail("branded reels only"),
      job: async (id) => ({ jobId: id, status: "done", error: null, duration: 20, publicUrl: null }),
      layout: async (id) => (measures++, measured ? fixture(made[Number(id.match(/\d+/)![0]) - 1]!) : null),
      publishRef: async () => "https://video.marvaroofing.com/out/x.mp4",
    },
    reels: {
      make: async (input) => {
        made.push(input.textPosition ?? "approved");
        input.onRecipe?.({ hookStyle: "question", durationSeconds: 20, cutCount: 8, openingShot: null, musicTrack: "a.wav", voice: "Chris" });
        return `job_reel${made.length}_aaaaaaaaaaaa`;
      },
      release: async (job) => void released.push(job),
    },
    judge: { judge: async () => ({ keep: true, score: 85, description: "Ridge vent", roofSystem: "shingles", reason: null, privacyConcern: false, bakedInEdits: false }) },
    writer: { write: async () => ({ body: "Ridge vents let hot air out. Ask about attic airflow.", topicTag: "Vents", sitePath: null, title: "" }) } as any,
    metricool: { createPost: async () => "mc_1", getStatus: async () => "PENDING" },
  });
  const reels = async () => {
    await pipeline.tick();
    const [v] = await repo.listMedia("selected");
    return pipeline.createPosts({ mediaIds: [v!.id], platforms: ["facebook_reel", "youtube_short"], languages: ["en"], angle: null });
  };
  return { repo, studio, pipeline, made, released, reels, measures: () => measures };
}

test("organic reels are never held up: approval doesn't even wait for the measurement", async () => {
  const h = harness();
  const [fb] = await h.reels();
  assert.ok((await h.pipeline.safeAreas(fb!.id)).destination === "facebook_organic");
  const before = h.measures();
  assert.equal((await h.pipeline.approve(fb!.id, "autopilot", null)).status, "approved");
  assert.equal(h.measures(), before);
});

test("a reel picked as an ad needs the words moved, or a written OK that stays on the record", async () => {
  const h = harness();
  const [fb] = await h.reels();
  const id = fb!.id;
  await assert.rejects(h.pipeline.reviewReel(id, { override: { reason: "Looks fine" } }, "george").then((v) => assert.equal(v.problems.facebook_organic!.length, 0)), Error);
  await h.pipeline.reviewReel(id, { destination: "facebook_paid" }, "george");
  await assert.rejects(h.pipeline.approve(id, "george", null), /outside the safe area for Facebook ad/);
  const ok = await h.pipeline.reviewReel(id, { override: { reason: "Boosting on Stories only" } }, "george");
  assert.equal(ok.override!.by, "george");
  assert.ok(ok.override!.problems.length > 0);
  // Another destination was not looked at, so the OK doesn't carry over.
  await h.pipeline.reviewReel(id, { destination: "instagram_paid" }, "george");
  await assert.rejects(h.pipeline.approve(id, "george", null), /Instagram ad/);
  await h.pipeline.reviewReel(id, { destination: "facebook_paid" }, "george");
  // Marking a detail can add a problem nobody has seen: OK it again.
  await h.pipeline.reviewReel(id, { marks: [{ id: "d", label: "Leak", box: [0.4, 0.66, 0.6, 0.7], start: 2, end: 6 }] }, "george");
  await assert.rejects(h.pipeline.approve(id, "george", null), /outside the safe area/);
  await h.pipeline.reviewReel(id, { override: { reason: "Boosting on Stories only" } }, "george");
  const done = await h.pipeline.approve(id, "george", null);
  assert.equal(done.status, "approved");
  assert.equal(done.reelReview!.override!.reason, "Boosting on Stories only");
  assert.ok((await h.repo.listEvents(id)).some((e) => e.actor === "george" && /OK'd for Facebook ad: Boosting/.test(e.note ?? "")));
  await assert.rejects(h.pipeline.reviewReel(id, { override: null }, "someone"), /before the post is approved/);
});

test("moving the words makes one new video for every post that shares it, frees the old footage, and clears the ad check", async () => {
  const h = harness();
  const [fb, yt] = await h.reels();
  await h.pipeline.reviewReel(fb!.id, { destination: "facebook_paid", marks: [{ id: "d", label: "Leak", box: [0.4, 0.3, 0.6, 0.4], start: 2, end: 6 }] }, "george");
  await h.pipeline.reviewReel(fb!.id, { override: { reason: "for now" } }, "george");
  const moved = await h.pipeline.moveReelText(fb!.id, "safe", "george");
  assert.deepEqual(h.made, ["approved", "safe"]);
  assert.equal(moved.length, 2);
  assert.equal(moved[0]!.mediaRef, moved[1]!.mediaRef);
  assert.notEqual(moved[0]!.mediaRef, yt!.mediaRef);
  assert.deepEqual(h.released, ["job_reel1_aaaaaaaaaaaa"]);
  const now = await h.pipeline.safeAreas(fb!.id);
  assert.equal(now.override, null, "an OK belongs to the video it was given for");
  assert.deepEqual(now.marks, [], "so do the marks");
  assert.equal(now.destination, "facebook_paid");
  assert.equal((await h.pipeline.approve(fb!.id, "george", null)).status, "approved");
});

test("a video that can't be measured is never called clear: an ad needs a person's OK", async () => {
  const h = harness(false);
  const [fb] = await h.reels();
  await h.pipeline.reviewReel(fb!.id, { destination: "instagram_paid" }, "george");
  await assert.rejects(h.pipeline.approve(fb!.id, "george", null), /couldn't measure/);
  const v = await h.pipeline.reviewReel(fb!.id, { override: { reason: "Watched it on my phone" } }, "george");
  assert.deepEqual(v.override!.problems, ["The positions could not be measured."]);
  assert.equal((await h.pipeline.approve(fb!.id, "george", null)).status, "approved");
});
