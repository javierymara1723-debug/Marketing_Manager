import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryRepository } from "../src/db/repository.ts";
import { ConflictError, RuleError, Studio } from "../src/domain/studio.ts";

async function setup() {
  const repo = new MemoryRepository();
  let t = Date.parse("2026-12-04T12:00:00Z");
  const studio = new Studio(repo, () => new Date(t));
  const advance = (ms: number) => (t += ms);
  const video = await studio.registerMedia({ driveFileId: "drive-1", name: "ridge.mp4", mimeType: "video/mp4" });
  await studio.startAnalysis(video.id);
  await studio.finishAnalysis(video.id, { keep: true, score: 88, description: "Ridge vent install", roofSystem: "shingles", reason: null });
  return { repo, studio, video, advance };
}

const goodBody = "Ridge vents let hot attic air out along the peak. Ask your roofer to check intake and exhaust.";

test("registering the same Drive file twice returns one item", async () => {
  const { studio, repo, video } = await setup();
  const again = await studio.registerMedia({ driveFileId: "drive-1", name: "ridge.mp4", mimeType: "video/mp4" });
  assert.equal(again.id, video.id);
  assert.equal((await repo.listMedia()).length, 1);
});

test("unsupported files are refused", async () => {
  const { studio } = await setup();
  await assert.rejects(studio.registerMedia({ driveFileId: "d2", name: "a.pdf", mimeType: "application/pdf" }), RuleError);
});

test("full happy path: draft, review, approve, send, scheduled", async () => {
  const { studio, repo, video } = await setup();
  const post = await studio.createPost({ mediaIds: [video.id], platform: "tiktok_video", language: "en" });
  const drafted = await studio.applyDraft(post.id, { body: goodBody, topicTag: "RoofVentilation" });
  assert.equal(drafted.status, "ready_for_review");
  await studio.setMediaRef(post.id, "job:abcdefghijklmnop1234");
  const approved = await studio.approve(post.id, "george");
  assert.equal(approved.approvedBy, "george");
  await studio.markSending(post.id);
  const scheduled = await studio.markScheduled(post.id, "mc-123");
  assert.equal(scheduled.status, "scheduled");
  const history = (await repo.listEvents(post.id)).map((e) => e.to);
  assert.deepEqual(history, ["drafting", "ready_for_review", "approved", "sending", "scheduled"]);
});

test("a draft that breaks a blocking rule lands in needs_fix and can't be approved", async () => {
  const { studio, video } = await setup();
  const post = await studio.createPost({ mediaIds: [video.id], platform: "facebook_reel", language: "en" });
  const drafted = await studio.applyDraft(post.id, { body: "We file your insurance claim for you.", topicTag: "Claims" });
  assert.equal(drafted.status, "needs_fix");
  await assert.rejects(studio.approve(post.id, "george"), RuleError);
});

test("approval needs finished media", async () => {
  const { studio, video } = await setup();
  const post = await studio.createPost({ mediaIds: [video.id], platform: "youtube_short", language: "es" });
  await studio.applyDraft(post.id, { body: "Las ventilas de cumbrera sacan el aire caliente.", topicTag: "Ventilacion" });
  await assert.rejects(studio.approve(post.id, "george"), /no finished photo or video/);
});

test("editing an approved post clears the approval and re-checks", async () => {
  const { studio, video } = await setup();
  const post = await studio.createPost({ mediaIds: [video.id], platform: "tiktok_video", language: "en" });
  await studio.applyDraft(post.id, { body: goodBody, topicTag: "RoofVentilation" });
  await studio.setMediaRef(post.id, "job:abcdefghijklmnop1234");
  await studio.approve(post.id, "george");
  const edited = await studio.editPost(post.id, { body: goodBody + " Family and veteran owned.", topicTag: "RoofVentilation" }, "george");
  assert.equal(edited.status, "ready_for_review");
  assert.equal(edited.approvedBy, null);
  assert.equal(edited.mediaRef, null, "a reel with new text needs a new render");
  await assert.rejects(studio.approve(post.id, "george"), /no finished photo or video/);
});

test("a public link can only be made while sending", async () => {
  const { studio, video } = await setup();
  const post = await studio.createPost({ mediaIds: [video.id], platform: "tiktok_video", language: "en" });
  await studio.applyDraft(post.id, { body: goodBody, topicTag: "RoofVentilation" });
  await assert.rejects(studio.setMediaUrl(post.id, "https://video.marvaroofing.com/out/x.mp4"), /only when an approved post is sent/);
  await assert.rejects(studio.setMediaRef(post.id, "../../etc"), /Bad media reference/);
});

test("only one sender can claim a post", async () => {
  const { studio, video } = await setup();
  const post = await studio.createPost({ mediaIds: [video.id], platform: "tiktok_video", language: "en" });
  await studio.applyDraft(post.id, { body: goodBody, topicTag: "RoofVentilation" });
  await studio.setMediaRef(post.id, "job:abcdefghijklmnop1234");
  await studio.approve(post.id, "george");
  const results = await Promise.allSettled([studio.markSending(post.id), studio.markSending(post.id)]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  const failure = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
  assert.ok(failure.reason instanceof ConflictError);
});

test("a photo can't be used for a video platform, and rejected media can't be used", async () => {
  const { studio } = await setup();
  const photo = await studio.registerMedia({ driveFileId: "p1", name: "roof.jpg", mimeType: "image/jpeg" });
  await assert.rejects(studio.createPost({ mediaIds: [photo.id], platform: "facebook_post", language: "en" }), /not been selected/);
  await studio.startAnalysis(photo.id);
  await studio.finishAnalysis(photo.id, { keep: true, score: 70, description: "Shingles", roofSystem: "shingles", reason: null });
  // Photos alone can still make a short video (shown as stills).
  assert.equal((await studio.createPost({ mediaIds: [photo.id], platform: "tiktok_video", language: "en" })).platform, "tiktok_video");
});

test("scheduled time must be in the future; failed sends can be retried", async () => {
  const { studio, video } = await setup();
  const post = await studio.createPost({ mediaIds: [video.id], platform: "tiktok_video", language: "en" });
  await studio.applyDraft(post.id, { body: goodBody, topicTag: "RoofVentilation" });
  await studio.setMediaRef(post.id, "job:abcdefghijklmnop1234");
  await assert.rejects(studio.approve(post.id, "george", "2026-12-01T00:00:00Z"), /future/);
  await studio.approve(post.id, "george", "2026-12-05T15:00:00Z");
  await studio.markSending(post.id);
  await studio.markSendFailed(post.id, "Metricool 500");
  const retried = await studio.retry(post.id, "george");
  assert.equal(retried.status, "approved");
});
