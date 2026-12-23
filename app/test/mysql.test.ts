// Runs only when TEST_DB_NAME is set (a throwaway MariaDB database).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createPool, migrate, MysqlRepository } from "../src/db/mysql.ts";
import { reviewOf } from "../src/domain/safeArea.ts";
import { ConflictError, Studio } from "../src/domain/studio.ts";

const enabled = !!process.env.TEST_DB_NAME;
const pool = enabled
  ? createPool({ ...process.env, DB_NAME: process.env.TEST_DB_NAME, DB_USER: process.env.TEST_DB_USER, DB_PASSWORD: process.env.TEST_DB_PASSWORD })
  : null;
after(() => pool?.end());

test("MariaDB: migrate twice, full flow, history, and one sender wins", { skip: !enabled }, async () => {
  await pool!.query("DROP TABLE IF EXISTS ss2_events, ss2_posts, ss2_media");
  await migrate(pool!);
  await migrate(pool!);
  const repo = new MysqlRepository(pool!);
  const studio = new Studio(repo, () => new Date("2026-12-04T12:00:00Z"));
  const v = await studio.registerMedia({ driveFileId: "d1", name: "ridge.mp4", mimeType: "video/mp4" });
  assert.equal((await studio.registerMedia({ driveFileId: "d1", name: "x", mimeType: "video/mp4" })).id, v.id);
  await studio.startAnalysis(v.id);
  await studio.finishAnalysis(v.id, { keep: true, score: 91, description: "Ridge vent", roofSystem: "shingles", reason: null });
  const post = await studio.createPost({ mediaIds: [v.id], platform: "youtube_short", language: "es" });
  const drafted = await studio.applyDraft(post.id, { body: "Las ventilas de cumbrera sacan el aire caliente del ático.", topicTag: "ventilación" });
  assert.equal(drafted.status, "ready_for_review");
  const stored = await repo.getPost(post.id);
  assert.deepEqual(stored!.mediaIds, [v.id]);
  assert.match(stored!.text, /Comenta TECHO/);
  await studio.editPost(post.id, { body: "Las ventilas de cumbrera ayudan a tu techo a respirar.", topicTag: "ventilación" }, "george");
  await studio.setMediaRef(post.id, "job:abcdefghijklmnop1234", {
    angle: "Ventilación", language: "es", roofSystem: "shingles", postingSlot: null, hookStyle: "question",
    durationSeconds: 18, cutCount: 7, openingShot: { mediaId: v.id, kind: "video", start: 2 }, musicTrack: null, voice: "Francisco",
  });
  const review = reviewOf(null, "youtube_organic", "job:abcdefghijklmnop1234", "2026-12-04T12:00:00Z");
  await studio.setSafeArea(post.id, review, "george");
  assert.deepEqual((await repo.getPost(post.id))?.safeArea, review);
  await studio.approve(post.id, "george", "2026-12-05T15:15:00Z", 18.42);
  assert.deepEqual((await repo.getPost(post.id))?.reelRecipe, {
    angle: "Ventilación", language: "es", roofSystem: "shingles", postingSlot: "09:15", hookStyle: "question",
    durationSeconds: 18.42, cutCount: 7, openingShot: { mediaId: v.id, kind: "video", start: 2 }, musicTrack: null, voice: "Francisco",
  });
  const results = await Promise.allSettled([studio.markSending(post.id), studio.markSending(post.id)]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  assert.ok((results.find((r) => r.status === "rejected") as PromiseRejectedResult).reason instanceof ConflictError);
  await studio.markScheduled(post.id, "mc-1");
  const history = (await repo.listEvents(post.id)).map((e) => e.to);
  assert.deepEqual(history, ["drafting", "ready_for_review", "ready_for_review", "approved", "sending", "scheduled"]);
  assert.equal((await repo.listPosts("scheduled")).length, 1);
});
