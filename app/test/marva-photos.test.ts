import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { MemoryRepository } from "../src/db/repository.ts";
import { Studio } from "../src/domain/studio.ts";
import { Pipeline } from "../src/pipeline.ts";
import { inferRoofSystem } from "../src/ai/selection.ts";
import {
  CRM_PHOTO_JOBS_URL, CRM_PHOTO_MEDIA_URL, MARVA_PHOTOS_FOLDER, MarvaPhotosClient, photosJobFiles, withMarvaPhotos, type MarvaPhotosJob,
} from "../src/integrations/marvaPhotos.ts";

// Marva Photos jobs as a second source next to the Drive inbox (George, Dec 14, 2026: the Studio pulls them, and
// autopilot may use them after the usual checks). The office shares a job in Photos only with the homeowner's OK.
const SUB = "66e15bf7-60d2-4724-93d3-a0e1629175a1", SECRET = "mrvevt_test_secret_0123456789", NOW = Date.parse("2026-12-14T15:00:00Z");
const PHOTO = "0b6f4f0e-3f43-4a7c-9d1e-111111111111", VIDEO = "0b6f4f0e-3f43-4a7c-9d1e-222222222222", HEIC = "0b6f4f0e-3f43-4a7c-9d1e-333333333333";
const job: MarvaPhotosJob = {
  id: "5a6b7c8d-0000-4000-8000-000000000001", city: "Edinburg", system: "shingles", roofFolder: "Shingles", sharedAt: "2026-12-14T05:00:00Z",
  files: [
    { id: PHOTO, name: "Edinburg finished 2026-12-01 001.jpg", mimeType: "image/jpeg", size: null, md5: "a".repeat(32), createdTime: "2026-12-01T10:00:00Z", stage: "finished" },
    { id: VIDEO, name: "Edinburg installation 2026-11-28 002.mov", mimeType: "video/quicktime", size: 5000, md5: "b".repeat(32), createdTime: "2026-11-28T10:00:00Z", stage: "installation" },
    { id: HEIC, name: "x.heic", mimeType: "image/heic", size: 10, md5: null, createdTime: "", stage: null },
  ],
};

function crm(jobs: MarvaPhotosJob[] = [job]) {
  const calls: { url: string; body: string; headers: Record<string, string> }[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const body = String(init.body), headers = init.headers as Record<string, string>;
    calls.push({ url, body, headers });
    if (url === CRM_PHOTO_JOBS_URL) return new Response(JSON.stringify({ jobs }), { status: 200 });
    if (url === CRM_PHOTO_MEDIA_URL) return new Response(Buffer.from("bytes:" + JSON.parse(body).id), { status: 200 });
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
  return { calls, fetchImpl };
}

test("shared Photos jobs become Drive-shaped files under Marva Photos / city / roof type, never HEIC", () => {
  const files = photosJobFiles([job]);
  assert.deepEqual(files.map((f) => f.id), ["marva-photos:" + PHOTO, "marva-photos:" + VIDEO]);
  assert.deepEqual(files[0]!.folders, [MARVA_PHOTOS_FOLDER, "Edinburg", "Shingles"]);
  // The Studio's own roof-system check reads the folder label, so these files arrive labelled.
  assert.equal(inferRoofSystem(files[0]!.name, files[0]!.folders), "shingles");
  assert.equal(inferRoofSystem("Edinburg 001.jpg", [MARVA_PHOTOS_FOLDER, "Edinburg", "Metal"]), "metal");
  assert.equal(inferRoofSystem("Edinburg 001.jpg", [MARVA_PHOTOS_FOLDER, "Edinburg"]), null, "commercial jobs wait for a person to label them");
});

test("requests to the CRM carry the same signature the CRM checks for social inquiries", async () => {
  const c = crm();
  const photos = new MarvaPhotosClient({ credentials: async () => ({ subscriberId: SUB, secret: SECRET }), fetch: c.fetchImpl, now: () => NOW });
  assert.equal((await photos.files()).length, 2);
  const { body, headers } = c.calls[0]!;
  const expected = createHmac("sha256", SECRET).update([SUB, headers["x-marva-time"], headers["x-marva-nonce"], createHash("sha256").update(body).digest("hex")].join("\n")).digest("hex");
  assert.equal(headers["x-marva-signature"], expected);assert.equal(headers["x-marva-subscriber"], SUB);
  assert.deepEqual(await photos.download("marva-photos:" + VIDEO), Buffer.from("bytes:" + VIDEO));
  assert.equal(JSON.parse(c.calls.at(-1)!.body).id, VIDEO);
  await photos.files();assert.equal(c.calls.filter((x) => x.url === CRM_PHOTO_JOBS_URL).length, 1, "the job list is reused for a while");
  await assert.rejects(photos.download("marva-photos:../etc"), /Not a Marva Photos file/);
});

test("without a CRM link there are no Photos jobs, and an outage never stops the Drive inbox", async () => {
  const unlinked = new MarvaPhotosClient({ credentials: async () => null });
  assert.deepEqual(await unlinked.files(), []);
  const down = new MarvaPhotosClient({ credentials: async () => ({ subscriberId: SUB, secret: SECRET }), fetch: (async () => new Response("{}", { status: 503 })) as unknown as typeof fetch });
  const logs: string[] = [];
  const drive = withMarvaPhotos({ listMedia: async (_folder: string) => [{ id: "d1", name: "ridge.mp4", mimeType: "video/mp4", size: 1, createdTime: "" }], download: async (id: string) => Buffer.from("drive:" + id) }, down, "inbox", (m) => logs.push(m));
  assert.deepEqual((await drive.listMedia("inbox")).map((f) => f.id), ["d1"]);
  assert.match(logs[0]!, /Marva Photos jobs skipped/);
});

test("the pipeline takes in Photos files with the inbox and downloads them through the CRM", async () => {
  const c = crm(), repo = new MemoryRepository(), studio = new Studio(repo, () => new Date(NOW));
  const photos = new MarvaPhotosClient({ credentials: async () => ({ subscriberId: SUB, secret: SECRET }), fetch: c.fetchImpl, now: () => NOW });
  const inbox = { listMedia: async (_folder: string) => [{ id: "d1", name: "ridge.mp4", mimeType: "video/mp4", size: 1000, createdTime: "" }], download: async (id: string) => Buffer.from("drive:" + id), listAudio: async (_folder: string) => [{ id: "m1", name: "track.mp3" }] };
  const drive = withMarvaPhotos(inbox, photos, "folder");
  assert.deepEqual(await drive.listMedia("music-folder"), [{ id: "d1", name: "ridge.mp4", mimeType: "video/mp4", size: 1000, createdTime: "" }], "only the inbox folder gets Photos files");
  assert.deepEqual(await drive.listAudio("x"), [{ id: "m1", name: "track.mp3" }], "everything else is the Drive client");
  const pipeline = new Pipeline({
    studio, repo, folderId: "folder", drive, silentReelsOk: true,
    renderer: { upload: async () => ({ sourceId: "src_aaaaaaaaaaaa", width: 1, height: 1, duration: 0, hasAudio: false, isImage: true }), frames: async () => [], submit: async () => "job_aaaaaaaaaaaaaaa", job: async (id) => ({ jobId: id, status: "done", error: null, duration: 1, publicUrl: null }), publishRef: async () => "https://x" },
    judge: { judge: async () => ({ keep: true, score: 80, description: "", roofSystem: "shingles", reason: null, privacyConcern: false, bakedInEdits: false }) },
    writer: { write: async () => { throw new Error("unused"); } } as any,
    metricool: { createPost: async () => "mc", getStatus: async () => "PENDING" },
  });
  assert.equal(await pipeline.intake(), 3);
  const media = await repo.listMedia();
  const fromPhotos = media.find((m) => m.driveFileId === "marva-photos:" + PHOTO)!;
  assert.equal(fromPhotos.roofSystem, "shingles");
  assert.deepEqual(await drive.download(fromPhotos.driveFileId), Buffer.from("bytes:" + PHOTO));
  assert.deepEqual(await drive.download("d1"), Buffer.from("drive:d1"));
});
