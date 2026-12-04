import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryRepository } from "../src/db/repository.ts";
import { Studio } from "../src/domain/studio.ts";
import { Pipeline, planReel } from "../src/pipeline.ts";
import type { DraftRequest } from "../src/ai/drafts.ts";
import type { MediaItem } from "../src/domain/types.ts";
import type { ClipPlan } from "../src/integrations/renderer.ts";

function harness() {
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
    studio, repo, folderId: "folder",
    drive: { listMedia: async () => files, download: async (id) => Buffer.from(id) },
    renderer: {
      upload: async (b) => ({ sourceId: `src_${b.toString()}_aaaaaaaaaaaa`, width: 1, height: 1, duration: b.toString() === "v1" ? 20 : 0, hasAudio: true, isImage: b.toString() !== "v1" }),
      frames: async () => [{ mediaType: "image/jpeg", base64: "x" }],
      submit: async (plan) => { plans.push(plan); const id = `job_${++n}_aaaaaaaaaaaaaaa`; jobs.set(id, "queued"); return id; },
      job: async (id) => ({ jobId: id, status: jobs.get(id)!, error: null, duration: 8, publicUrl: null }),
      publishRef: async (ref) => `https://video.marvaroofing.com/out/${ref.length}.mp4`,
    },
    judge: { judge: async ({ item }) => ({ keep: true, score: 85, description: `Clear shot: ${item.name}`, roofSystem: "shingles", reason: null, privacyConcern: false }) },
    writer: { write: async (r: DraftRequest) => ({ body: r.language === "es" ? "Las ventilas sacan el aire caliente. Pregunta por la ventilación." : "Ridge vents let hot air out. Ask about attic airflow.", topicTag: "Vents", sitePath: null }) },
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
