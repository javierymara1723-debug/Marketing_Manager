import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryRepository } from "../src/db/repository.ts";
import { Studio } from "../src/domain/studio.ts";
import { Pipeline, planReel } from "../src/pipeline.ts";
import type { DraftRequest } from "../src/ai/drafts.ts";
import type { MediaItem } from "../src/domain/types.ts";
import type { ClipPlan } from "../src/integrations/renderer.ts";

function harness(over: { silentReelsOk?: boolean; reels?: ConstructorParameters<typeof Pipeline>[0]["reels"] } = { silentReelsOk: true }) {
  const repo = new MemoryRepository();
  const studio = new Studio(repo, () => new Date("2026-12-04T12:00:00Z"));
  const files = [
    { id: "v1", name: "ridge.mp4", mimeType: "video/mp4", size: 1000, createdTime: "" },
    { id: "p1", name: "shingles.jpg", mimeType: "image/jpeg", size: 1000, createdTime: "" },
    { id: "huge", name: "huge.mov", mimeType: "video/quicktime", size: 5 * 1024 ** 3, createdTime: "" },
  ];
  const plans: ClipPlan[] = [];
  const sent: any[] = [];
  const jobs = new Map<string, "queued" | "done">();
  let n = 0;
  const pipeline = new Pipeline({
    // These tests use the simple cut (no voice). Production never lets one out: see the "no voice over" test.
    ...over,
    studio, repo, folderId: "folder",
    drive: { listMedia: async () => files, download: async (id) => Buffer.from(id) },
    renderer: {
      upload: async (b) => ({ sourceId: `src_${b.toString()}_aaaaaaaaaaaa`, width: 1, height: 1, duration: b.toString() === "v1" ? 20 : 0, hasAudio: true, isImage: b.toString() !== "v1" }),
      frames: async () => [{ mediaType: "image/jpeg", base64: "x" }],
      submit: async (plan) => { plans.push(plan); const id = `job_${++n}_aaaaaaaaaaaaaaa`; jobs.set(id, "queued"); return id; },
      job: async (id) => ({ jobId: id, status: jobs.get(id)!, error: null, duration: 8, publicUrl: null }),
      publishRef: async (ref) => `https://video.marvaroofing.com/out/${ref.length}.mp4`,
    },
    judge: { judge: async ({ item }) => ({ keep: true, score: 85, description: `Clear shot: ${item.name}`, roofSystem: "shingles", reason: null, privacyConcern: false, bakedInEdits: false }) },
    writer: {
      write: async (r: DraftRequest) => ({ body: r.language === "es" ? "Las ventilas sacan el aire caliente. Pregunta por la ventilación." : "Ridge vents let hot air out. Ask about attic airflow.", topicTag: "Vents", sitePath: null, title: "" }),
      writeBatch: async () => {
        const pair = { en: "Ridge vents let hot air out. Ask about attic airflow.", es: "Las ventilas sacan el aire caliente. Pregunta por la ventilación." };
        return { tags: { en: "RoofVents", es: "VentilasDelTecho" }, link: "roof-ventilation-mcallen", body: { facebook: pair, google: pair, reel: pair }, titles: { en: "Do ridge vents cool your attic?", es: "¿Las ventilas enfrían tu ático?" },
          hooks: [{ text: "YOUR ATTIC RIGHT NOW:", say: "Walk in", textEs: "TU ÁTICO AHORITA:", sayEs: "Entra" }] };
      },
    },
    metricool: { createPost: async (p) => (sent.push(p), "mc_1"), getStatus: async () => "PENDING" },
  });
  return { repo, studio, pipeline, plans, sent, jobs };
}

test("intake registers each Drive file once and skips files over 1 GB", async () => {
  const h = harness();
  assert.equal(await h.pipeline.intake(), 2);
  assert.equal(await h.pipeline.intake(), 0);
});

test("end to end: Drive file -> selected -> reel + photo post -> approval -> Metricool draft", async () => {
  const h = harness();
  await h.pipeline.tick();
  const media = await h.repo.listMedia("selected");
  assert.equal(media.length, 2);
  const video = media.find((m) => m.kind === "video")!;
  const photo = media.find((m) => m.kind === "photo")!;
  assert.equal(video.duration, 20);

  const [reel] = await h.pipeline.createPosts({ mediaIds: [video.id], platforms: ["tiktok_video"], languages: ["es"], angle: null });
  assert.equal(reel!.status, "ready_for_review");
  assert.match(reel!.mediaRef!, /^job:/);
  assert.deepEqual(h.plans[0]!.clips, [{ sourceId: video.sourceId, start: 6, end: 14 }]);
  assert.equal(h.plans[0]!.captions[1]!.text, "Comenta TECHO para una inspección gratis");

  await assert.rejects(h.pipeline.approveAndSend(reel!.id, "george", null), /still rendering/);
  h.jobs.set(reel!.mediaRef!.slice(4), "done");
  const sent = await h.pipeline.approveAndSend(reel!.id, "george", null);
  assert.equal(sent.status, "scheduled");
  assert.match(sent.mediaUrl!, /^https:\/\/video\.marvaroofing\.com\/out\//);
  assert.equal(h.sent[0].draft, true);
  assert.deepEqual(h.sent[0].providers, [{ network: "tiktok" }]);

  const [fb] = await h.pipeline.createPosts({ mediaIds: [photo.id], platforms: ["facebook_post"], languages: ["en"], angle: null });
  assert.equal(fb!.mediaRef, `source:${photo.sourceId}`);
});

test("analysis cut off by a restart is marked failed", async () => {
  const h = harness();
  await h.pipeline.intake();
  const [m] = await h.repo.listMedia("new");
  await h.studio.startAnalysis(m!.id);
  await h.pipeline.failStuck(Date.parse("2026-12-04T13:00:00Z"));
  assert.equal((await h.repo.getMedia(m!.id))!.status, "failed");
});

test("reel plan: caps length, uses stills for photos, hook from the first sentence", () => {
  const mk = (kind: "photo" | "video", duration: number, i: number): MediaItem => ({
    id: `m${i}`, driveFileId: `d${i}`, name: "x", kind, mimeType: "", status: "selected", score: 90, description: "",
    roofSystem: null, rejectReason: null, sourceId: `s${i}`, duration, createdAt: "", updatedAt: "",
  });
  const media = [mk("video", 4, 1), ...Array.from({ length: 8 }, (_, i) => mk("video", 60, i + 2)), mk("photo", 0, 20)];
  const plan = planReel(media, "Hail bruises hide under granules. Ask for close-up photos.", "en");
  const total = plan.clips.reduce((s, c) => s + c.end - c.start, 0);
  assert.ok(total <= 45, String(total));
  assert.deepEqual(plan.clips[0], { sourceId: "s1", start: 0, end: 4 });
  assert.equal(plan.captions[0]!.text, "Hail bruises hide under granules.");
});

test("analysis stops at the daily cap", async () => {
  const { Pipeline } = await import("../src/pipeline.ts");
  let judged = 0;
  const items = Array.from({ length: 5 }, (_, i) => ({ id: String(i), createdAt: `2026-01-0${i + 1}T00:00:00Z` }));
  const p = new Pipeline({ repo: { listMedia: async () => items } } as any);
  (p as any).analyzeOne = async () => judged++;
  (p as any).d.analyzePerDay = 3;
  const day = new Date("2026-12-04T10:00:00Z");
  assert.equal(await p.analyzePending(2, day), 2);
  assert.equal(await p.analyzePending(2, day), 1);
  assert.equal(await p.analyzePending(2, day), 0);
  assert.equal(await p.analyzePending(2, new Date("2026-12-05T10:00:00Z")), 2);
  assert.equal(judged, 5);
});

test("guided flow: posts come back at once, get written in the background, and report render progress", async () => {
  const h = harness();
  await h.pipeline.tick();
  const video = (await h.repo.listMedia("selected")).find((m) => m.kind === "video")!;
  const posts = await h.pipeline.startPosts({ mediaIds: [video.id], platforms: ["tiktok_video", "facebook_reel"], languages: ["en", "es"], angle: null });
  assert.equal(posts.length, 4);
  assert.ok(posts.every((p) => p.status === "drafting"));
  await h.pipeline.background;
  const done = (await Promise.all(posts.map((p) => h.repo.getPost(p.id))))!;
  assert.ok(done.every((p) => p!.status === "ready_for_review" && p!.mediaRef));
  assert.equal((await h.pipeline.mediaState(done[0]!)).state, "rendering");
  h.jobs.set(done[0]!.mediaRef!.slice(4), "done");
  assert.equal((await h.pipeline.mediaState(done[0]!)).state, "done");
  assert.equal((await h.pipeline.thumb(video.id))!.toString("base64"), (await h.pipeline.thumb(video.id))!.toString("base64"));
});

test("one Claude call for the whole set (like Post Studio), and shared reels render once", async () => {
  const h = harness();
  await h.pipeline.tick();
  const video = (await h.repo.listMedia("selected")).find((m) => m.kind === "video")!;
  let calls = 0;
  const writer = (h.pipeline as any).d.writer;
  const orig = writer.write.bind(writer);
  writer.write = async (r: any) => (calls++, orig(r));
  const origB = writer.writeBatch.bind(writer);
  writer.writeBatch = async (r: any) => (calls++, origB(r));
  const posts = await h.pipeline.startPosts({ mediaIds: [video.id], platforms: ["tiktok_video", "facebook_reel", "youtube_short"], languages: ["en", "es"], angle: null });
  await h.pipeline.background;
  assert.equal(calls, 1);
  const p0 = (await h.repo.getPost(posts[0]!.id))!;
  assert.equal(p0.hook, "YOUR ATTIC RIGHT NOW:");
  assert.equal(h.plans[0]!.captions[0]!.text, "YOUR ATTIC RIGHT NOW:");
  const refs = new Set((await Promise.all(posts.map((p) => h.repo.getPost(p.id)))).map((p) => p!.mediaRef));
  assert.equal(refs.size, 2);
  assert.equal(h.plans.length, 2);
});

test("shared reels keep one render recipe and distinct website tags per platform", async () => {
  const h = harness();
  await h.pipeline.tick();
  const video = (await h.repo.listMedia("selected")).find((m) => m.kind === "video")!;
  const [fb, yt] = await h.pipeline.createPosts({
    mediaIds: [video.id], platforms: ["facebook_reel", "youtube_short"], languages: ["en"], angle: "Ventilation in summer",
  });
  assert.equal(fb!.mediaRef, yt!.mediaRef);
  assert.deepEqual(fb!.reelRecipe, {
    hookStyle: "other", durationSeconds: 8, cutCount: 0,
    openingShot: { mediaId: video.id, kind: "video", start: 6 }, musicTrack: null, voice: null,
    angle: "Ventilation in summer", language: "en", roofSystem: "shingles", postingSlot: null,
  });
  assert.deepEqual(fb!.reelRecipe, yt!.reelRecipe);
  assert.ok(fb!.text.includes(`_reel_${fb!.id}`));
  assert.ok(yt!.text.includes(`_reel_${yt!.id}`));
  h.jobs.set(fb!.mediaRef!.slice(4), "done");
  const sent = await h.pipeline.approveAndSend(fb!.id, "george", "2026-12-05T14:30:00.000Z");
  assert.equal(sent.status, "scheduled");
  assert.equal(sent.reelRecipe?.postingSlot, "08:30");
  assert.ok(h.sent[0].text.includes(`_reel_${fb!.id}`));
  assert.equal((await h.repo.getPost(yt!.id))?.reelRecipe?.postingSlot, null);
});

test("a reel with no voice over is never approved or sent to Metricool", async () => {
  const h = harness({});
  await h.pipeline.tick();
  const video = (await h.repo.listMedia("selected")).find((m) => m.kind === "video")!;
  const [fb, yt] = await h.pipeline.createPosts({ mediaIds: [video.id], platforms: ["facebook_reel", "youtube_short"], languages: ["en"], angle: null });
  assert.equal(fb!.reelRecipe?.voice, null, "the simple cut has no voice");
  h.jobs.set(fb!.mediaRef!.slice(4), "done");
  await assert.rejects(h.pipeline.approveAndSend(fb!.id, "george", "2026-12-05T14:30:00.000Z"), /no voice over/);
  assert.equal((await h.repo.getPost(fb!.id))!.status, "ready_for_review");
  // One approved before the rule existed is stopped at the door and listed with the reason.
  await h.studio.approve(yt!.id, "george", "2026-12-05T15:30:00.000Z");
  const held = await h.pipeline.send(yt!.id);
  assert.equal(held.status, "failed");
  assert.match(held.error ?? "", /no voice over/);
  assert.equal(h.sent.length, 0, "nothing reached Metricool");
});

test("a waiting reel that was made without a voice over is made again with the voice", async () => {
  let voiced = false, made = 0;
  const released: string[] = [];
  const h = harness({
    reels: {
      make: async (input) => {
        input.onRecipe?.({ hookStyle: "question", durationSeconds: 20, cutCount: 8, openingShot: null, musicTrack: "a.wav", voice: voiced ? "Chris" : null });
        return `job_reel${++made}_aaaaaaaaaaaa`;
      },
      release: async (job) => void released.push(job),
    },
  });
  await h.pipeline.tick();
  const video = (await h.repo.listMedia("selected")).find((m) => m.kind === "video")!;
  const [fb, yt] = await h.pipeline.createPosts({ mediaIds: [video.id], platforms: ["facebook_reel", "youtube_short"], languages: ["en"], angle: null });
  assert.equal(fb!.mediaRef, "job:job_reel1_aaaaaaaaaaaa");
  assert.equal(fb!.reelRecipe?.voice, null);
  voiced = true; // the voice is connected again
  await h.pipeline.tick();
  const [fb2, yt2] = [await h.repo.getPost(fb!.id), await h.repo.getPost(yt!.id)];
  assert.equal(fb2!.mediaRef, "job:job_reel2_aaaaaaaaaaaa");
  assert.equal(yt2!.mediaRef, fb2!.mediaRef, "both places share the one new reel");
  assert.equal(fb2!.reelRecipe?.voice, "Chris");
  assert.deepEqual([...new Set(released)], ["job_reel1_aaaaaaaaaaaa"], "the silent reel's footage is freed");
  assert.equal(made, 2);
  await h.pipeline.tick();
  assert.equal(made, 2, "a voiced reel is left alone");
});

test("reel rules change the cut: shorter clips, custom ending line", async () => {
  const { DEFAULT_REEL_RULES } = await import("../src/domain/reelRules.ts");
  const mk = (i: number): MediaItem => ({ id: `m${i}`, driveFileId: `d${i}`, name: "x", kind: "video", mimeType: "", status: "selected", score: 90, description: "", roofSystem: null, rejectReason: null, sourceId: `s${i}`, duration: 60, createdAt: "", updatedAt: "" });
  const plan = planReel([mk(1), mk(2)], "Hook here. More.", "en", { ...DEFAULT_REEL_RULES, clipSeconds: 5, ctaEn: "Call us today" });
  assert.equal(plan.clips[0]!.end - plan.clips[0]!.start, 5);
  assert.equal(plan.captions.at(-1)!.text, "Call us today");
});

test("Google Business link comes from the site page list; unknown pages fall back", async () => {
  const h = harness();
  await h.pipeline.tick();
  const photo = (await h.repo.listMedia("selected")).find((m) => m.kind === "photo")!;
  const [gbp] = await h.pipeline.startPosts({ mediaIds: [photo.id], platforms: ["gbp_post"], languages: ["en"], angle: null });
  await h.pipeline.background;
  const p = (await h.repo.getPost(gbp!.id))!;
  assert.equal(p.sitePath, "/roof-ventilation-mcallen/");
  assert.match(p.text, /https:\/\/marvaroofing\.com\/roof-ventilation-mcallen\/\?utm_source=google&utm_medium=organic&utm_campaign=gbp_post&utm_content=studio_en$/);
});

test("coming back from step 3: same clips keep reels that worked; changed clips remake every reel", async () => {
  const h = harness();
  await h.pipeline.tick();
  const [video, photo] = [...(await h.repo.listMedia("selected"))].sort((a) => (a.kind === "video" ? -1 : 1));
  const made: string[] = [];
  (h.pipeline as any).d.reels = {
    make: async (i: { language: string; media: { id: string }[] }) => {
      if (i.language === "es" && i.media.length === 1) throw new Error("Not enough fresh footage for this reel.");
      made.push(`${i.language}:${i.media.length}`);
      return `job_${made.length}_aaaaaaaaaaaaaaaaaa`;
    },
  };
  const posts = await h.pipeline.createPosts({ mediaIds: [video!.id], platforms: ["tiktok_video", "youtube_short"], languages: ["en", "es"], angle: null });
  assert.deepEqual(made, ["en:1"], "one shared English reel; Spanish failed");
  const failed = (await Promise.all(posts.map((p) => h.repo.getPost(p.id)))).filter((p) => p!.error);
  assert.equal(failed.length, 2);
  // Same pick: the English reel that worked is kept, nothing is remade.
  const same = await h.pipeline.continuePosts({ postIds: posts.map((p) => p.id), mediaIds: [video!.id], platforms: ["tiktok_video", "youtube_short"], languages: ["en"], angle: null });
  assert.deepEqual(made, ["en:1"]);
  assert.ok(same.every((p) => p.mediaRef));
  // More clips picked (George, Dec 8: "it didn't change anything"): both languages are made with them.
  const again = await h.pipeline.continuePosts({ postIds: posts.map((p) => p.id), mediaIds: [video!.id, photo!.id], platforms: ["tiktok_video", "youtube_short"], languages: ["en", "es"], angle: null });
  assert.deepEqual(made.sort(), ["en:1", "en:2", "es:2"], "English remade with the new clips, Spanish made once");
  assert.equal(again.length, 4);
  assert.ok(again.every((p) => p.mediaRef && !p.error && p.mediaIds.length === 2));
});

test("a finished reel can be redone with more clips; the posts sharing it all get the new one", async () => {
  const h = harness();
  await h.pipeline.tick();
  const [video, photo] = [...(await h.repo.listMedia("selected"))].sort((a) => (a.kind === "video" ? -1 : 1));
  const made: string[] = [];
  const released: string[] = [];
  (h.pipeline as any).d.reels = {
    make: async (i: { media: { id: string }[] }) => (made.push(String(i.media.length)), `job_${made.length}_aaaaaaaaaaaaaaaaaa`),
    release: async (j: string) => void released.push(j),
  };
  const posts = await h.pipeline.createPosts({ mediaIds: [video!.id], platforms: ["tiktok_video", "youtube_short"], languages: ["en"], angle: null });
  const ref = (await h.repo.getPost(posts[0]!.id))!.mediaRef;
  const again = await h.pipeline.continuePosts({ postIds: posts.map((p) => p.id), redoIds: posts.map((p) => p.id), mediaIds: [video!.id, photo!.id], platforms: ["tiktok_video", "youtube_short"], languages: ["en"], angle: null });
  assert.deepEqual(made, ["1", "2"], "made once, then once more with 2 clips");
  assert.deepEqual(released, [ref!.slice(4)]);
  assert.ok(again.every((p) => p.mediaRef === "job:job_2_aaaaaaaaaaaaaaaaaa" && p.mediaIds.length === 2));
});
