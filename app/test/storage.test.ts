import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryRepository } from "../src/db/repository.ts";
import { Studio } from "../src/domain/studio.ts";
import { Pipeline } from "../src/pipeline.ts";
import { planCleanup, type StorageReport } from "../src/domain/storage.ts";
import { EVICTED_KEY, Storage, STORAGE_LOG_KEY } from "../src/storage.ts";
import type { MediaItem, Post } from "../src/domain/types.ts";

const NOW = Date.parse("2026-12-10T22:00:00Z");
const DAY = 86_400_000;
const sec = (ms: number) => ms / 1000;
const GB = 1e9;

const media = (id: string, over: Partial<MediaItem> = {}): MediaItem => ({
  id, driveFileId: `drive_${id}`, name: `${id}.mp4`, kind: "video", mimeType: "video/mp4", status: "selected",
  score: 80, description: "roof", roofSystem: "metal", rejectReason: null, sourceId: `src_${id}_aaaaaaaaaaaa`, duration: 30,
  createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z", ...over,
});
const post = (id: string, over: Partial<Post>): Post => ({
  id, mediaIds: [], platform: "facebook_reel" as Post["platform"], language: "en", status: "scheduled", body: "", topicTag: "", sitePath: null, hook: "", title: "", text: "",
  violations: [], mediaRef: null, mediaUrl: null, scheduledFor: null, approvedBy: null, approvedAt: null, metricoolPostId: null, error: null,
  createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z", ...over,
});
const src = (id: string, bytes: number, usedDaysAgo: number, over: Partial<StorageReport["sources"][number]> = {}) =>
  ({ id, bytes, created: sec(NOW - 20 * DAY), used: sec(NOW - usedDaysAgo * DAY), isImage: false, isAudio: false, ...over });

function report(over: Partial<StorageReport> = {}): StorageReport {
  return { total: 200 * GB, used: 150 * GB, free: 50 * GB, percent: 75, dirs: { sources: 100 * GB }, sources: [], renders: [], ...over };
}

test("under the line nothing is deleted", () => {
  const plan = planCleanup({ report: report({ percent: 60, used: 120 * GB }), media: [], posts: [], settings: { limitPercent: 70 }, now: NOW });
  assert.equal(plan.needed, false);
  assert.deepEqual(plan.items, []);
});

test("cleanup order: posted copies, unused reels, skipped files, then oldest raw footage; never what's needed", () => {
  const m = [
    media("old"), media("newer"), media("recent"), media("inpost"), media("skipped", { status: "rejected" }),
    media("upload", { driveFileId: "upload:x" }), media("photo", { kind: "photo", mimeType: "image/jpeg" }),
  ];
  const posts = [
    post("p1", { mediaRef: "job:posted_job_aaaaaaaa", status: "published", scheduledFor: new Date(NOW - 10 * DAY).toISOString() }),
    post("p2", { mediaRef: "job:waiting_job_aaaaaaa", status: "scheduled", scheduledFor: new Date(NOW + DAY).toISOString(), mediaIds: [m[3]!.id] }),
  ];
  const r = report({
    sources: [
      src(m[0]!.sourceId!, 20 * GB, 30), src(m[1]!.sourceId!, 20 * GB, 10), src(m[2]!.sourceId!, 20 * GB, 1), src(m[3]!.sourceId!, 20 * GB, 30),
      src(m[4]!.sourceId!, 1 * GB, 40), src(m[5]!.sourceId!, 5 * GB, 40), src(m[6]!.sourceId!, 1 * GB, 40, { isImage: true }),
      src("voice_aaaaaaaaaaaaaaaa", 1 * GB, 40, { isAudio: true }), src("kit_logo_aaaaaaaaaaaa", 1 * GB, 40, { isImage: true }),
    ],
    renders: [
      { id: "posted_job_aaaaaaaa", bytes: 0.04 * GB, created: sec(NOW - 12 * DAY), status: "done", published: true, outBytes: 0.04 * GB },
      { id: "waiting_job_aaaaaaa", bytes: 0.04 * GB, created: sec(NOW - 2 * DAY), status: "done", published: true, outBytes: 0.04 * GB },
      { id: "orphan_job_aaaaaaaa", bytes: 0.04 * GB, created: sec(NOW - 5 * DAY), status: "done", published: false, outBytes: 0 },
      { id: "busy_job_aaaaaaaaaa", bytes: 0, created: sec(NOW - 5 * DAY), status: "queued", published: false, outBytes: 0 },
    ],
  });
  // 75% of 200 GB; down to 65% = free 20 GB.
  const plan = planCleanup({ report: r, media: m, posts, settings: { limitPercent: 70 }, now: NOW });
  assert.equal(plan.needed, true);
  assert.equal(plan.goal, 20 * GB);
  assert.deepEqual(plan.items.map((i) => i.kind), ["work_copy", "unused_render", "skipped_file", "raw_copy"]);
  assert.deepEqual(plan.outs, ["posted_job_aaaaaaaa"]);
  assert.deepEqual(plan.renders, ["orphan_job_aaaaaaaa"]);
  assert.deepEqual(plan.sources, [m[4]!.sourceId, m[0]!.sourceId]); // the oldest raw copy first, then it stops
  assert.equal(plan.short, false);
  // A posted reel itself stays unless its Drive copy is confirmed.
  const big = planCleanup({ report: { ...r, used: 190 * GB, percent: 95 }, media: m, posts, settings: { limitPercent: 70 }, now: NOW });
  assert.equal(big.short, true);
  assert.ok(!big.renders.includes("posted_job_aaaaaaaa"));
  for (const keep of [m[2]!, m[3]!, m[5]!, m[6]!]) assert.ok(!big.sources.includes(keep.sourceId!), keep.id);
  assert.ok(!big.sources.includes("voice_aaaaaaaaaaaaaaaa") && !big.sources.includes("kit_logo_aaaaaaaaaaaa"));
  const backed = planCleanup({ report: { ...r, used: 190 * GB, percent: 95 }, media: m, posts, settings: { limitPercent: 70 }, now: NOW, backedUp: new Set(["posted_job_aaaaaaaa"]) });
  assert.ok(backed.renders.includes("posted_job_aaaaaaaa"));
});

test("the cleanup records deleted footage, and a post brings it back from Drive before its reel is made", async () => {
  const repo = new MemoryRepository();
  const studio = new Studio(repo, () => new Date(NOW));
  const item = media("clip");
  await repo.insertMedia(item);
  await repo.setSetting("storage", { limitPercent: 70 });
  let uploads = 0;
  const deleted: string[][] = [];
  const storage = new Storage({
    repo, now: () => NOW,
    renderer: {
      storage: async () => report({ sources: [src(item.sourceId!, 30 * GB, 20)] }),
      deleteFiles: async (l) => { deleted.push(l.sources); return { ...l, kept: [], freed: 30 * GB, percent: 60 }; },
    },
  });
  await storage.run();
  assert.deepEqual(deleted, [[item.sourceId]]);
  assert.deepEqual(await repo.getSetting(EVICTED_KEY), { [item.sourceId!]: item.id });
  const [run] = (await repo.getSetting(STORAGE_LOG_KEY)) as { percentAfter: number; summary: string }[];
  assert.equal(run!.percentAfter, 60);
  assert.match(run!.summary, /raw Drive footage/);

  const framed: string[] = [];
  const pipeline = new Pipeline({
    studio, repo, folderId: "f",
    drive: { listMedia: async () => [], download: async (id) => Buffer.from(id) },
    renderer: {
      upload: async () => ({ sourceId: `src_back_${++uploads}_aaaaaaaa`, width: 1, height: 1, duration: 30, hasAudio: true, isImage: false }),
      frames: async (id) => (framed.push(id), [{ mediaType: "image/jpeg", base64: "x" }]),
      submit: async () => "job_x_aaaaaaaaaaaaaaaa",
      job: async (id) => ({ jobId: id, status: "done", error: null, duration: 8, publicUrl: null }),
      publishRef: async () => "https://x/out/1.mp4",
    },
    judge: { judge: async () => { throw new Error("no"); } },
    writer: { write: async () => { throw new Error("no"); } } as any,
    metricool: { createPost: async () => "mc", getStatus: async () => "PENDING" },
  });
  // Two posts at once: one upload.
  const [a, b] = await Promise.all([pipeline.live(item), pipeline.live(item)]);
  assert.equal(uploads, 1);
  assert.equal(a!.sourceId, "src_back_1_aaaaaaaa");
  assert.equal(b!.sourceId, a!.sourceId);
  assert.equal((await repo.getMedia(item.id))!.sourceId, "src_back_1_aaaaaaaa");
  assert.deepEqual(await repo.getSetting(EVICTED_KEY), {});
  // Already back: nothing more to do.
  assert.equal((await pipeline.live((await repo.getMedia(item.id))!)).sourceId, "src_back_1_aaaaaaaa");
  assert.equal(uploads, 1);
  // A thumbnail of a file not cached yet reads the restored copy.
  await pipeline.thumb(item.id);
  assert.deepEqual(framed, ["src_back_1_aaaaaaaa"]);
});

test("a file a waiting render needs stays recorded as present", async () => {
  const repo = new MemoryRepository();
  const item = media("busy");
  await repo.insertMedia(item);
  const storage = new Storage({
    repo, now: () => NOW,
    renderer: {
      storage: async () => report({ sources: [src(item.sourceId!, 30 * GB, 20)] }),
      deleteFiles: async () => ({ sources: [], renders: [], outs: [], kept: [item.sourceId!], freed: 0, percent: 75 }),
    },
  });
  await storage.run();
  assert.deepEqual(await repo.getSetting(EVICTED_KEY), {});
});

test("over the line with nothing safe to delete is noted once a day", async () => {
  const repo = new MemoryRepository();
  let t = NOW;
  const storage = new Storage({
    repo, now: () => t,
    renderer: { storage: async () => report({ percent: 90, used: 180 * GB }), deleteFiles: async () => { throw new Error("should not delete"); } },
  });
  await storage.run();
  t += 10 * 60e3;
  await storage.run();
  assert.equal(((await repo.getSetting(STORAGE_LOG_KEY)) as unknown[]).length, 1);
  t += DAY;
  await storage.run();
  assert.equal(((await repo.getSetting(STORAGE_LOG_KEY)) as unknown[]).length, 2);
});
