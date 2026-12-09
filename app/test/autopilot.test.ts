import { test } from "node:test";
import assert from "node:assert/strict";
import {
  assignTimes, AUTOPILOT_SLOTS, chooseTopics, readSettings, scoresFromGroups, stockBySystem, type Stock,
} from "../src/domain/autopilot.ts";
import { dayOf, dayProblems, slotTimes, topicFromText, type PlanEntry, type Topic } from "../src/domain/planner.ts";
import { MemoryRepository } from "../src/db/repository.ts";
import { Studio } from "../src/domain/studio.ts";
import { Planner } from "../src/plan.ts";
import { Autopilot } from "../src/autopilot.ts";
import type { Language, Platform } from "../src/domain/rules.ts";
import type { Post } from "../src/domain/types.ts";
import { enabledPlatforms, setConnectedNetworks } from "../src/domain/enabled.ts";

const DAY = "2026-12-08";
const fmt = (t: number) => new Date(t).toLocaleTimeString("en-US", { timeZone: "America/Chicago", hour: "numeric", minute: "2-digit" });

function stock(spec: Partial<Record<Topic, { v?: number; p?: number }>>): Map<Topic, Stock> {
  const media: { id: string; kind: "photo" | "video"; roofSystem: string | null; duration: number | null; score: number | null }[] = [];
  for (const [t, s] of Object.entries(spec)) {
    for (let i = 0; i < (s!.v ?? 0); i++) media.push({ id: `${t}-v${i}`, kind: "video", roofSystem: t === "tips" ? null : t, duration: 12, score: 80 });
    for (let i = 0; i < (s!.p ?? 0); i++) media.push({ id: `${t}-p${i}`, kind: "photo", roofSystem: t === "tips" ? null : t, duration: 0, score: 80 });
  }
  return stockBySystem(media);
}

test("new roof systems are recognized in words: stone coated, TPO and gutters", () => {
  assert.equal(topicFromText("New stone coated steel roof in McAllen"), "stone_coated");
  assert.equal(topicFromText("TPO membrane on a flat roof"), "tpo");
  assert.equal(topicFromText("Seamless gutters and downspouts"), "gutters");
  assert.equal(topicFromText("Canaletas nuevas"), "gutters");
  assert.equal(topicFromText("Modified bitumen on a commercial roof"), "flat");
});

test("rotation: 5 systems a day, reels only where there's 30 s of fresh video, empty systems skipped", () => {
  const s = stock({ shingles: { v: 3, p: 2 }, metal: { v: 1, p: 3 }, stone_coated: { p: 1 }, flat: { v: 4 }, tpo: { p: 2 }, gutters: {}, tile: { p: 1 }, tips: { p: 5 } });
  const r = chooseTopics({ stock: s, lastUsed: {}, lastReel: {}, topicsPerDay: 5, reelsPerDay: 2, scores: null });
  assert.deepEqual(r.picked.map((c) => `${c.topic}:${c.kind}`), ["shingles:reel", "metal:photo", "stone_coated:photo", "flat:reel", "tpo:photo"]);
  assert.ok(r.skipped.some((x) => x.topic === "gutters" && /No fresh/.test(x.why)));
  // The next day starts with the systems that waited.
  const next = chooseTopics({ stock: s, lastUsed: { shingles: DAY, metal: DAY, stone_coated: DAY, flat: DAY, tpo: DAY }, lastReel: { shingles: DAY, flat: DAY }, topicsPerDay: 5, reelsPerDay: 2, scores: null });
  assert.deepEqual(next.picked.slice(0, 2).map((c) => c.topic), ["tile", "shingles"]);
});

test("results phase: best systems first, but the one posted longest ago always gets a turn", () => {
  const s = stock({ shingles: { v: 3, p: 2 }, metal: { v: 3, p: 3 }, stone_coated: { p: 1 }, flat: { p: 1 }, tpo: { p: 2 }, tile: { p: 1 } });
  const scores = scoresFromGroups([{ label: "Metal", posts: 6, score: 2.4 }, { label: "Shingles", posts: 5, score: 0.6 }, { label: "TPO", posts: 4, score: 1.5 }, { label: "Tile", posts: 1, score: 9 }]);
  assert.deepEqual(scores, { metal: 2.4, shingles: 0.6, tpo: 1.5 });
  const r = chooseTopics({ stock: s, lastUsed: { shingles: "2026-12-07", metal: "2026-12-07", tpo: "2026-12-07", flat: "2026-12-06", stone_coated: "2026-12-07", tile: "2026-12-05" }, lastReel: {}, topicsPerDay: 3, reelsPerDay: 1, scores });
  assert.deepEqual(r.picked.map((c) => `${c.topic}:${c.kind}`), ["tile:photo", "metal:reel", "tpo:photo"]);
});

test("10 posts a day: Spanish runs in reverse, never back to back, around what's already planned", () => {
  const pieces = (["shingles", "metal", "stone_coated", "tpo", "tips"] as Topic[]).map((t) => ({ id: t, topic: t, media: [`${t}-m`], platforms: ["facebook_post"] as Platform[] }));
  const free = slotTimes(DAY, AUTOPILOT_SLOTS);
  const times = assignTimes(pieces, free, [])!;
  assert.ok(times);
  const entries: PlanEntry[] = [...times].flatMap(([id, t]) => (["en", "es"] as const).map((lang) => ({ id: `${id}:${lang}`, piece: id, lang, topic: id as Topic, media: [], platforms: [], at: t[lang], fixed: false })));
  assert.equal(new Set(entries.map((e) => e.at)).size, 10);
  assert.deepEqual(dayProblems(entries), []);
  // A Metricool post at 10:30 AM made elsewhere: that slot is left out and 4 pieces still fit.
  const other: PlanEntry = { id: "mc:x", piece: "mc:x", lang: "en", topic: "flat", media: [], platforms: ["facebook_post"], at: free[2], fixed: true };
  const fewer = assignTimes(pieces.slice(0, 4), free.filter((t) => t !== free[2]), [other])!;
  assert.ok(fewer);
  assert.ok(![...fewer.values()].some((t) => t.en === free[2] || t.es === free[2]));
  assert.equal(assignTimes(pieces, free.slice(0, 9), []), null);
  assert.deepEqual(slotTimes(DAY, AUTOPILOT_SLOTS).map(fmt).slice(0, 3), ["7:30 AM", "8:45 AM", "10:30 AM"]);
});

test("settings are clamped and off by default", () => {
  assert.deepEqual(readSettings(null).on, false);
  assert.equal(readSettings({ topicsPerDay: 9, reelsPerDay: 9 }).topicsPerDay, 5);
  assert.equal(readSettings({ topicsPerDay: 2, reelsPerDay: 9 }).reelsPerDay, 2);
});

// ---------------------------------------------------------------- the service, end to end

const NOW = Date.parse("2026-12-07T19:00:00Z"); // 1 PM Central, Monday

async function setup(opts: { badSpanish?: boolean; failVideo?: boolean } = {}) {
  const repo = new MemoryRepository();
  let now = NOW;
  const studio = new Studio(repo, () => new Date(now));
  const sent: string[] = [];
  const pipeline = {
    approve: (id: string, actor: string, at: string | null) => studio.approve(id, actor, at),
    send: async (id: string) => { sent.push(id); await studio.markSending(id); return studio.markScheduled(id, "mc-" + id.slice(0, 6)); },
  };
  const planner = new Planner({ repo, studio, pipeline, now: () => now, metricool: { listScheduled: async () => [] } });
  let n = 0;
  async function file(system: string, kind: "photo" | "video") {
    const m = await studio.registerMedia({ driveFileId: `d${++n}`, name: `${system}-${n}.${kind === "video" ? "mp4" : "jpg"}`, mimeType: kind === "video" ? "video/mp4" : "image/jpeg" });
    await studio.startAnalysis(m.id);
    await studio.setMediaSource(m.id, `src${n}`, kind === "video" ? 15 : 0);
    await studio.finishAnalysis(m.id, { keep: true, score: 80, description: system, roofSystem: system, reason: null });
  }
  for (const s of ["shingles", "metal"]) for (let i = 0; i < 3; i++) await file(s, "video");
  for (const s of ["shingles", "metal", "stone_coated", "tpo", "gutters", "flat"]) await file(s, "photo");
  const started: { mediaIds: string[]; platforms: Platform[]; angle: string | null; skip?: { platform: Platform; language: Language }[] }[] = [];
  const autopilot = new Autopilot({
    repo,
    now: () => now,
    planner,
    pipeline: {
      pickable: async () => (await repo.listMedia("selected")).map((m) => ({ ...m, similar: 0 })),
      startPosts: async (input) => {
        started.push(input);
        const out: Post[] = [];
        const k = started.length;
        const sys = ["seam", "ridge", "valley", "flashing", "vent", "edge"][k % 6];
        for (const platform of input.platforms)
          for (const language of input.languages as Language[]) {
            if (input.skip?.some((x) => x.platform === platform && x.language === language)) continue;
            const p = await studio.createPost({ mediaIds: input.mediaIds, platform, language });
            const body = language === "en"
              ? `Our crew checks every ${sys} before we leave. Ask your roofer what they check.`
              : opts.badSpanish ? "El seguro va a pagar tu techo nuevo. Pregúntale a tu techero." : `Nuestro equipo revisa cada ${sys} antes de irse. Pregúntale a tu techero qué revisa.`;
            out.push(await studio.applyDraft(p.id, { body, topicTag: "Roof" }));
            await studio.setMediaRef(p.id, PLATFORM_VIDEO.has(platform) ? `job:reeljob${input.mediaIds[0].slice(0, 8)}${language}` : `source:photosource${input.mediaIds[0].slice(0, 8)}`);
          }
        return out;
      },
      mediaState: async (p) => (opts.failVideo && p.mediaRef?.startsWith("job:") ? { state: "failed", error: "Not enough fresh footage." } : { state: "done", error: null }),
      send: pipeline.send,
    },
  });
  return { repo, studio, autopilot, sent, started, setNow: (t: number) => { now = t; } };
}
const PLATFORM_VIDEO = new Set<Platform>(["facebook_reel", "instagram_reel", "tiktok_video", "youtube_short"]);

test("autopilot off: nothing is made", async () => {
  const { autopilot, started } = await setup();
  assert.deepEqual(await autopilot.run(), { built: null, sent: 0, held: 0 });
  assert.equal(started.length, 0);
});

test("autopilot on: tomorrow's 5 systems are made, and every post that passes goes to Metricool on its own", async () => {
  const { autopilot, sent, started, repo } = await setup();
  await autopilot.set({ on: true }, "george");
  const first = await autopilot.run();
  assert.equal(first!.built, "2026-12-08");
  assert.equal(started.length, 5);
  // Reels for the two systems with video; Google Business only twice a day (its safe limit).
  const reels = started.filter((s) => s.platforms.includes("tiktok_video"));
  assert.equal(reels.length, 2);
  assert.equal(started.filter((s) => s.platforms.includes("gbp_post")).length, 1);
  const second = await autopilot.run();
  assert.ok(second!.sent > 0);
  const posts = await repo.listPosts();
  assert.equal(sent.length, posts.length);
  for (const p of posts) {
    assert.equal(p.status, "scheduled");
    assert.equal(dayOf(Date.parse(p.scheduledFor!)), "2026-12-08");
  }
  const v = await autopilot.view();
  assert.equal(v.days[0].pieces.every((p) => p.state === "sent"), true);
  // Made once a day only.
  assert.equal((await autopilot.run())!.built, null);
  assert.equal(started.length, 5);
});

test("Instagram: left out until Metricool shows it connected, then reels in both languages and photos in one", async () => {
  try {
    setConnectedNetworks(["facebook", "tiktok", "youtube", "gmb", "instagram"]);
    const { autopilot, started, repo } = await setup();
    await autopilot.set({ on: true }, "george");
    await autopilot.run();
    const reels = started.filter((s) => s.platforms.includes("tiktok_video"));
    assert.equal(reels.length, 2);
    assert.ok(reels.every((s) => s.platforms.includes("instagram_reel") && !s.skip?.length));
    const photos = started.filter((s) => !s.platforms.includes("tiktok_video"));
    const igPhotos = photos.filter((s) => s.platforms.includes("instagram_post"));
    // At most 2 Instagram photo posts a day, each in one language, alternating.
    assert.equal(igPhotos.length, 2);
    assert.deepEqual(igPhotos.map((s) => s.skip), [[{ platform: "instagram_post", language: "es" }], [{ platform: "instagram_post", language: "en" }]]);
    await autopilot.run();
    const ig = (await repo.listPosts()).filter((p) => p.platform.startsWith("instagram"));
    assert.equal(ig.filter((p) => p.platform === "instagram_reel").length, 4);
    assert.deepEqual(ig.filter((p) => p.platform === "instagram_post").map((p) => p.language).sort(), ["en", "es"]);
    assert.ok(ig.every((p) => p.status === "scheduled"));
    // Disconnected in Metricool: Instagram drops out of the next build.
    setConnectedNetworks(["facebook"]);
    assert.ok(!enabledPlatforms().includes("instagram_reel"));
  } finally {
    setConnectedNetworks(null);
  }
});

test("a post that breaks the Texas insurance rule is held back, its twins still go", async () => {
  const { autopilot, repo } = await setup({ badSpanish: true });
  await autopilot.set({ on: true }, "george");
  await autopilot.run();
  await autopilot.run();
  const posts = await repo.listPosts();
  assert.ok(posts.filter((p) => p.language === "es").every((p) => p.status === "needs_fix"));
  assert.ok(posts.filter((p) => p.language === "en").every((p) => p.status === "scheduled"));
  const v = await autopilot.view();
  assert.ok(v.days[0].pieces.every((p) => p.state === "partly_sent" && p.notes.some((n) => /insurance will pay/i.test(n))));
});

test("a reel whose video fails is held back; stopping autopilot holds what's still being made", async () => {
  const { autopilot, repo, sent } = await setup({ failVideo: true });
  await autopilot.set({ on: true }, "george");
  await autopilot.run();
  await autopilot.run();
  const v = await autopilot.view();
  const reel = v.days[0].pieces.find((p) => p.kind === "reel")!;
  assert.equal(reel.state, "held");
  assert.ok(reel.notes.some((n) => /fresh footage/.test(n)));
  assert.ok(!sent.some((id) => reel.postIds.includes(id)));
  void repo;
});

test("stopped before the posts are sent: nothing goes to Metricool", async () => {
  const { autopilot, sent, repo } = await setup();
  await autopilot.set({ on: true }, "george");
  // Build only: the posts are still drafting.
  const posts0 = await repo.listPosts();
  void posts0;
  await autopilot.build("2026-12-09", await autopilot.settings());
  for (const p of await repo.listPosts()) {
    if (p.status === "ready_for_review") {
      const x = (await repo.getPost(p.id))!;
      x.status = "drafting";
      await repo.updatePost(x, "ready_for_review");
    }
  }
  await autopilot.set({ on: false }, "george");
  const r = await autopilot.run();
  assert.equal(r!.sent, 0);
  assert.equal(sent.length, 0);
  const v = await autopilot.view();
  assert.ok(v.days.find((d) => d.day === "2026-12-09")!.pieces.every((p) => p.state === "held"));
});

test("a short day is topped up later with newly sorted files, around the times already taken", async () => {
  const { autopilot, started, studio, setNow, repo } = await setup();
  await autopilot.set({ on: true }, "george");
  await autopilot.run();
  assert.equal(started.length, 5);
  // The TPO photo post was held back (its posts never went out).
  const days = (await repo.getSetting("autopilot_days")) as any;
  const tpo = days["2026-12-08"].pieces.find((p: any) => p.topic === "tpo");
  tpo.state = "held";
  await repo.setSetting("autopilot_days", days);
  for (const id of tpo.postIds) { const p = (await repo.getPost(id))!; const from = p.status; p.status = "rejected"; await repo.updatePost(p, from); }
  // Within the hour nothing is looked at again.
  setNow(NOW + 30 * 60e3);
  await autopilot.run();
  assert.equal(started.length, 5);
  // An hour later the system that waited (gutters) takes the free spot.
  setNow(NOW + 61 * 60e3);
  await autopilot.run();
  assert.equal(started.length, 6);
  const gutters = (await repo.listMedia("selected")).find((m) => m.roofSystem === "gutters")!;
  assert.deepEqual(started.at(-1)!.mediaIds, [gutters.id]);
  void studio;
  const v = await autopilot.view();
  const d = v.days.find((x) => x.day === "2026-12-08")!;
  const times = d.pieces.filter((p) => p.state !== "held").flatMap((p) => [p.at.en, p.at.es]);
  assert.equal(new Set(times).size, times.length, "no two pieces share a time");
});

test("talking points rotate per roof system, so metal reels don't all teach install order", async () => {
  const { angleFor, ANGLES } = await import("../src/domain/autopilot.ts");
  const seen = new Set(Array.from({ length: ANGLES.metal.length }, (_, i) => angleFor("metal", "reel", i)));
  assert.equal(seen.size, ANGLES.metal.length);
  assert.match(angleFor("metal", "reel", 0), /hail/);
  assert.equal(angleFor("metal", "reel", ANGLES.metal.length), angleFor("metal", "reel", 0));
  for (const t of Object.keys(ANGLES) as Topic[]) assert.ok(angleFor(t, "photo", 3).length <= 300);
});
