import { test } from "node:test";
import assert from "node:assert/strict";
import jpeg from "jpeg-js";
import { MemoryRepository } from "../src/db/repository.ts";
import { Studio } from "../src/domain/studio.ts";
import { Pipeline, FINGERPRINTS_KEY } from "../src/pipeline.ts";
import { distance, fingerprint } from "../src/domain/fingerprint.ts";
import { buildApp } from "../src/web/app.ts";
import { hashPassword, makeSession } from "../src/web/auth.ts";

// A test picture: a soft diagonal shade, plus a pattern that sets it apart from others.
function picture(seed: number, noise = 0, shift = 0): Buffer {
  const width = 160, height = 120, data = Buffer.alloc(width * height * 4);
  let r = seed * 9973;
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      r = (r * 1103515245 + 12345) & 0x7fffffff;
      const base = seed === 0 ? (x + y) : seed === 1 ? 255 - x * 1.5 : 128 + 100 * Math.sin(((x + shift) * seed) / 12) * Math.cos(y / 9);
      const v = Math.max(0, Math.min(255, base + ((r % 1000) / 1000 - 0.5) * noise));
      const i = (y * width + x) * 4;
      data[i] = data[i + 1] = data[i + 2] = v;
      data[i + 3] = 255;
    }
  return jpeg.encode({ width, height, data }, 80).data;
}

test("fingerprints: the same shot twice is close, different shots are far apart", () => {
  const a = fingerprint(picture(0)), a2 = fingerprint(picture(0, 20)), b = fingerprint(picture(1)), c = fingerprint(picture(3));
  assert.equal(a.length, 16);
  assert.ok(distance(a, a2) <= 10, `same ${distance(a, a2)}`);
  assert.ok(distance(a, b) > 10, `a-b ${distance(a, b)}`);
  assert.ok(distance(a, c) > 10, `a-c ${distance(a, c)}`);
});

function harness(names: string[]) {
  const repo = new MemoryRepository();
  const studio = new Studio(repo, () => new Date("2026-12-03T12:00:00Z"));
  const pics = new Map<string, Buffer>();
  const pipeline = new Pipeline({
    studio, repo, folderId: "f",
    drive: { listMedia: async () => names.map((name, i) => ({ id: `d${i}`, name, mimeType: "image/jpeg", size: 10, createdTime: "" })), download: async (id) => Buffer.from(id) },
    renderer: {
      upload: async (b) => ({ sourceId: `s_${b.length > 50 ? "up" : b.toString()}`, width: 1, height: 1, duration: 0, hasAudio: false, isImage: true }),
      // d0 and d1 are the same scene a moment apart (look-alikes, not copies); d2 is different.
      frames: async (sourceId) => [{ mediaType: "image/jpeg", base64: (pics.get(sourceId) ?? (sourceId === "s_d2" ? picture(1) : picture(3, 0, sourceId === "s_d1" ? 2 : 0))).toString("base64") }],
      submit: async () => "job",
      job: async (id) => ({ jobId: id, status: "done", error: null, duration: 1, publicUrl: null }),
      publishRef: async () => "",
    },
    judge: {
      judge: async ({ item }) => ({ keep: true, score: item.name.includes("best") ? 95 : 80, description: item.name, roofSystem: "shingles", reason: null, privacyConcern: false, bakedInEdits: false }),
    },
    writer: { write: async () => ({ body: "", topicTag: "", sitePath: null, title: "" }), writeBatch: async () => ({}) as never },
    metricool: { createPost: async () => "", getStatus: async () => "PENDING" },
  });
  return { repo, studio, pipeline };
}

test("step 1 shows one of each look-alike group, the best one, with a count", async () => {
  const h = harness(["roof.jpg", "roof best.jpg", "other.jpg"]);
  await h.pipeline.intake();
  await h.pipeline.analyzePending(10);
  assert.equal(await h.pipeline.fingerprintSome(), 3);
  assert.equal(await h.pipeline.fingerprintSome(), 0, "each file is fingerprinted once");
  const shown = await h.pipeline.pickable();
  assert.deepEqual(shown.map((m) => [m.name, m.similar]), [["roof best.jpg", 1], ["other.jpg", 0]]);
  assert.equal(Object.keys((await h.repo.getSetting(FINGERPRINTS_KEY)) as object).length, 3);
});

test("edited files are skipped: by export name at once, and by a second look for older picks", async () => {
  const h = harness(["CapCut_2024.mp4.jpg", "roof.jpg"]);
  await h.pipeline.intake();
  await h.pipeline.analyzePending(10);
  const capcut = (await h.repo.listMedia()).find((m) => m.name.startsWith("CapCut"))!;
  assert.equal(capcut.status, "rejected");
  assert.match(capcut.rejectReason!, /Already edited/);
  const legacy = await h.studio.registerMedia({ driveFileId: "previous", name: "Roof_CapCut.jpg", mimeType: "image/jpeg" });
  await h.studio.startAnalysis(legacy.id);
  await h.studio.finishAnalysis(legacy.id, { keep: true, score: 90, description: "Roof", roofSystem: "metal", reason: null });
  // The other two were picked before the edit rule (clock is Dec 3).
  assert.equal(await h.pipeline.recheckEdits(), 2);
  assert.equal(await h.pipeline.recheckEdits(), 0, "each file gets one second look");
  assert.equal((await h.repo.getMedia(legacy.id))!.status, "rejected");
  assert.equal((await h.repo.listMedia("selected")).length, 1);
});

test("'Don't use' keeps the reason with the file", async () => {
  const h = harness(["a.jpg"]);
  await h.pipeline.intake();
  await h.pipeline.analyzePending(10);
  const [m] = await h.repo.listMedia("selected");
  const out = await h.studio.overrideMedia(m!.id, false, "george", "Don't use: Has music");
  assert.equal(out.rejectReason, "Don't use: Has music");
  await h.pipeline.intake();
  assert.equal((await h.repo.getMedia(m!.id))!.status, "rejected", "Drive intake never brings it back");
});

test("uploads: checked like Drive files, and the same file twice is one item", async () => {
  const h = harness([]);
  const bytes = picture(0);
  const a = await h.pipeline.addUpload(bytes, "from phone.jpg", "image/jpeg");
  await h.pipeline.background;
  const done = (await h.repo.getMedia(a.id))!;
  assert.equal(done.status, "selected");
  assert.equal(done.sourceId, "s_up");
  assert.match(done.driveFileId, /^upload:/);
  const again = await h.pipeline.addUpload(bytes, "copy.jpg", "image/jpeg");
  assert.equal(again.id, a.id);
});

test("upload route takes a raw photo or video body", async () => {
  const repo = new MemoryRepository();
  const got: [number, string, string][] = [];
  const app = buildApp({
    studio: new Studio(repo), repo,
    pipeline: { addUpload: async (b: Buffer, name: string, mime: string) => (got.push([b.length, name, mime]), { id: "x" }) } as any,
    users: new Map([["george", hashPassword("correct horse battery")]]),
    preview: () => ({ url: "", headers: {} }), sessionSecret: "s".repeat(32), secureCookies: true, fetch: fetch,
  });
  const cookie = `ss2_session=${makeSession("george", "s".repeat(32))}`;
  const ok = await app.inject({ method: "POST", url: "/api/media/upload", headers: { cookie, "x-requested-with": "ss2", "content-type": "video/mp4", "x-file-name": encodeURIComponent("techo nuevo.mp4") }, payload: Buffer.alloc(3 << 20) });
  assert.equal(ok.statusCode, 200, ok.body);
  assert.deepEqual(got, [[3 << 20, "techo nuevo.mp4", "video/mp4"]]);
  const bad = await app.inject({ method: "POST", url: "/api/media/upload", headers: { cookie, "x-requested-with": "ss2", "content-type": "application/pdf" }, payload: Buffer.alloc(10) });
  assert.equal(bad.statusCode, 415);
  // Other routes keep the small JSON limit.
  const big = await app.inject({ method: "POST", url: "/api/media/m/override", headers: { cookie, "x-requested-with": "ss2", "content-type": "application/json" }, payload: JSON.stringify({ keep: false, reason: "x".repeat(2 << 20) }) });
  assert.equal(big.statusCode, 413);
});

test("finished EN/ES reels are skipped by name; raw clips are not", async () => {
  const { isEditedName } = await import("../src/ai/selection.ts");
  for (const n of ["Marva_IMG_8352_ES_2026-11-20.mp4", "W15_EN_v1_1080x1920.mp4", "W1-C2-ES_desde-temprano.mp4", "M05_EN.mp4", "CapCut_x.mp4"]) assert.ok(isEditedName(n), n);
  for (const n of ["Reels - 81.MOV", "IMG_3215.MOV", "roof tear off.mp4", "DJI_0042.MP4"]) assert.ok(!isEditedName(n), n);
});

test("videos are checked before photos, and the daily count is a setting", async () => {
  const repo = new MemoryRepository();
  const studio = new Studio(repo);
  const seen: string[] = [];
  const p = new Pipeline({
    studio, repo, folderId: "f",
    drive: { listMedia: async () => [
      { id: "p1", name: "a.jpg", mimeType: "image/jpeg", size: 1, createdTime: "" },
      { id: "v1", name: "b.mov", mimeType: "video/quicktime", size: 1, createdTime: "" },
      { id: "p2", name: "c.jpg", mimeType: "image/jpeg", size: 1, createdTime: "" }], download: async (id) => Buffer.from(id) },
    renderer: { upload: async (b) => (seen.push(b.toString()), { sourceId: `s${b}`, width: 1, height: 1, duration: 5, hasAudio: true, isImage: false }), frames: async () => [{ mediaType: "image/jpeg", base64: "x" }], submit: async () => "", job: async () => ({}) as never, publishRef: async () => "" },
    judge: { judge: async () => ({ keep: true, score: 80, description: "", roofSystem: "metal", reason: null, privacyConcern: false, bakedInEdits: false }) },
    writer: {} as never, metricool: {} as never, analyzePerDay: 1,
  });
  await p.intake();
  await p.analyzePending(5);
  assert.deepEqual(seen, ["v1"]);
  await repo.setSetting("analyze_per_day", 60);
  assert.equal(await p.perDay(), 60);
  await p.analyzePending(5);
  assert.equal(seen.length, 3);
});

test("files from a post that went out are Used and leave step 1", async () => {
  const h = harness(["a.jpg", "other.jpg"]);
  await h.pipeline.intake();
  await h.pipeline.analyzePending(10);
  const [a] = (await h.repo.listMedia("selected")).filter((m) => m.name === "a.jpg");
  const post = await h.studio.createPost({ mediaIds: [a!.id], platform: "facebook_post", language: "en" });
  assert.equal((await h.pipeline.pickable()).length, 2, "a draft does not use it up");
  await h.repo.updatePost({ ...post, status: "scheduled", approvedAt: "2026-12-04T15:00:00Z" }, post.status);
  const shown = await h.pipeline.pickable();
  assert.deepEqual(shown.map((m) => m.name), ["other.jpg"]);
  const lib = await h.pipeline.library();
  assert.equal(lib.media.find((m) => m.id === a!.id)!.usedAt, "2026-12-04T15:00:00Z");
});

test("bulk Don't use hides many files with one reason", async () => {
  const repo = new MemoryRepository();
  const studio = new Studio(repo);
  const ids: string[] = [];
  for (const n of ["a", "b", "c"]) {
    const m = await studio.registerMedia({ driveFileId: n, name: `${n}.jpg`, mimeType: "image/jpeg" });
    await studio.startAnalysis(m.id);
    await studio.finishAnalysis(m.id, { keep: true, score: 80, description: "", roofSystem: null, reason: null });
    ids.push(m.id);
  }
  await studio.overrideMedia(ids[2]!, false, "george");
  const app = buildApp({ studio, repo, pipeline: {} as any, users: new Map([["george", hashPassword("correct horse battery")]]),
    preview: () => ({ url: "", headers: {} }), sessionSecret: "s".repeat(32), secureCookies: true, fetch: fetch });
  const cookie = `ss2_session=${makeSession("george", "s".repeat(32))}`;
  const res = await app.inject({ method: "POST", url: "/api/media/bulk", headers: { cookie, "x-requested-with": "ss2" }, payload: { ids, keep: false, reason: "Don't use: Has music" } });
  assert.deepEqual(res.json(), { changed: 2, skipped: 1 });
  assert.equal((await repo.getMedia(ids[0]!))!.rejectReason, "Don't use: Has music");
});
