import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryRepository } from "../src/db/repository.ts";
import { Studio } from "../src/domain/studio.ts";
import { buildApp } from "../src/web/app.ts";
import { hashPassword, makeSession } from "../src/web/auth.ts";

async function setup() {
  const repo = new MemoryRepository();
  const studio = new Studio(repo);
  const sent: string[] = [];
  const pipeline = {
    send: async (id: string) => { sent.push(id); await studio.markSending(id); return studio.markScheduled(id, "mc-" + id.slice(0, 6)); },
  };
  const app = buildApp({
    studio, repo, pipeline: pipeline as any, users: new Map([["george", hashPassword("x")]]),
    preview: () => ({ url: "", headers: {} }), sessionSecret: "s".repeat(32), secureCookies: true,
  });
  const h = { cookie: `ss2_session=${makeSession("george", "s".repeat(32))}`, "x-requested-with": "ss2" };
  async function file(kind: "photo" | "video") {
    const m = await studio.registerMedia({ driveFileId: `d${Math.random()}`, name: kind === "video" ? "IMG_1.MOV" : "IMG_1.jpg", mimeType: kind === "video" ? "video/quicktime" : "image/jpeg" });
    await studio.startAnalysis(m.id);
    await studio.finishAnalysis(m.id, { keep: true, score: 80, description: "shingles", roofSystem: "shingles", reason: null });
    return m;
  }
  return { repo, studio, app, h, sent, file };
}

test("a Google Business post can't be made from a video: stopped when it's made, not at sending", async () => {
  const { studio, file } = await setup();
  const v = await file("video");
  await assert.rejects(studio.createPost({ mediaIds: [v.id], platform: "gbp_post", language: "en" }), /needs a photo/);
  const p = await file("photo");
  assert.ok(await studio.createPost({ mediaIds: [p.id], platform: "gbp_post", language: "en" }));
});

/** A post as the early Studio left it: approved with old rules (4 hashtags), then refused at sending. */
async function oldFailed(studio: Studio, repo: MemoryRepository, mediaId: string, platform: "youtube_short" | "tiktok_video" | "gbp_post", ref: string) {
  const post = await studio.createPost({ mediaIds: [mediaId], platform: platform === "gbp_post" ? "facebook_post" : platform, language: "en" });
  await studio.applyDraft(post.id, { body: "Our crew lays papel sintético before every shingle. Ask your roofer what goes under yours.", topicTag: "Roof" });
  const p = (await repo.getPost(post.id))!;
  p.platform = platform; // made before the photo-only check existed
  p.status = "failed";
  p.mediaRef = ref;
  p.approvedBy = "george";
  p.scheduledFor = new Date(Date.now() + 5 * 3600e3).toISOString();
  p.text = "Old text #MarvaRoofing #Roof #RGV #McAllen";
  p.error = "Not sent. Platform rules: needs exactly 6 hashtags, has 4.";
  await repo.updatePost(p, "ready_for_review");
  return p.id;
}

test("Fix and try again: old hashtag counts are rebuilt and sent; a Google post with a video says it can't be fixed", async () => {
  const { app, h, repo, studio, file, sent } = await setup();
  const v = await file("video");
  const yt = await oldFailed(studio, repo, v.id, "youtube_short", "job:reeljobreeljob0001");
  const tk = await oldFailed(studio, repo, v.id, "tiktok_video", "job:reeljobreeljob0001");
  const gbp = await oldFailed(studio, repo, v.id, "gbp_post", "job:reeljobreeljob0001");
  const r = await app.inject({ method: "POST", url: "/api/posts/retry", headers: h, payload: { postIds: [yt, tk, gbp] } });
  assert.equal(r.statusCode, 200);
  assert.equal(r.json().sent, 2);
  assert.deepEqual(sent, [yt, tk]);
  assert.equal((await repo.getPost(yt))!.text.match(/#[\p{L}\p{N}_]+/gu)!.length, 6);
  assert.equal((await repo.getPost(tk))!.text.match(/#[\p{L}\p{N}_]+/gu)!.length, 5);
  // The card now shows the real reason, not the old hashtag message.
  const g = (await repo.getPost(gbp))!;
  assert.equal(g.status, "failed");
  assert.match(g.error!, /can't be fixed: Google Business post needs a photo/);
});

test("Take it off the list: failed posts are never sent; sent ones can't be removed this way", async () => {
  const { app, h, repo, studio, file } = await setup();
  const v = await file("video");
  const a = await oldFailed(studio, repo, v.id, "gbp_post", "job:reeljobreeljob0002");
  const b = await oldFailed(studio, repo, v.id, "youtube_short", "job:reeljobreeljob0002");
  const sentOne = (await repo.getPost(b))!;
  sentOne.status = "scheduled";
  await repo.updatePost(sentOne, "failed");
  const r = await app.inject({ method: "POST", url: "/api/posts/remove", headers: h, payload: { postIds: [a, b] } });
  assert.deepEqual(r.json(), { removed: 1 });
  assert.equal((await repo.getPost(a))!.status, "rejected");
  assert.equal((await repo.getPost(b))!.status, "scheduled");
});
