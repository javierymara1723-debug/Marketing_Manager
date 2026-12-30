import { test } from "node:test";
import assert from "node:assert/strict";
import {
  angleFor, assignTimes, AUTOPILOT_SLOTS, chooseTopics, cityFor, freshReelBatches, looksFinished, pickShowcase, readSettings, showcaseKind, showcaseLanguage, nextFill, REEL_MIN_CLIPS, reusePhotos, topUpClips, type ReusableFile, scoresFromGroups, stockBySystem, type Stock,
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

test("fresh reel coverage follows the 30-second test on each batch of at most four files", () => {
  const s = stock({ shingles: { v: 3 }, metal: { v: 7 }, flat: { v: 6 }, tile: { v: 1 } });
  s.get("tile")!.videos[0]!.seconds = 120;
  assert.equal(freshReelBatches(s.get("shingles")!), 1);
  assert.equal(freshReelBatches(s.get("metal")!), 2);
  assert.equal(freshReelBatches(s.get("flat")!), 1);
  assert.equal(freshReelBatches(s.get("tile")!), 1);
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

async function setup(opts: { badSpanish?: boolean; failVideo?: boolean; finished?: number; boards?: { id: string; name: string }[]; usedUp?: boolean } = {}) {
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
  async function file(system: string, kind: "photo" | "video", description = system, score = 80) {
    const m = await studio.registerMedia({ driveFileId: `d${++n}`, name: `${system}-${n}.${kind === "video" ? "mp4" : "jpg"}`, mimeType: kind === "video" ? "video/mp4" : "image/jpeg" });
    await studio.startAnalysis(m.id);
    await studio.setMediaSource(m.id, `src${n}`, kind === "video" ? 15 : 0);
    await studio.finishAnalysis(m.id, { keep: true, score, description, roofSystem: system, reason: null });
  }
  for (let i = 0; i < (opts.finished ?? 0); i++) await file("metal", "photo", `Finished standing seam metal roof on a home, clean lines, view ${i}`, 90 - i);
  // A reel needs 4 different clips (George, Dec 30 2026), so the library that posts from old files has 4 of each.
  for (const s of ["shingles", "metal"]) for (let i = 0; i < (opts.usedUp ? 4 : 3); i++) await file(s, "video");
  for (const s of ["shingles", "metal", "stone_coated", "tpo", "gutters", "flat"]) await file(s, "photo");
  if (opts.usedUp) for (const sys of ["shingles", "metal", "flat"]) for (let i = 0; i < 5; i++) await file(sys, "photo");
  const posted = new Map<string, string>();
  const covers = new Map<string, { at: string; mediaIds: string[] }[]>();
  const started: { mediaIds: string[]; platforms: Platform[]; angle: string | null; skip?: { platform: Platform; language: Language }[]; reuse?: boolean }[] = [];
  const autopilot = new Autopilot({
    repo,
    now: () => now,
    pinterestBoards: opts.boards ? async () => opts.boards! : undefined,
    planner,
    pipeline: {
      // usedUp: every file was in a post before, except shingle videos never used (the library of Dec 25 2026).
      pickable: async () => (await repo.listMedia("selected")).filter((m) => !opts.usedUp || (m.roofSystem === "shingles" && m.kind === "video" && !posted.has(m.id))).map((m) => ({ ...m, similar: 0 })),
      ...(opts.usedUp ? { reusable: async () => (await repo.listMedia("selected")).map((m) => ({ ...m, usedAt: posted.get(m.id) ?? (m.roofSystem === "shingles" && m.kind === "video" ? null : "2026-12-01T12:00:00Z"), covers: covers.get(m.id) ?? [] })) } : {}),
      showcasable: () => repo.listMedia("selected"),
      startPosts: async (input) => {
        started.push(input);
        for (const id of input.mediaIds) posted.set(id, new Date(now).toISOString());
        covers.set(input.mediaIds[0]!, [...(covers.get(input.mediaIds[0]!) ?? []), { at: new Date(now).toISOString(), mediaIds: input.mediaIds }]);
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
  for (const t of Object.keys(ANGLES) as Topic[]) assert.ok(angleFor(t, "photo", 3, "Rio Grande City").length <= 450 && angleFor(t, "photo", 3, "Rio Grande City").endsWith("unless the facts say so."));
});

// ---------------------------------------------------------------- Instagram showcase (George, Dec 9)

test("showcase: only finished-looking roofs, no damage, crew or tear-off", () => {
  assert.ok(looksFinished("Finished standing seam metal roof on a two-story home, clean ridge"));
  assert.ok(looksFinished("Newly installed architectural shingle roof, after photo"));
  assert.ok(!looksFinished("Crew installing underlayment on a metal roof"));
  assert.ok(!looksFinished("Finished section next to hail damage"));
  assert.ok(!looksFinished(null));
});

test("showcase: takes turns photo EN, reel ES, reel EN, photo ES; a reel is never the Trial Reel language", () => {
  const days = ["2026-12-08", "2026-12-09", "2026-12-10", "2026-12-11"];
  assert.deepEqual(days.map((d) => `${showcaseKind(d)} ${showcaseLanguage(d)}`), ["photo en", "reel es", "reel en", "photo es"]);
  for (const d of days) if (showcaseKind(d) === "reel") assert.notEqual(showcaseLanguage(d), Number(d.slice(-2)) % 2 === 1 ? "en" : "es");
});

test("showcase: best finished photos of the system with the most, not repeating, falls back to a photo post", () => {
  const ph = (id: string, roofSystem: string, score: number, description = "Finished roof, clean lines") => ({ id, kind: "photo" as const, roofSystem, score, description, sourceId: "s" + id });
  const photos = [
    ph("m1", "metal", 95), ph("m2", "metal", 90), ph("m3", "metal", 85), ph("m4", "metal", 60), ph("m5", "metal", 99, "Torn shingles"),
    ph("s1", "shingles", 88), ph("t1", "tile", 99),
  ];
  const reel = pickShowcase({ day: "2026-12-09", photos, shown: new Set(), lastTopic: null })!;
  assert.deepEqual(reel, { topic: "metal", kind: "reel", mediaIds: ["m1", "m2", "m3"] });
  // Metal was last: shingles gets the photo post.
  assert.deepEqual(pickShowcase({ day: "2026-12-08", photos, shown: new Set(), lastTopic: "metal" }), { topic: "shingles", kind: "photo", mediaIds: ["s1"] });
  // Reel day without 3 fresh finished photos of one system: a photo post instead.
  assert.deepEqual(pickShowcase({ day: "2026-12-09", photos, shown: new Set(["m1", "m2"]), lastTopic: null }), { topic: "shingles", kind: "photo", mediaIds: ["s1"] });
  assert.equal(pickShowcase({ day: "2026-12-09", photos: [ph("t1", "tile", 99)], shown: new Set(), lastTopic: null }), null);
});

test("showcase in autopilot: one extra Instagram post in one language at its own time, its photos kept out of the other pieces", async () => {
  try {
    setConnectedNetworks(["facebook", "tiktok", "youtube", "gmb", "instagram"]);
    const { autopilot, started, repo } = await setup({ finished: 6 });
    await autopilot.set({ on: true }, "george");
    await autopilot.run();
    const v = await autopilot.view();
    const show = v.days[0].pieces.find((p) => p.showcase)!;
    assert.ok(show, JSON.stringify(v.days[0].skipped));
    // Dec 8: photo post in English, a carousel of the 4 best finished metal photos.
    assert.equal(show.kind, "photo");
    assert.equal(show.onlyLang, "en");
    assert.equal(show.mediaIds.length, 4);
    assert.equal(fmt(Date.parse(show.at.en!)), "12:25 PM");
    const s = started.find((x) => x.mediaIds[0] === show.mediaIds[0])!;
    assert.deepEqual(s.platforms, ["instagram_post"]);
    assert.match(s.angle!, /finished metal roof/);
    // 5 roof systems still made; Instagram photo posts stay within 2 a day.
    assert.equal(v.days[0].pieces.filter((p) => !p.showcase).length, 5);
    assert.equal(started.filter((x) => x.platforms.includes("instagram_post")).length, 2);
    for (const p of v.days[0].pieces.filter((p) => !p.showcase)) assert.ok(!p.mediaIds.some((m) => show.mediaIds.includes(m)));
    await autopilot.run();
    const ig = (await repo.listPosts()).filter((p) => p.platform === "instagram_post" && p.mediaIds[0] === show.mediaIds[0]);
    assert.deepEqual(ig.map((p) => [p.language, p.status]), [["en", "scheduled"]]);
    // Turned off: the next day has none.
    await autopilot.set({ showcase: false }, "george");
    await autopilot.build("2026-12-09", await autopilot.settings());
    assert.ok(!(await autopilot.days())["2026-12-09"]!.pieces.some((p) => p.showcase));
  } finally {
    setConnectedNetworks(null);
  }
});

test("Valley cities take turns: each piece of a day names a different city, the next day moves on", () => {
  const day = ["2026-12-10", "2026-12-10", "2026-12-10", "2026-12-10", "2026-12-10"].map((d, i) => cityFor(d, i));
  assert.equal(new Set(day).size, 5);
  assert.notEqual(cityFor("2026-12-11", 0), cityFor("2026-12-10", 0));
  assert.match(angleFor("metal", "photo", 0, "Pharr"), /Name Pharr .* first line/);
});

// ---------------------------------------------------------------- Pinterest (George, Dec 16 2026)

test("Pinterest in autopilot: one finished-job pin a day, on Pinterest only, in the evening, not the showcase's photo", async () => {
  try {
    setConnectedNetworks(["facebook", "tiktok", "youtube", "gmb", "instagram", "pinterest"]);
    const boards = [{ id: "111", name: "Shingles Roof System" }, { id: "222", name: "Standing Seam Metal Roof System" }];
    const { autopilot, started, repo } = await setup({ finished: 6, boards });
    await autopilot.set({ on: true }, "george");
    await autopilot.run();
    const v = await autopilot.view();
    const pins = v.days[0].pieces.filter((p) => p.pin);
    assert.equal(pins.length, 1, JSON.stringify(v.days[0].skipped));
    const pin = pins[0]!;
    assert.equal(pin.topic, "metal");
    assert.equal(pin.mediaIds.length, 1);
    // Dec 8: the showcase is English, so the pin is Spanish.
    assert.equal(pin.onlyLang, "es");
    assert.equal(fmt(Date.parse(pin.at.es!)), "8:05 PM");
    const show = v.days[0].pieces.find((p) => p.showcase)!;
    assert.ok(!show.mediaIds.includes(pin.mediaIds[0]!));
    const s = started.find((x) => x.platforms.includes("pinterest_pin"))!;
    assert.deepEqual(s.platforms, ["pinterest_pin"]);
    assert.match(s.angle!, /^A Pinterest pin of a finished metal roof/);
    // No other piece goes to Pinterest, and the 5 roof systems are still made.
    assert.equal(started.filter((x) => x.platforms.includes("pinterest_pin")).length, 1);
    assert.equal(v.days[0].pieces.filter((p) => !p.pin && !p.showcase).length, 5);
    await autopilot.run();
    const sentPins = (await repo.listPosts()).filter((p) => p.platform === "pinterest_pin");
    assert.deepEqual(sentPins.map((p) => [p.language, p.status]), [["es", "scheduled"]]);
    // Not pinned again the next day.
    await autopilot.build("2026-12-09", await autopilot.settings());
    const next = (await autopilot.days())["2026-12-09"]!.pieces.find((p) => p.pin)!;
    assert.notEqual(next.mediaIds[0], pin.mediaIds[0]);
    // Box unticked: no pin.
    await autopilot.set({ pinterest: false }, "george");
    await autopilot.build("2026-12-10", await autopilot.settings());
    assert.ok(!(await autopilot.days())["2026-12-10"]!.pieces.some((p) => p.pin));
  } finally {
    setConnectedNetworks(null);
  }
});

test("Pinterest: no pin while Metricool doesn't show Pinterest, or no board fits the finished photos", async () => {
  try {
    setConnectedNetworks(["facebook", "tiktok", "youtube", "gmb", "instagram"]);
    const a = await setup({ finished: 2, boards: [{ id: "1", name: "Standing Seam Metal Roof System" }] });
    await a.autopilot.set({ on: true }, "george");
    await a.autopilot.run();
    assert.ok(!a.started.some((x) => x.platforms.includes("pinterest_pin")));
    setConnectedNetworks(["facebook", "pinterest"]);
    const b = await setup({ finished: 2, boards: [{ id: "1", name: "Ideas for the House" }] });
    await b.autopilot.set({ on: true }, "george");
    await b.autopilot.run();
    assert.ok(!b.started.some((x) => x.platforms.includes("pinterest_pin")));
    assert.match(JSON.stringify((await b.autopilot.days())["2026-12-08"]!.skipped), /Pinterest pin: no Pinterest board matches/);
  } finally {
    setConnectedNetworks(null);
  }
});

// ---------------------------------------------------------------- the day is always full (George, Dec 25 2026)

test("no new footage left: every day still has 5 pieces, 2 of them reels, at all ten times", async () => {
  // George, Dec 25 2026: "no matter what, the day has to be full every day. If we have to reuse and repackage videos, then we can."
  const { autopilot, started, setNow } = await setup({ usedUp: true });
  await autopilot.set({ on: true, showcase: false }, "george");
  for (let d = 0; d < 7; d++) {
    setNow(NOW + d * 86400e3);
    await autopilot.run();
    await autopilot.run();
    const day = dayOf(NOW + (d + 1) * 86400e3);
    const rec = (await autopilot.days())[day]!;
    assert.equal(rec.pieces.length, 5, `${day}: ${JSON.stringify(rec.skipped)}`);
    assert.equal(rec.pieces.filter((p) => p.kind === "reel").length, 2, day);
    assert.equal(new Set(rec.pieces.flatMap((p) => Object.values(p.at))).size, 10, `${day}: ten different times`);
    const ids = rec.pieces.flatMap((p) => p.mediaIds);
    assert.equal(new Set(ids).size, ids.length, "no file twice in a day");
  }
  // The reel maker is told, so it looks for a new opening and a new mix.
  assert.ok(started.some((x) => x.platforms.includes("tiktok_video") && x.reuse));
  assert.ok(!started[0]!.reuse, "new footage goes first and keeps the normal rules");
});

test("a day that already has one reel is filled up around it, and so are today's empty times", async () => {
  const { autopilot, repo, setNow } = await setup({ usedUp: true });
  await autopilot.set({ on: true, showcase: false }, "george");
  await autopilot.run();
  await autopilot.run();
  // What Dec 24 and 25 looked like: one shingles reel in the morning, nothing else.
  const days = (await repo.getSetting("autopilot_days")) as any;
  const rec = days["2026-12-08"];
  const gone = rec.pieces.splice(1);
  for (const p of gone) for (const id of p.postIds) { const x = (await repo.getPost(id))!; const from = x.status; x.status = "rejected"; await repo.updatePost(x, from); }
  const at = { en: "2026-12-08T13:30:00.000Z", es: "2026-12-08T16:30:00.000Z" };
  rec.pieces[0].at = at;
  for (const id of rec.pieces[0].postIds) { const x = (await repo.getPost(id))!; x.scheduledFor = at[x.language as Language]; await repo.updatePost(x, x.status); }
  await repo.setSetting("autopilot_days", days);
  setNow(NOW + 2 * 3600e3);
  await autopilot.run();
  const full = (await autopilot.days())["2026-12-08"]!;
  assert.equal(full.pieces.length, 5, JSON.stringify(full.skipped));
  // The next day at noon, with only the morning's piece again: the afternoon gets filled.
  const again = (await repo.getSetting("autopilot_days")) as any;
  again["2026-12-08"].pieces.splice(1);
  await repo.setSetting("autopilot_days", again);
  for (const p of await repo.listPosts()) if (!rec.pieces[0].postIds.includes(p.id)) { const from = p.status; p.status = "rejected"; await repo.updatePost(p, from); }
  const noon = Date.parse("2026-12-08T17:30:00Z"); // 11:30 AM Central
  setNow(noon);
  await autopilot.run();
  const today = (await autopilot.days())["2026-12-08"]!;
  assert.ok(today.pieces.length >= 3, JSON.stringify(today));
  for (const p of today.pieces.slice(1)) for (const t of Object.values(p.at)) assert.ok(Date.parse(t!) >= noon + 75 * 60e3, "far enough ahead to be made");
});

test("reels that keep failing stop after a few tries (each one costs voice credits)", async () => {
  const { autopilot, started, setNow } = await setup({ usedUp: true, failVideo: true });
  await autopilot.set({ on: true, showcase: false }, "george");
  for (let h = 0; h < 8; h++) { setNow(NOW + h * 61 * 60e3); await autopilot.run(); await autopilot.run(); }
  const forDay = (await autopilot.days())["2026-12-08"]!.pieces.length;
  assert.ok(forDay <= 10, `${forDay} pieces tried`);
  assert.ok(started.length <= 15);
});

test("a repackaged photo post opens on another photo, or shows other photos behind it, never the same post", () => {
  const ph = (id: string, covers: string[][] = []): ReusableFile => ({ id, kind: "photo", roofSystem: "tile", duration: 0, score: 80, usedAt: "2026-12-01T00:00:00Z", covers: covers.map((mediaIds) => ({ at: "2026-12-01T00:00:00Z", mediaIds })) });
  assert.equal(reusePhotos([ph("a", [["a"]]), ph("b")])[0], "b");
  assert.deepEqual(reusePhotos([ph("a", [["a"]]), ph("b", [["b"]])]), ["a", "b"]);
  assert.deepEqual(reusePhotos([ph("a", [["a"]])]), [], "the only photo, already posted alone");
});

// ---------------------------------------------------------------- more clips per reel (George, Dec 30 2026)

const clip = (id: string, roofSystem: string, duration: number, usedAt: string | null = "2026-12-01T00:00:00Z"): ReusableFile =>
  ({ id, kind: "video", roofSystem, duration, score: 80, usedAt, covers: [], footage: { state: "ok", standingSeam: roofSystem === "metal" } });

test("a reel is made from at least 4 different clips: one long clip never fills it", () => {
  // George, Dec 30 2026, about a gutters Short: "it's the same clip, just with different zoom. We need to have different clips."
  const ask = { onDay: [], taken: new Set<string>(), lastUsed: {}, reelsLeft: 1, extraReelsLeft: 0, photoOk: true };
  const five = ["b", "c", "d", "e", "f"].map((id) => clip(id, "gutters", 15));
  assert.equal(nextFill({ ...ask, files: [clip("a", "gutters", 70), ...five] })!.media.length, 6, "70 seconds in one clip doesn't stop the search");
  // A system short on clips: another system gets the reel, and it gets a photo post.
  const photo: ReusableFile = { ...clip("p", "gutters", 0), kind: "photo" };
  const shingles = ["s1", "s2", "s3", "s4"].map((id) => clip(id, "shingles", 15));
  const few = [clip("a", "gutters", 70), clip("b", "gutters", 15), photo];
  const reel = nextFill({ ...ask, lastUsed: { shingles: "2026-12-29" }, files: [...few, ...shingles] })!;
  assert.deepEqual([reel.topic, reel.kind, reel.media.length], ["shingles", "reel", 4]);
  const post = nextFill({ ...ask, files: few })!;
  assert.deepEqual([post.topic, post.kind], ["gutters", "photo"]);
  // The day still has to be full: with nothing else to post, the system with the most clips gets the reel.
  assert.deepEqual(nextFill({ ...ask, files: few, photoOk: false })!.media.length, 2);
});

test("a system with too few new clips is topped up with older ones, new ones first, and never made from under 4", () => {
  const files = [clip("new", "gutters", 40, null), ...["o1", "o2", "o3", "o4", "o5", "o6"].map((id, i) => clip(id, "gutters", 15, `2026-12-0${i + 1}T00:00:00Z`)), clip("x", "tile", 40)];
  assert.deepEqual(topUpClips(["new"], "gutters", files, new Set(["o1"])), ["new", "o2", "o3", "o4", "o5", "o6"]);
  assert.deepEqual(topUpClips(["1", "2", "3", "4"], "gutters", files, new Set()), ["1", "2", "3", "4"], "enough new clips keep the normal rules");
  const stock = stockBySystem([{ id: "new", kind: "video", roofSystem: "gutters", duration: 40, score: 80 }]);
  const ask = { stock, lastUsed: {}, lastReel: {}, topicsPerDay: 5, reelsPerDay: 2, scores: null };
  assert.equal(chooseTopics({ ...ask, clips: { gutters: REEL_MIN_CLIPS } }).picked[0]!.kind, "reel");
  const none = chooseTopics({ ...ask, clips: { gutters: 3 } });
  assert.equal(none.picked.length, 0);
  assert.match(none.skipped.find((x) => x.topic === "gutters")!.why, /Only 3 different/);
});

test("footage rules still hold when repackaging: metal reels only from standing seam clips that were looked at", () => {
  const v = (id: string, state: "ok" | "waiting" | "no", standingSeam: boolean): ReusableFile => ({ id, kind: "video", roofSystem: "metal", duration: 40, score: 80, usedAt: "2026-12-01T00:00:00Z", covers: [], footage: { state, standingSeam } });
  const ask = { onDay: [], taken: new Set<string>(), lastUsed: {}, reelsLeft: 1, extraReelsLeft: 0, photoOk: true };
  assert.equal(nextFill({ ...ask, files: [v("deck", "no", false), v("new", "waiting", false), v("exposed", "ok", false)] }), null);
  assert.deepEqual(nextFill({ ...ask, files: [v("deck", "no", false), v("seam", "ok", true)] })!.media, ["seam"]);
});

test("the app stopped while a piece was being sent: what went out counts, the rest is sent, nothing twice", async () => {
  // Dec 26 2026: a photo post went to Metricool, the app stopped before saving that, and the day was logged as one piece short.
  const { repo, studio, autopilot, sent } = await setup();
  await autopilot.set({ on: true, showcase: false }, "george");
  await autopilot.run();
  const day = Object.values(await autopilot.days())[0]!;
  const [all, part] = day.pieces;
  const send = async (id: string, at: string) => { await studio.approve(id, "autopilot", at); await studio.markSending(id); await studio.markScheduled(id, `mc-${id}`); };
  for (const id of all!.postIds) await send(id, all!.at[(await repo.getPost(id))!.language]!);
  const [first, second] = part!.postIds;
  await send(first!, part!.at[(await repo.getPost(first!))!.language]!);
  await studio.approve(second!, "autopilot", part!.at[(await repo.getPost(second!))!.language]!);
  await autopilot.run();
  const after = (await autopilot.days())[day.day]!;
  assert.equal(after.pieces[0]!.state, "sent");
  assert.equal(after.pieces[1]!.state, "sent");
  for (const id of [...all!.postIds, first!]) assert.ok(!sent.includes(id), "never sent twice");
  for (const id of part!.postIds.slice(1)) assert.equal(sent.filter((x) => x === id).length, 1);
});
