import { test } from "node:test";
import assert from "node:assert/strict";
import jpeg from "jpeg-js";
import { judgeInspection, addedSoundtrack, type Inspection } from "../src/domain/mediaQuality.ts";
import { findDuplicate, duplicateReason, type PrintEntry } from "../src/domain/duplicates.ts";
import { fingerprint } from "../src/domain/fingerprint.ts";
import { MemoryRepository } from "../src/db/repository.ts";
import { Studio } from "../src/domain/studio.ts";
import { Pipeline, KEPT_BY_PERSON_KEY } from "../src/pipeline.ts";
import { inferRoofSystem, REVIEW_ROOF, REVIEW_VISUAL, REVIEWED_DRIVE_FOLDER, RulesMediaJudge, type MediaJudge } from "../src/ai/selection.ts";

// Measures taken by renderer.py inspect_media on real files (Dec 6, 2026).
const real: Record<string, Inspection> = {
  // A finished Marva reel: voiceover + music, word captions, logo, cuts.
  editedReel: { version: 1, width: 1080, height: 1920, isImage: false, duration: 21.5, fps: 30, bitrate: 12103943, codec: "h264", cameraTags: false, measured: true, brightness: 158, darkShare: 0.058, sharpness: 1709, blurryShare: 0.058, shakyShare: 0.329, cuts: 9, overlay: [0.062, 0.14, 0.938, 0.281], audio: { loudness: -14.3, loudnessRange: 2.8, floor: -29.8, peak: -8.4, steadiness: 0.4 } },
  // A 9 s story: one cut, music and voice, no camera tags.
  editedStory: { version: 1, width: 1080, height: 1920, isImage: false, duration: 9.1, fps: 30, bitrate: 8060607, codec: "h264", cameraTags: false, measured: true, darkShare: 0, blurryShare: 0, shakyShare: 0, cuts: 1, overlay: [0.062, 0.14, 0.875, 0.842], audio: { loudness: -14.4, loudnessRange: 1.0, floor: -23.3, peak: -9, steadiness: 0.5 } },
  // IMG_8440.MOV straight from an iPhone 15 Pro Max.
  rawIphone: { version: 1, width: 1080, height: 1920, isImage: false, duration: 3.65, fps: 59.95, bitrate: 14286919, codec: "hevc", cameraTags: true, measured: true, brightness: 135, darkShare: 0, sharpness: 2526, blurryShare: 0, shakyShare: 0.071, cuts: 0, overlay: null, audio: { loudness: -18.7, loudnessRange: 1.9, floor: -40.6, peak: -17.1, steadiness: 0.5 } },
  // "Reels - 58.mp4": raw footage, but a 480p WhatsApp-style copy.
  whatsapp: { version: 1, width: 480, height: 848, isImage: false, duration: 16.1, fps: 29.94, bitrate: 1482683, codec: "h264", cameraTags: false, measured: true, darkShare: 0, blurryShare: 0, shakyShare: 0.016, cuts: 0, overlay: null, audio: { loudness: -19.2, loudnessRange: 16.3, floor: -41.2, peak: -13.2, steadiness: 0.8 } },
  // "Reels - 27.mov": 800x448 at 15 fps.
  tiny: { version: 1, width: 800, height: 448, isImage: false, duration: 6.1, fps: 15.14, bitrate: 889690, codec: "hevc", cameraTags: false, measured: true, cuts: 0, overlay: null },
};

test("quality: edited reels, small copies and choppy clips are skipped; raw phone footage passes", () => {
  assert.match(judgeInspection(real.editedReel).skip!, /Already edited: 9 cuts/);
  assert.match(judgeInspection(real.editedStory).skip!, /own music or voiceover/);
  assert.deepEqual(judgeInspection(real.rawIphone), { skip: null, notes: [] });
  assert.match(judgeInspection(real.whatsapp).skip!, /Low quality: only 480x848/);
  assert.match(judgeInspection(real.tiny).skip!, /Low quality/);
  assert.match(judgeInspection({ ...real.rawIphone, fps: 15 }).skip!, /choppy/);
  assert.match(judgeInspection({ ...real.rawIphone, duration: 1.2 }).skip!, /Too short/);
  assert.match(judgeInspection({ ...real.rawIphone, darkShare: 0.9 }).skip!, /too dark/);
  assert.match(judgeInspection({ ...real.rawIphone, blurryShare: 0.8 }).skip!, /blurry/);
  assert.match(judgeInspection({ ...real.rawIphone, shakyShare: 0.8 }).skip!, /shaky/);
  assert.match(judgeInspection({ ...real.rawIphone, bitrate: 800_000 }).skip!, /compressed copy/);
  assert.match(judgeInspection({ version: 1, width: 640, height: 480, isImage: true, duration: 0 }).skip!, /only 640x480/);
  assert.equal(judgeInspection({ version: 1, width: 4032, height: 3024, isImage: true, duration: 0 }).skip, null);
  assert.equal(judgeInspection(null).skip, null, "an older video server: no measures, no skip");
});

test("quality: weaker signs become inspection notes", () => {
  const logo = judgeInspection({ ...real.rawIphone, overlay: [0.6, 0.9, 0.95, 0.96] });
  assert.equal(logo.skip, null);
  assert.match(logo.notes[0]!, /bottom right.*watermark/);
  // A camera original that sounds mastered (loud site music?) is not skipped on sound alone.
  const loud = judgeInspection({ ...real.rawIphone, audio: { loudness: -14, loudnessRange: 3, floor: -30, steadiness: 0.4 } });
  assert.equal(loud.skip, null);
  assert.match(loud.notes[0]!, /added music or a voiceover/);
  assert.equal(judgeInspection({ ...real.rawIphone, cuts: 1 }).notes.length, 1);
  // A steady generator hum is loud but not a soundtrack.
  assert.equal(addedSoundtrack({ loudness: -14, loudnessRange: 2, floor: -20, steadiness: 0.9 }), false);
});

// ---------------------------------------------------------------- duplicates

function shade(seed: number, shift = 0): string {
  const width = 160, height = 120, data = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const v = 128 + 100 * Math.sin(((x + shift) * seed) / 12) * Math.cos(y / (5 + seed));
      const i = (y * width + x) * 4;
      data[i] = data[i + 1] = data[i + 2] = v;
      data[i + 3] = 255;
    }
  return fingerprint(jpeg.encode({ width, height, data }, 80).data);
}

test("duplicates: same photo, frame grabs, Live Photo clips and re-exported videos", () => {
  const A = shade(3), B = shade(5), C = shade(7), D = shade(9);
  const photo = (f: string, px = 12e6): PrintEntry => ({ k: "photo", f: [f], px, d: 0 });
  const video = (f: string[], px = 2e6, d = 20): PrintEntry => ({ k: "video", f, px, d });

  // Same photo twice: the bigger one stays.
  assert.deepEqual(findDuplicate("new", photo(A, 3e6), new Map([["old", photo(A)]])), { loser: "new", winner: "old", why: "same photo" });
  assert.deepEqual(findDuplicate("new", photo(A, 24e6), new Map([["old", photo(A)]])), { loser: "old", winner: "new", why: "same photo" });
  // ...unless the smaller one is already in a post.
  assert.equal(findDuplicate("new", photo(A, 24e6), new Map([["old", photo(A)]]), new Set(["old"]))?.loser, "new");
  // Different photos are not duplicates.
  assert.equal(findDuplicate("new", photo(B), new Map([["old", photo(A)]])), null);
  // A screenshot of a video frame is skipped, the video stays.
  assert.deepEqual(findDuplicate("grab", photo(B, 2e6), new Map([["vid", video([A, B, C])]])), { loser: "grab", winner: "vid", why: "frame grab" });
  // A Live Photo's 3-second clip is skipped, the photo stays.
  assert.deepEqual(findDuplicate("clip", video([A, A], 2e6, 2.9), new Map([["pic", photo(A)]])), { loser: "clip", winner: "pic", why: "live clip" });
  // The same video exported again: the longer one stays.
  assert.equal(findDuplicate("v2", video([A, B, C, D], 2e6, 30), new Map([["v1", video([A, B, C, D], 2e6, 20)]]))?.loser, "v1");
  // Two clips that only share one scene are both kept.
  assert.equal(findDuplicate("v2", video([A, B, C, D]), new Map([["v1", video([A, shade(11), shade(13), shade(15)])]])), null);
  assert.match(duplicateReason("same photo", "IMG_1.jpg"), /same photo as "IMG_1.jpg"/);
});

// ---------------------------------------------------------------- pipeline

function harness(
  files: { id: string; name: string; md5?: string; kind?: "video"; folders?: string[] }[],
  frameOf: (sid: string) => string, report: (sid: string) => Inspection | null, judge?: MediaJudge,
) {
  const repo = new MemoryRepository();
  const studio = new Studio(repo, () => new Date("2026-12-06T12:00:00Z"));
  const judged: string[] = [];
  const frames = new Map<string, Buffer>();
  const pic = (sid: string) => {
    if (!frames.has(sid)) {
      // A distinct picture per "look" name.
      const seed = [...frameOf(sid)].reduce((a, c) => a + c.charCodeAt(0), 0) % 13 + 2;
      const width = 160, height = 120, data = Buffer.alloc(width * height * 4);
      for (let y = 0; y < height; y++)
        for (let x = 0; x < width; x++) {
          const v = 128 + 100 * Math.sin((x * seed) / 12) * Math.cos(y / (5 + seed));
          const i = (y * width + x) * 4;
          data[i] = data[i + 1] = data[i + 2] = v;
          data[i + 3] = 255;
        }
      frames.set(sid, jpeg.encode({ width, height, data }, 80).data);
    }
    return frames.get(sid)!;
  };
  const pipeline = new Pipeline({
    studio, repo, folderId: "f",
    drive: {
      listMedia: async () => files.map((f) => ({ id: f.id, name: f.name, mimeType: f.kind === "video" ? "video/mp4" : "image/jpeg", size: 10, createdTime: f.id, md5: f.md5 ?? null, folders: f.folders ?? [] })),
      download: async (id) => Buffer.from(id),
    },
    renderer: {
      upload: async (b) => ({ sourceId: `s_${b.toString()}`, width: 1, height: 1, duration: 10, hasAudio: false, isImage: false }),
      frames: async (sid) => [{ mediaType: "image/jpeg", base64: pic(sid).toString("base64") }],
      inspect: async (sid) => report(sid),
      submit: async () => "job",
      job: async (id) => ({ jobId: id, status: "done", error: null, duration: 1, publicUrl: null }),
      publishRef: async () => "",
    },
    judge: judge ?? {
      judge: async ({ item }) => (judged.push(item.name), { keep: true, score: 80, description: `Seen: ${item.name}`, roofSystem: "metal", reason: null, privacyConcern: false, bakedInEdits: false }),
    },
    writer: { write: async () => ({ body: "", topicTag: "", sitePath: null, title: "" }), writeBatch: async () => ({}) as never },
    metricool: { createPost: async () => "", getStatus: async () => "PENDING" },
  });
  const byName = async (name: string) => (await repo.listMedia()).find((m) => m.name === name)!;
  return { repo, studio, pipeline, judged, byName };
}

const photoReport = (px: number): Inspection => ({ version: 1, width: px, height: px, isImage: true, duration: 0 });

test("intake: exact copies in Drive are skipped before the renderer checks them", async () => {
  const h = harness(
    [{ id: "1", name: "IMG_2649.MOV", md5: "aa" }, { id: "2", name: "IMG_2649 2.MOV", md5: "aa" }, { id: "3", name: "other.jpg", md5: "bb" }],
    (sid) => sid, () => photoReport(3000),
  );
  assert.equal(await h.pipeline.intake(), 3);
  const copy = await h.byName("IMG_2649 2.MOV");
  assert.equal(copy.status, "rejected");
  assert.match(copy.rejectReason!, /exact copy of "IMG_2649.MOV"/);
  await h.pipeline.analyzePending(10);
  assert.deepEqual(h.judged.sort(), ["IMG_2649.MOV", "other.jpg"]);
});

test("a bad file is skipped, a duplicate is skipped, and a better copy replaces the old one", async () => {
  const reports: Record<string, Inspection> = {
    s_1: photoReport(3000), s_2: photoReport(3000), s_3: photoReport(400), s_4: photoReport(6000), s_5: real.editedReel,
  };
  const h = harness(
    [{ id: "1", name: "roof.jpg" }, { id: "2", name: "roof copy.jpg" }, { id: "3", name: "small.jpg" }, { id: "4", name: "roof big.jpg" }, { id: "5", name: "reel.mp4", kind: "video" }],
    (sid) => (["s_1", "s_2", "s_4"].includes(sid) ? "roof" : sid),
    (sid) => reports[sid] ?? null,
  );
  await h.pipeline.intake();
  // One at a time, oldest first, so the order is clear.
  for (const id of ["1", "2", "3", "4", "5"]) await (h.pipeline as any).analyzeOne((await h.repo.getMediaByDriveId(id))!);
  assert.deepEqual(h.judged, ["roof.jpg", "roof big.jpg"], "only files that pass reach the final checks");
  assert.match((await h.byName("roof copy.jpg")).rejectReason!, /Duplicate: same photo as "roof.jpg"/);
  assert.match((await h.byName("small.jpg")).rejectReason!, /Low quality: only 400x400/);
  assert.match((await h.byName("reel.mp4")).rejectReason!, /Already edited/);
  // The bigger copy came later: it stays, the first one is skipped.
  assert.equal((await h.byName("roof big.jpg")).status, "selected");
  const first = await h.byName("roof.jpg");
  assert.equal(first.status, "rejected");
  assert.match(first.rejectReason!, /same photo as "roof big.jpg"/);

  // A reviewed file gets a library description and stays available.
  const small = await h.pipeline.useAnyway((await h.byName("small.jpg")).id, "george");
  assert.equal(small.status, "selected");
  assert.equal(small.description, "Seen: small.jpg");
  assert.deepEqual(await h.repo.getSetting(KEPT_BY_PERSON_KEY), [small.id]);
  assert.equal(await h.pipeline.recheckLibrary(), 1, "only roof big.jpg is checked; small.jpg was kept by a person");
  assert.equal((await h.byName("small.jpg")).status, "selected");
});

test("roof labels require clear names or folders and do not guess when those disagree", () => {
  assert.equal(inferRoofSystem("IMG_1234.MOV"), null);
  assert.equal(inferRoofSystem("TPO seam welding.mp4", ["Flat / commercial"]), "tpo");
  assert.equal(inferRoofSystem("IMG_1234.MOV", ["Gutters"]), "gutters");
  assert.equal(inferRoofSystem("standing-seam.mov", ["Shingles"]), null);
  assert.equal(inferRoofSystem("tejas asfálticas 01.jpg"), "shingles");
});

test("selection keeps reviewed clean files and rechecks moved files without replacing usable footage prematurely", async () => {
  const files = [
    { id: "1", name: "IMG_1.mov", kind: "video" as const, folders: ["TPO", REVIEWED_DRIVE_FOLDER] },
    { id: "2", name: "IMG_2.mov", kind: "video" as const, folders: ["Standing seam", "reviewed for posting"] },
    { id: "3", name: "IMG_3.mov", kind: "video" as const, folders: ["Metal", REVIEWED_DRIVE_FOLDER] },
    { id: "4", name: "IMG_4.mov", kind: "video" as const, folders: [REVIEWED_DRIVE_FOLDER] },
    { id: "5", name: "IMG_5.mov", kind: "video" as const, folders: ["TPO"] },
  ];
  const h = harness(files, (sid) => sid === "s_5" ? "s_1" : sid, (sid) => (
    sid === "s_3" ? { ...real.rawIphone!, overlay: [0.7, 0.7, 0.95, 0.95] } :
    sid === "s_5" ? { ...real.rawIphone!, width: 2160, height: 3840 } : real.rawIphone!
  ), new RulesMediaJudge());
  await h.pipeline.intake();
  for (const f of files) await (h.pipeline as any).analyzeOne(await h.repo.getMediaByDriveId(f.id));
  assert.equal((await h.byName("IMG_1.mov")).status, "selected");
  const pending = await h.byName("IMG_2.mov");
  assert.equal(pending.roofSystem, "metal");
  assert.equal(pending.rejectReason, REVIEW_VISUAL);
  assert.match((await h.byName("IMG_3.mov")).rejectReason!, /fixed marks/);
  assert.equal((await h.byName("IMG_4.mov")).rejectReason, REVIEW_ROOF);
  assert.equal((await h.byName("IMG_5.mov")).rejectReason, REVIEW_VISUAL);
  await assert.rejects(h.pipeline.useAnyway(pending.id, "george", false), /individually/);
  assert.equal(await h.pipeline.analyzePending(10), 0);

  files[1]!.folders = ["Standing seam", REVIEWED_DRIVE_FOLDER];
  const unknown = await h.byName("IMG_4.mov");
  await h.studio.setRoofSystem(unknown.id, "tile", "george");
  await h.pipeline.intake();
  assert.equal(await h.pipeline.analyzePending(10), 2);
  assert.equal((await h.byName("IMG_2.mov")).status, "selected");
  assert.equal((await h.byName("IMG_4.mov")).roofSystem, "tile");
  assert.equal((await h.byName("IMG_4.mov")).status, "selected");
  assert.equal((await h.byName("IMG_3.mov")).status, "rejected", "reviewed folder does not override an edit signal");
});

test("library recheck: files picked before the new checks get them once; used files stay", async () => {
  const h = harness(
    [{ id: "1", name: "a.mp4", kind: "video" }, { id: "2", name: "b.mp4", kind: "video" }, { id: "3", name: "c.mp4", kind: "video" }],
    (sid) => sid, () => null, // older video server: nothing measured at first
  );
  await h.pipeline.intake();
  await h.pipeline.analyzePending(10);
  assert.equal((await h.repo.listMedia("selected")).length, 3);
  assert.equal(await h.pipeline.recheckLibrary(), 0, "waits for the updated video server");
  const c = await h.byName("c.mp4");
  const post = await h.studio.createPost({ mediaIds: [c.id], platform: "facebook_post", language: "en" });
  await h.repo.updatePost({ ...post, status: "scheduled", approvedAt: "2026-12-05T15:00:00Z" }, post.status);
  // The video server is updated: a.mp4 turns out to be a WhatsApp copy, c.mp4 an edit but already posted.
  (h.pipeline as any).d.renderer.inspect = async (sid: string) => (sid === "s_1" ? real.whatsapp : sid === "s_3" ? real.editedReel : real.rawIphone);
  assert.equal(await h.pipeline.recheckLibrary(), 2);
  assert.match((await h.byName("a.mp4")).rejectReason!, /Low quality/);
  assert.equal((await h.byName("b.mp4")).status, "selected");
  assert.equal((await h.byName("c.mp4")).status, "selected");
  assert.equal(await h.pipeline.recheckLibrary(), 0, "once each");
});
