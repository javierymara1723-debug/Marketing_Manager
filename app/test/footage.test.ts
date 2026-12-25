// George's rule (Dec 22 2026): a clip is looked at closely before a reel uses it, and it must show the reel's subject.
// Standing seam reels had gone out with metal deck from a commercial job. Do not delete or weaken these tests.
import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryRepository } from "../src/db/repository.ts";
import { Studio } from "../src/domain/studio.ts";
import { Pipeline } from "../src/pipeline.ts";
import { StudioDraftWriter } from "../src/ai/studioDrafts.ts";
import { blindLooker, ClaudeFootageLooker, type FootageLooker } from "../src/ai/footage.ts";
import { judgeFrames, matchClips, mentionsStandingSeam, personLook, type FrameLook, type FrameSubject } from "../src/domain/footage.ts";
import { stockBySystem } from "../src/domain/autopilot.ts";
import { writeScript } from "../src/reels/marvaReel.ts";

const AT = "2026-12-22T12:00:00Z";
const f = (...s: FrameSubject[]): FrameLook[] => s.map((subject) => ({ subject, clear: true }));
const many = (s: FrameSubject, n: number) => f(...Array<FrameSubject>(n).fill(s));

test("metal deck is never a metal roof", () => {
  const l = judgeFrames(many("metal_deck", 10), AT);
  assert.equal(l.ok, false);
  assert.notEqual(l.system, "metal");
  assert.match(l.why!, /metal deck/);
  // One deck shot inside a standing seam clip is enough: a reel may cut to any section.
  assert.equal(judgeFrames([...many("standing_seam", 9), ...f("metal_deck")], AT).ok, false);
});

test("what each kind of clip may be used for", () => {
  const seam = judgeFrames([...many("standing_seam", 7), ...f("prep", "none", "prep")], AT);
  assert.deepEqual([seam.system, seam.ok, seam.standingSeam], ["metal", true, true]);
  const screws = judgeFrames(many("exposed_metal", 10), AT);
  assert.deepEqual([screws.system, screws.ok, screws.standingSeam], ["metal", true, false]);
  assert.equal(judgeFrames([...many("standing_seam", 5), ...many("exposed_metal", 5)], AT).standingSeam, false);
  // Deck and insulation belong to a TPO job.
  const tpo = judgeFrames([...many("tpo", 6), ...f("metal_deck", "metal_deck", "flat")], AT);
  assert.deepEqual([tpo.system, tpo.ok], ["tpo", true]);
  assert.equal(judgeFrames([...many("shingles", 5), ...many("tile", 5)], AT).ok, false);
  // Mostly yard, or too dark to tell: not used.
  assert.equal(judgeFrames([...many("standing_seam", 3), ...many("none", 7)], AT).ok, false);
  assert.equal(judgeFrames(many("standing_seam", 10).map((x) => ({ ...x, clear: false })), AT).ok, false);
  assert.equal(judgeFrames([], AT).ok, false);
});

test("tear-off and underlayment keep the job's label, and are never standing seam", () => {
  const prep = many("prep", 10);
  const shingles = judgeFrames(prep, AT, "shingles");
  assert.deepEqual([shingles.system, shingles.ok], ["shingles", true]);
  assert.equal(judgeFrames(prep, AT, "metal").standingSeam, false);
  assert.equal(judgeFrames(prep, AT, null).ok, false);
  assert.equal(judgeFrames(prep, AT, "other").ok, false);
  // The label never covers for footage that shows no roof work, or shows metal deck.
  assert.equal(judgeFrames(many("none", 10), AT, "shingles").ok, false);
  assert.equal(judgeFrames([...many("prep", 9), ...f("metal_deck")], AT, "metal").ok, false);
  const early = judgeFrames([...many("standing_seam", 3), ...many("prep", 7)], AT, "metal");
  assert.deepEqual([early.ok, early.standingSeam], [true, false]);
});

test("clips must fit each other and the words", () => {
  const looks = { a: judgeFrames(many("standing_seam", 10), AT), b: judgeFrames(many("exposed_metal", 10), AT), c: judgeFrames(many("shingles", 10), AT), d: judgeFrames(many("metal_deck", 10), AT) };
  const clips = ["a", "b", "c", "d", "new"].map((id) => ({ id, name: id, seconds: 10 }));
  assert.deepEqual(matchClips(clips, looks, "What is a standing seam roof?").keep.map((c) => c.id), ["a"]);
  const metal = matchClips(clips, looks, "How long does a metal roof last?");
  assert.deepEqual(metal.keep.map((c) => c.id), ["a", "b"]);
  assert.equal(metal.standingSeam, false);
  assert.ok(mentionsStandingSeam("¿QUÉ ES UN TECHO\nSTANDING SEAM?") && mentionsStandingSeam("standing-seam") && mentionsStandingSeam("STANDING\nSEAM"));
});

test("a person's label wins, but doesn't turn a clip into standing seam", () => {
  const l = personLook(judgeFrames(many("metal_deck", 10), AT), "metal", AT);
  assert.deepEqual([l.ok, l.system, l.standingSeam], [true, "metal", false]);
  assert.equal(personLook(judgeFrames(many("standing_seam", 10), AT), "metal", AT).standingSeam, true);
  assert.equal(personLook(undefined, null, AT).ok, false);
});

test("Autopilot stock: only clips that were looked at and fit; metal means standing seam", () => {
  const v = (id: string, roofSystem: string, footage?: { state: "ok" | "waiting" | "no"; standingSeam: boolean }) => ({ id, kind: "video" as const, roofSystem, duration: 20, score: 80, footage });
  const stock = stockBySystem([
    v("seam", "metal", { state: "ok", standingSeam: true }), v("screws", "metal", { state: "ok", standingSeam: false }), v("waiting", "metal", { state: "waiting", standingSeam: false }),
    v("s1", "shingles", { state: "ok", standingSeam: false }), v("s2", "shingles", { state: "no", standingSeam: false }), v("demo", "tile"),
  ]);
  assert.deepEqual(stock.get("metal")!.videos.map((x) => x.id), ["seam"]);
  assert.deepEqual(stock.get("shingles")!.videos.map((x) => x.id), ["s1"]);
  assert.deepEqual(stock.get("tile")!.videos.map((x) => x.id), ["demo"]);
});

test("the voice may not say standing seam over other footage", async () => {
  const script = "This standing seam roof keeps water out for years. Our crew sets each panel by hand and checks every edge. Ask your roofer how the panels are held down. Call us for a free inspection.";
  const writer = { script: async () => ({ hook: "METAL ROOF", script }) };
  const req = { language: "en" as const, facts: [], caption: "", hook: "", guide: "" };
  await assert.rejects(writeScript(writer, { ...req, standingSeam: false }), /not standing seam/);
  await writeScript(writer, { ...req, standingSeam: true });
});

test("frames the answer skipped don't count as seen", async () => {
  const looker = new ClaudeFootageLooker({ structured: async () => ({ description: "x", frames: [{ frame: 2, evidence: "", subject: "standing_seam", clear: true }] }) } as never);
  const img = { mediaType: "image/jpeg" as const, base64: "x" };
  const r = await looker.look({ item: { name: "a.mov" } as never, images: [img, img, img] });
  assert.deepEqual(r.frames.map((x) => x.subject), ["none", "standing_seam", "none"]);
});

async function harness(shows: Record<string, FrameSubject>, looker?: FootageLooker) {
  const repo = new MemoryRepository();
  const studio = new Studio(repo, () => new Date(AT));
  const made: { ids: string[]; standingSeam?: boolean; reuse?: boolean }[] = [];
  let looked = 0;
  const pipeline = new Pipeline({
    studio, repo, folderId: "x",
    drive: { listMedia: async () => [], download: async () => Buffer.from("") },
    renderer: {
      upload: async () => { throw new Error("not used"); },
      frames: async (_id, n = 1) => Array.from({ length: n }, () => ({ mediaType: "image/jpeg" as const, base64: "x" })),
      submit: async () => "job", job: async (id) => ({ jobId: id, status: "done", error: null, duration: 20, publicUrl: null }), publishRef: async () => "https://x",
    },
    judge: { judge: async () => { throw new Error("not used"); } },
    footage: looker ?? { look: async ({ item, images }) => { looked++; return { description: `Shows ${shows[item.name]}`, frames: many(shows[item.name]!, images.length) }; } },
    writer: new StudioDraftWriter(),
    metricool: { createPost: async () => "mc", getStatus: async () => "PENDING" },
    reels: {
      make: async (input) => {
        made.push({ ids: input.media.map((m) => m.name), standingSeam: input.standingSeam });
        Object.defineProperty(made.at(-1)!, "reuse", { value: input.reuse, enumerable: false });
        input.onRecipe?.({ hookStyle: "question", durationSeconds: 20, cutCount: 8, openingShot: null, musicTrack: "a", voice: "Chris" });
        return `job_${made.length}_aaaaaaaaaaaaaa`;
      },
    },
  });
  // Every clip arrives labelled "metal" by its folder, as the commercial job's did.
  const ids: Record<string, string> = {};
  for (const name of Object.keys(shows)) {
    const m = await studio.registerMedia({ driveFileId: name, name, mimeType: "video/quicktime", roofSystem: "metal" });
    await studio.startAnalysis(m.id);
    await studio.setMediaSource(m.id, `src_${name}`, 20);
    await studio.finishAnalysis(m.id, { keep: true, score: 80, description: "", roofSystem: "metal", reason: null });
    ids[name] = m.id;
  }
  const reel = async (names: string[], body: string) => {
    const p = await studio.createPost({ mediaIds: names.map((n) => ids[n]!), platform: "tiktok_video", language: "en" });
    await studio.applyDraft(p.id, { body, topicTag: "MetalRoof" });
    return pipeline.prepareMedia((await repo.getPost(p.id))!);
  };
  return { repo, studio, pipeline, made, ids, reel, looked: () => looked };
}
const SEAM = "What is a standing seam roof? The fasteners hide under the panels. Ask your roofer how yours is held down.";

test("the Dec 22 reel: a metal deck clip labelled metal is left out of a standing seam reel", async () => {
  const h = await harness({ "house.mov": "standing_seam", "night-job.mov": "metal_deck", "patio.mov": "exposed_metal" });
  const post = await h.reel(["night-job.mov", "house.mov", "patio.mov"], SEAM);
  assert.match(post.mediaRef!, /^job:/);
  assert.deepEqual(h.made, [{ ids: ["house.mov"], standingSeam: true }]);
  assert.equal((await h.repo.getMedia(h.ids["night-job.mov"]!))!.roofSystem, "other", "the wrong label is corrected");
});

test("no clip shows the subject: no reel, and the reason names the clip", async () => {
  const h = await harness({ "night-job.mov": "metal_deck" });
  const post = await h.reel(["night-job.mov"], SEAM);
  assert.equal(post.mediaRef, null);
  assert.match(post.error!, /night-job\.mov.*metal deck/);
  assert.equal(h.made.length, 0);
});

test("a clip that can't be looked at is not used", async () => {
  const h = await harness({ "house.mov": "standing_seam" }, blindLooker);
  assert.equal(await h.pipeline.lookSome(), 0);
  assert.equal((await h.pipeline.pickable())[0]!.footage!.state, "waiting");
  assert.match((await h.reel(["house.mov"], SEAM)).error!, /ANTHROPIC_API_KEY/);
  assert.equal(h.made.length, 0);
});

test("clips are looked at once, ahead of time; a person's label stays", async () => {
  const h = await harness({ "house.mov": "standing_seam", "night-job.mov": "metal_deck" });
  assert.equal(await h.pipeline.lookSome(), 2);
  assert.equal(await h.pipeline.lookSome(), 0);
  assert.equal(h.looked(), 2);
  const by = Object.fromEntries((await h.pipeline.pickable()).map((m) => [m.name, m]));
  assert.deepEqual([by["house.mov"]!.footage!.state, by["night-job.mov"]!.footage!.state], ["ok", "no"]);
  assert.equal(by["house.mov"]!.description, "Shows standing_seam");
  await h.pipeline.setRoofSystem(h.ids["night-job.mov"]!, "flat", "george");
  const again = (await h.pipeline.pickable()).find((m) => m.name === "night-job.mov")!;
  assert.deepEqual([again.roofSystem, again.footage!.state], ["flat", "ok"]);
});

test("a clip from an earlier post can be offered again to Autopilot, once it was looked at, and its reel is told to repackage", async () => {
  // George, Dec 25 2026: the day is always full; step 1 for a person still offers only files not used yet.
  const h = await harness({ "house.mov": "standing_seam", "night-job.mov": "metal_deck" });
  const first = await h.reel(["house.mov"], SEAM);
  const p = (await h.repo.getPost(first.id))!;
  p.status = "scheduled"; p.approvedAt = AT;
  await h.repo.updatePost(p, "ready_for_review");
  await h.pipeline.lookSome();
  assert.deepEqual((await h.pipeline.pickable()).map((m) => m.name), ["night-job.mov"]);
  const again = Object.fromEntries((await h.pipeline.reusable()).map((m) => [m.name, m]));
  assert.equal(again["house.mov"]!.usedAt, AT);
  assert.equal(again["house.mov"]!.footage!.state, "ok");
  assert.equal(again["night-job.mov"]!.usedAt, null);
  const n = h.made.length;
  await h.pipeline.startPosts({ mediaIds: [h.ids["house.mov"]!], platforms: ["tiktok_video"], languages: ["en"], angle: null, reuse: true });
  await h.pipeline.background;
  assert.equal(h.made.length, n + 1);
  assert.equal(h.made.at(-1)!.reuse, true);
  assert.equal(h.made[0]!.reuse, false);
});
