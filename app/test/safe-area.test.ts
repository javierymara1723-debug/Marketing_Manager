// Safe areas for reels (George, Dec 22 2026). The fixture is what the video server measured on the words and
// timing of a real Marva reel ("How a flat roof gets locked down"), at the spots used before Dec 23.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { MemoryRepository } from "../src/db/repository.ts";
import { Studio } from "../src/domain/studio.ts";
import { Pipeline } from "../src/pipeline.ts";
import type { Platform } from "../src/domain/rules.ts";
import {
  checkLayout, destinationsFor, layoutOf, moveItems, reviewOf, needsSafeAreaOk, SAFE_PROFILES, suggestLayout, REEL_GROUPS, REEL_LAYOUT,
  type LayoutItem, type MeasuredLayout, type ReelLayout, type Run, type SafeDestination,
} from "../src/domain/safeArea.ts";

const reel = JSON.parse(readFileSync(new URL("./fixtures/reel-layout.json", import.meta.url), "utf8")) as MeasuredLayout;
const P = SAFE_PROFILES;
const item = (element: LayoutItem["element"], runs: Run[], text = "x"): LayoutItem =>
  ({ element, group: element === "logo" ? "logo" : element === "hook" ? "hook" : element === "caption" ? "captions" : "end", text, start: runs[0]![0], end: runs.at(-1)![1], runs });
const zonesHit = (i: LayoutItem, d: SafeDestination) => checkLayout([i], P[d]).map((f) => f.zone);

test("a subtitle low in the frame warns, and moving it to the middle clears it", () => {
  const at = (y: number) => item("caption", [[1, 3, 0.25, y - 0.02, 0.75, y + 0.02]]);
  for (const d of ["instagram_organic", "instagram_paid", "facebook_organic", "facebook_paid"] as const) {
    assert.deepEqual(zonesHit(at(0.9), d), ["bottom"], d);
    assert.deepEqual(zonesHit(at(0.5), d), [], d);
  }
});

test("ads are stricter than regular reels: the phone number at .72 and a graphic crossing .65 warn only as an ad", () => {
  const phone = item("contact", [[18, 20, 0.3, 0.7, 0.7, 0.74]], "956-217-9989");
  const torso = item("contact", [[4, 6, 0.3, 0.55, 0.7, 0.66]]);
  for (const i of [phone, torso]) {
    assert.deepEqual(zonesHit(i, "instagram_paid"), ["bottom"]);
    assert.deepEqual(zonesHit(i, "instagram_organic"), []);
  }
  assert.equal(checkLayout([phone], P.instagram_paid)[0]!.severity, "strong");
});

test("a logo on the right edge warns, and a graphic above the head must stay below the top area", () => {
  assert.deepEqual(zonesHit(item("logo", [[2, 9, 0.94, 0.3, 1, 0.36]]), "instagram_paid"), ["right"]);
  assert.deepEqual(zonesHit(item("hook", [[0, 3, 0.2, 0.1, 0.8, 0.2]]), "instagram_paid"), ["top"]);
  assert.deepEqual(zonesHit(item("hook", [[0, 3, 0.2, 0.145, 0.8, 0.2]]), "instagram_paid"), []);
});

test("the buttons cover only the lower right of a regular reel", () => {
  assert.deepEqual(zonesHit(item("caption", [[1, 2, 0.6, 0.6, 0.9, 0.64]]), "instagram_organic"), ["buttons"]);
  assert.deepEqual(zonesHit(item("caption", [[1, 2, 0.6, 0.4, 0.9, 0.44]]), "instagram_organic"), []);
});

test("something that moves is caught at the moment it leaves, also when it comes back", () => {
  // Starts and ends inside; leaves for four frames in between.
  const runs = Array.from({ length: 30 }, (_, f): Run => {
    const y = f >= 12 && f < 16 ? 0.63 : 0.55;
    return [f / 30, (f + 1) / 30, 0.3, y, 0.7, y + 0.05];
  });
  const [f, ...rest] = checkLayout([item("contact", runs)], P.facebook_paid);
  assert.equal(rest.length, 0);
  assert.equal(f!.times.length, 1);
  assert.ok(Math.abs(f!.times[0]![0] - 0.4) < 0.001 && Math.abs(f!.times[0]![1] - 16 / 30) < 0.001, JSON.stringify(f!.times));
  assert.ok(Math.abs(f!.by - 0.03) < 0.001);
});

test("TikTok and YouTube use their own numbers, never Meta's ad percentages", () => {
  assert.deepEqual(destinationsFor("instagram_reel"), ["instagram_organic", "instagram_paid"]);
  assert.deepEqual(destinationsFor("tiktok_video"), ["tiktok_organic"]);
  assert.deepEqual(destinationsFor("instagram_story"), []);
  for (const d of ["tiktok_organic", "youtube_organic"] as const) {
    assert.notDeepEqual(P[d].zones, P.instagram_paid.zones);
    assert.equal(P[d].official, false);
  }
});

test("a real Marva reel at the approved spots: what each app covers", () => {
  const found = (d: SafeDestination) => checkLayout(reel.items, P[d]).map((f) => `${f.element}:${f.zone}`).sort();
  assert.deepEqual(found("instagram_organic"), ["caption:buttons", "intro:buttons", "intro:right", "logo:right", "logo:top"]);
  for (const x of ["caption:bottom", "logo:top", "logo:right", "signoff:bottom", "hook:top"]) assert.ok(found("instagram_paid").includes(x), x);
  assert.ok(!found("instagram_paid").some((x) => x.startsWith("contact")), "the phone number is clear in an ad");
  assert.equal(checkLayout(reel.items, P.instagram_organic).find((f) => f.element === "caption")!.message, '6 of 19 subtitles are under the buttons on the right at 0:03 ("gets locked down.").');
});

test("the suggested move clears every destination, and nothing lands on top of something else", () => {
  for (const d of Object.keys(P) as SafeDestination[]) {
    const layout = suggestLayout(reel, P[d]);
    const moved = moveItems(reel, layout);
    assert.deepEqual(checkLayout(moved, P[d]).map((f) => f.message), [], d);
    for (const a of moved) for (const b of moved) {
      if (a.group >= b.group) continue;
      for (const r of a.runs) for (const q of b.runs) {
        const hit = r[0] < q[1] && q[0] < r[1] && r[2] < q[4] && q[2] < r[4] && r[3] < q[5] && q[3] < r[5];
        assert.ok(!hit, `${d}: ${a.text} on ${b.text} at ${r[0]}`);
      }
    }
  }
  // Nothing to fix, nothing moved.
  const clear = { ...reel, items: moveItems(reel, suggestLayout(reel, P.instagram_paid)) };
  assert.deepEqual(suggestLayout(clear, P.instagram_paid), layoutOf(clear));
});

test("moving away and back puts every box where it was", () => {
  const there: ReelLayout = Object.fromEntries(REEL_GROUPS.map((g) => [g, { dx: -0.02, dy: 0.1, scale: 0.8 }]));
  const moved: MeasuredLayout = { ...reel, items: moveItems(reel, there), groups: Object.fromEntries(REEL_GROUPS.map((g) => [g, { ...reel.groups[g], ...there[g] }])) as MeasuredLayout["groups"] };
  const back = moveItems(moved, layoutOf(reel));
  back.forEach((i, n) => i.runs.forEach((r, k) => r.forEach((v, c) => assert.ok(Math.abs(v - reel.items[n]!.runs[k]![c]!) < 0.0004))));
});

test("an OK counts only for the video, destination and numbers it was given for", () => {
  const ok = { ...reviewOf(reel, "instagram_paid", "job:a", "t1"), override: { by: "george", at: "t1", reason: "Boost for one day" } };
  assert.equal(needsSafeAreaOk(ok), false);
  assert.ok(reviewOf(reel, "instagram_paid", "job:a", "t2", ok).override);
  assert.equal(reviewOf(reel, "instagram_paid", "job:b", "t2", ok).override, null, "another video");
  assert.equal(reviewOf(reel, "facebook_paid", "job:a", "t2", ok).override, null, "another place");
  assert.equal(reviewOf(reel, "instagram_paid", "job:a", "t2", { ...ok, profileVersion: "older" }).override, null, "older numbers");
  const unknown = reviewOf(null, "instagram_paid", "job:a", "t1");
  assert.equal(unknown.state, "not_checked", "never claims a check that didn't happen");
  assert.ok(needsSafeAreaOk(unknown));
});

async function reelPost(platform: Platform, layout: MeasuredLayout | null | Error = reel) {
  const repo = new MemoryRepository();
  const studio = new Studio(repo);
  const moves: ReelLayout[] = [];
  const copied: string[][] = [];
  const pipeline = new Pipeline({
    studio, repo, folderId: "f", judge: {}, writer: {}, drive: {}, metricool: {},
    reels: { make: async () => "", copyUse: async (a: string, b: string) => void copied.push([a, b]) },
    renderer: {
      job: async (jobId: string) => ({ jobId, status: "done", error: null, duration: 21, publicUrl: null }),
      layout: async () => { if (layout instanceof Error) throw layout; return layout; },
      relayout: async (_: string, l: ReelLayout) => (moves.push(l), "job_moved_aaaaaaaaaaaa"),
    },
  } as unknown as ConstructorParameters<typeof Pipeline>[0]);
  const m = await studio.registerMedia({ driveFileId: "d", name: "roof.mp4", mimeType: "video/mp4" });
  await studio.startAnalysis(m.id);
  await studio.finishAnalysis(m.id, { keep: true, score: 90, description: "Flat roof", roofSystem: "flat", reason: null });
  const post = await studio.createPost({ mediaIds: [m.id], platform, language: "en" });
  await studio.applyDraft(post.id, { body: "This is how a flat roof gets locked down. Ask your roofer how yours is fastened.", topicTag: "FlatRoof" });
  await studio.setMediaRef(post.id, "job:job_first_aaaaaaaaaaaa", { angle: null, language: "en", roofSystem: "flat", postingSlot: null, hookStyle: null, durationSeconds: 21, cutCount: 9, openingShot: null, musicTrack: null, voice: "Chris" });
  return { repo, studio, pipeline, id: post.id, moves, copied };
}

test("Autopilot is never stopped by a warning on a regular reel; the check is on the post's record", async () => {
  for (const platform of ["instagram_reel", "facebook_reel", "tiktok_video", "youtube_short"] as const) {
    const h = await reelPost(platform);
    const post = await h.pipeline.approve(h.id, "autopilot", null);
    assert.equal(post.status, "approved");
    assert.equal(post.safeArea!.state, "warnings");
    assert.ok(post.safeArea!.findings.every((f) => f.severity === "warning"));
  }
  const down = await reelPost("instagram_reel", new Error("video server is busy"));
  const post = await down.pipeline.approve(down.id, "autopilot", null);
  assert.deepEqual([post.status, post.safeArea!.state], ["approved", "not_checked"]);
});

test("an ad with covered words waits for a fix or a reason, and the reason stays in the history", async () => {
  const h = await reelPost("facebook_reel");
  const view = await h.pipeline.safeArea(h.id, "maria", { destination: "facebook_paid" });
  assert.equal(view.needsOk, true);
  assert.equal(view.suggestedClears, true);
  await assert.rejects(h.pipeline.approve(h.id, "maria", null), /ad/);
  await assert.rejects(h.pipeline.safeArea(h.id, "maria", { destination: "instagram_paid" }), /doesn't go there/);
  await h.pipeline.safeArea(h.id, "maria", { reason: "George wants the big sign-off" });
  const post = await h.pipeline.approve(h.id, "maria", null);
  assert.equal(post.safeArea!.override!.by, "maria");
  const notes = (await h.repo.listEvents(h.id)).map((e) => e.note ?? "");
  assert.ok(notes.some((n) => n.includes("Facebook ad") && n.includes("George wants the big sign-off")), notes.join(" | "));
  await assert.rejects(h.pipeline.safeArea(h.id, "maria", { destination: "facebook_organic" }), /after approval/);
});

test("moving the words makes this post's reel again: same voice, footage held, and it is checked again", async () => {
  const h = await reelPost("instagram_reel");
  const { suggested } = await h.pipeline.safeArea(h.id, "maria", { destination: "instagram_paid" });
  const tried = await h.pipeline.tryLayout(h.id, suggested!);
  assert.deepEqual(tried.findings, []);
  const post = await h.pipeline.moveReel(h.id, suggested!, "maria");
  assert.equal(post.mediaRef, "job:job_moved_aaaaaaaaaaaa");
  assert.equal(post.reelRecipe!.voice, "Chris");
  assert.deepEqual(h.copied, [["job_first_aaaaaaaaaaaa", "job_moved_aaaaaaaaaaaa"]]);
  const again = await h.pipeline.safeArea(h.id, "maria");
  assert.equal(again.review!.destination, "instagram_paid", "it stays an ad");
  assert.equal(again.review!.mediaRef, post.mediaRef);
});

test("George's rule: new reels are clear on Instagram and Facebook, as a regular reel and as an ad (Dec 23, 2026)", () => {
  const items = moveItems(reel, REEL_LAYOUT);
  for (const d of ["instagram_organic", "instagram_paid", "facebook_organic", "facebook_paid"] as const)
    assert.deepEqual(checkLayout(items, P[d]).map((f) => f.message), [], d);
  // Nothing sits on top of anything else while both are on screen.
  for (const [i, a] of items.entries())
    for (const b of items.slice(i + 1))
      for (const r of a.runs)
        for (const q of b.runs)
          assert.ok(r[1] <= q[0] || q[1] <= r[0] || r[4] <= q[2] || q[4] <= r[2] || r[5] <= q[3] || q[5] <= r[3], `${a.element} "${a.text}" touches ${b.element} "${b.text}"`);
});
