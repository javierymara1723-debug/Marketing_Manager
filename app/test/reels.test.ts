import { REEL_LAYOUT } from "../src/domain/safeArea.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { estimateWords, parseWordLine, splitSentences, type Word } from "../src/integrations/vidiq.ts";
import { cleanHook, KIT_FILES, FootageError, NO_VOICE, pickShots, planCuts, ReelMaker, sameMix, twinOf, writeScript, type ClipUse, type ReelDeps } from "../src/reels/marvaReel.ts";
import type { MediaItem } from "../src/domain/types.ts";
import type { ReelRenderRecipe } from "../src/domain/reelRecipe.ts";
import { readReelRules } from "../src/domain/reelRules.ts";
import { localBody } from "../src/reels/localBody.ts";
import type { MarvaReelPlan } from "../src/integrations/renderer.ts";

const NOW = new Date("2026-12-04T12:00:00Z");
const mk = (kind: "photo" | "video", duration: number, i: number): MediaItem => ({
  id: `m${i}`, driveFileId: `d${i}`, name: "x", kind, mimeType: "", status: "selected", score: 90, description: `Crew fastening seams ${i}`,
  roofSystem: "flat", rejectReason: null, sourceId: `src${i}`, duration, createdAt: "", updatedAt: "",
});
// The approved flat-roof English voiceover, as vidIQ timed it.
const EN = "0.04 This 0.22 is 0.40 how 0.50 a 0.68 flat 0.96 roof 1.18 gets 1.44 locked 1.76-2.14 down. 2.68 Our 2.84 crew 3.06 rolls 3.44 the 3.64 membrane 3.92 out 4.24 over 4.54 the 4.74 new 4.94-5.36 boards. 5.98 Then 6.20 every 6.62 seam 6.94 gets 7.18 fastened 7.68 with 7.82 plates 8.16 and 8.36 screws, 8.98 row 9.34 by 9.54 row, 10.14 so 10.36 the 10.50 wind 10.76 can't 11.16 lift 11.36-11.56 it. 12.08 Ask 12.28 your 12.48 roofer 12.74 how 12.96 your 13.24 flat 13.52 roof 13.70 is 13.94 fastened 14.34 at 14.48 the 14.58-14.86 seams. 15.46 Call 15.78 us 16.18 for 16.56 a 16.68 free 16.92-17.38 inspection.";

test("vidIQ word lines parse into timed words", () => {
  const w = parseWordLine(EN);
  assert.equal(w.length, 55);
  assert.deepEqual(w[0], [0.04, 0.22, "This"]);
  assert.deepEqual(w[8], [1.76, 2.14, "down."]);
});

test("cuts land on sentence starts, 1 s or more apart, none in the last second", () => {
  const cuts = planCuts(parseWordLine(EN), 17.79);
  assert.ok(cuts.includes(2.68) && cuts.includes(5.98) && cuts.includes(12.08) && cuts.includes(15.46), String(cuts));
  for (let i = 1; i < cuts.length; i++) assert.ok(cuts[i]! - cuts[i - 1]! >= 1.0);
  assert.ok(cuts.at(-1)! < 16.79);
  assert.ok(cuts.length >= 6 && cuts.length <= 10, String(cuts.length));
});

test("hooks are trimmed to safe caps lines", () => {
  assert.equal(cleanHook("how a flat roof\\ngets {locked} down"), "HOW A FLAT ROOF\nGETS LOCKED DOWN");
});

test("shots never reuse a section in the reel or within 90 days in the same language", () => {
  const media = [mk("video", 10, 1), mk("video", 30, 2), mk("photo", 0, 3)];
  const needs = Array.from({ length: 6 }, () => ({ seconds: 2, motion: "pushin" as const, speed: 1 as const, flash: false }));
  const old: ClipUse[] = [{ driveId: "d1", language: "en", start: 0, end: 9.9, at: "2026-11-20T00:00:00Z" }];
  const { shots, used } = pickShots(media, needs, "en", old, NOW);
  assert.equal(shots.length, 6);
  assert.ok(!shots.some((s) => s.sourceId === "src1"), "d1 was used 2 weeks ago in English");
  const v2 = used.filter((u) => u.driveId === "d2");
  for (let i = 0; i < v2.length; i++)
    for (let j = i + 1; j < v2.length; j++) assert.ok(v2[i]!.end <= v2[j]!.start || v2[j]!.end <= v2[i]!.start);
  // Spanish may use the same English section; and after 90 days English may too.
  assert.ok(pickShots(media, needs.slice(0, 2), "es", old, NOW).shots.some((s) => s.sourceId === "src1"));
  assert.ok(pickShots(media, needs.slice(0, 2), "en", old, new Date("2027-03-01T00:00:00Z")).shots.some((s) => s.sourceId === "src1"));
  assert.throws(() => pickShots([mk("video", 3, 1)], needs, "en", [], NOW), /Not enough fresh footage/);
});

function deps(over: Partial<ReelDeps> = {}) {
  const settings = new Map<string, unknown>();
  const plans: MarvaReelPlan[] = [];
  const uploads: string[] = [];
  const spoken: string[] = [];
  const d: ReelDeps = {
    drive: {
      download: async (id) => Buffer.from(id),
      listAudio: async () => [{ id: "trackA", name: "01_Valle_en_Marcha.wav" }, { id: "trackB", name: "04_Cuadrilla_Lista.wav" }],
    },
    renderer: {
      upload: async (b) => {
        const id = b.toString();
        uploads.push(id);
        const audio = id !== KIT_FILES.logo;
        const seconds = id === KIT_FILES.intro ? 1.6 : id === KIT_FILES.outro ? 2.5 : id === "VOICE" ? 17.79 : 60;
        return { sourceId: `s_${id}`, width: null, height: null, duration: seconds, hasAudio: audio, isImage: !audio, isAudio: audio, beatPeriod: 0.395, beatPhase: 0.07 };
      },
      submit: async (p) => (plans.push(p), `job${plans.length}`),
    },
    voice: { speak: async (s) => (spoken.push(s), { audioUrl: "https://assets.vidiq.com/v.mp3", seconds: 17.79, words: parseWordLine(EN) as Word[] }) },
    writer: { script: async (r) => ({ hook: "HOW A FLAT ROOF\\nGETS LOCKED DOWN", script: r.language === "en" ? EN.replace(/[\d.-]+ /g, "") : "Así se asegura un techo plano. Nuestro equipo extiende la membrana sobre las tablas nuevas. Luego cada costura se fija con placas y tornillos, fila por fila. Pregúntale a tu techero cómo está fijado tu techo. Llámanos para una inspección gratis." }) },
    settings: { get: async (k) => settings.get(k) ?? null, set: async (k, v) => void settings.set(k, v) },
    fetch: (async () => new Response("VOICE")) as typeof fetch,
    now: () => NOW,
    ...over,
  };
  return { d, settings, plans, uploads, spoken };
}

test("a reel: kit uploaded once, fresh music per reel, plan in the approved shape", async () => {
  const h = deps();
  const maker = new ReelMaker(h.d);
  const media = [mk("video", 30, 1), mk("video", 30, 2), mk("video", 30, 3)];
  await maker.make({ media, language: "en", caption: "Seams fastened row by row.", hook: "", guide: "", hookSeconds: 8 });
  await maker.make({ media, language: "es", caption: "Costuras fijadas.", hook: "", guide: "" });
  const [en, es] = h.plans;
  assert.equal(h.uploads.filter((u) => u === KIT_FILES.intro).length, 1, "intro uploaded once");
  assert.notEqual(en!.musicSourceId, es!.musicSourceId, "different track per language");
  assert.equal(en!.shots.length, en!.cuts.length + 3);
  assert.equal(en!.shots[0]!.motion, "punch");
  assert.equal(en!.shots[0]!.flash, false, "the first frame is a roof shot, not a white flash (it becomes the cover)");
  assert.equal(en!.shots.at(-1)!.motion, "pullout");
  assert.equal(en!.hook, "HOW A FLAT ROOF\nGETS LOCKED DOWN");
  assert.equal(en!.beatPeriod, 0.395);
  // George's rule (Dec 23, 2026): new reels keep words and logos where Instagram and Facebook don't cover them.
  assert.deepEqual([en!.layout, es!.layout], [REEL_LAYOUT, REEL_LAYOUT]);
  assert.equal(en!.hookUntil, 2.14);
  const usage = h.settings.get("clip_usage") as ClipUse[];
  assert.equal(usage.filter((u) => u.language === "en").length, en!.shots.length);
});

test("a script that breaks a posting rule is refused before any credits are spent", async () => {
  const h = deps({ writer: { script: async () => ({ hook: "FREE ROOF", script: "Insurance will pay for your new roof, we file your claim. Call us for a free inspection." }) } });
  await assert.rejects(new ReelMaker(h.d).make({ media: [mk("video", 30, 1)], language: "en", caption: "", hook: "", guide: "" }), /broke a rule/);
  assert.equal(h.spoken.length, 0);
});

test("word times estimated from sentence starts stay close to the real ones", () => {
  const real = parseWordLine(EN);
  const text = real.map((w) => w[2]).join(" ");
  const lines = splitSentences(text);
  assert.equal(lines.length, 5);
  let k = 0;
  const timed = lines.map((l) => { const start = real[k]![0]; k += l.split(" ").length; return { text: l, start }; });
  const est = estimateWords(timed, 17.79);
  assert.equal(est.length, real.length);
  const err = est.map((w, i) => Math.abs(w[0] - real[i]![0]));
  assert.ok(Math.max(...err) < 0.8, `max ${Math.max(...err)}`);
  assert.ok(err.reduce((a, b) => a + b) / err.length < 0.3, `mean ${err.reduce((a, b) => a + b) / err.length}`);
});

test("a voiceover is paid for once: a later failure reuses it", async () => {
  let fail = true;
  const h = deps();
  const submit = h.d.renderer.submit;
  h.d.renderer.submit = async (p) => { if (fail) throw new Error("renderer down"); return submit(p); };
  const maker = new ReelMaker(h.d);
  const input = { media: [mk("video", 30, 1), mk("video", 30, 2)], language: "en" as const, caption: "c", hook: "", guide: "" };
  await assert.rejects(maker.make(input), /renderer down/);
  fail = false;
  await maker.make(input);
  assert.equal(h.spoken.length, 1);
});

test("too little footage fails before the voice is paid for; more clips reuse the same voice", async () => {
  const h = deps();
  const maker = new ReelMaker(h.d);
  const input = { media: [mk("video", 3, 1)], language: "en" as const, caption: "c", hook: "", guide: "" };
  await assert.rejects(maker.make(input), /Not enough fresh footage/);
  assert.equal(h.spoken.length, 0, "no credits spent");
  await maker.make({ ...input, media: [mk("video", 30, 1), mk("video", 30, 2)] });
  await maker.make({ ...input, media: [mk("video", 30, 3), mk("video", 30, 4)] });
  assert.equal(h.spoken.length, 1, "same words, new clips: voice reused");
});

test("footage is held by a draft reel, freed if it fails, and used for 90 days once approved", async () => {
  const h = deps();
  const maker = new ReelMaker(h.d);
  const media = [mk("video", 30, 1), mk("video", 30, 2)];
  const job = await maker.make({ media, language: "en", caption: "a", hook: "", guide: "" });
  const held = () => (h.settings.get("clip_usage") as ClipUse[]).filter((u) => u.job === job);
  assert.ok(held().length > 0 && held().every((u) => u.pending));
  await maker.release(job);
  assert.equal(held().length, 0);
  const job2 = await maker.make({ media, language: "en", caption: "b", hook: "", guide: "" });
  await maker.commit(job2);
  assert.ok((h.settings.get("clip_usage") as ClipUse[]).filter((u) => u.job === job2).every((u) => !u.pending));
});

test("a reel remade after its words changed frees the footage the old one held (Spanish isn't starved)", async () => {
  const h = deps();
  const maker = new ReelMaker(h.d);
  const media = [mk("video", 30, 1), mk("video", 30, 2)];
  // Each edit makes the reel again; without this the old versions would keep their footage for 2 days.
  let job = await maker.make({ media, language: "es", caption: "uno", hook: "", guide: "", liveJobs: new Set() });
  for (const caption of ["dos", "tres", "cuatro", "cinco", "seis"])
    job = await maker.make({ media, language: "es", caption, hook: "", guide: "", liveJobs: new Set() });
  assert.ok(job);
  // The same edits without knowing which reels are live run out of footage.
  const h2 = deps();
  const m2 = new ReelMaker(h2.d);
  await assert.rejects((async () => { for (const caption of ["uno", "dos", "tres", "cuatro", "cinco", "seis"]) await m2.make({ media, language: "es", caption, hook: "", guide: "" }); })(), /Not enough fresh footage/);
});

test("running out of footage says how much is left and how much is needed", () => {
  const v = mk("video", 10, 1);
  const used = [{ driveId: v.driveFileId, language: "es" as const, start: 0, end: 6, at: NOW.toISOString() }];
  const needs = Array.from({ length: 4 }, () => ({ seconds: 2, motion: "pushin" as const, speed: 1 as const, flash: false }));
  try {
    pickShots([v], needs, "es", used, NOW);
    assert.fail("should throw");
  } catch (err) {
    assert.match((err as Error).message, /Spanish reel.*about 4 s.*needs about 10 s.*add 1 or 2 more videos/);
    assert.match((err as FootageError).detail, /4s left \(1 approved sections, 0 drafts\)/);
  }
});

test("Spanish can reuse a section after 14 days; English waits 90", () => {
  const v = mk("video", 4, 1);
  const needs = [{ seconds: 2, motion: "pushin" as const, speed: 1 as const, flash: false }];
  const at = new Date(NOW.getTime() - 15 * 86_400_000).toISOString();
  const used = (language: "en" | "es"): ClipUse[] => [{ driveId: v.driveFileId, language, start: 0, end: 4, at, job: "j", pending: false }];
  assert.equal(pickShots([v], needs, "es", used("es"), NOW).shots.length, 1);
  assert.throws(() => pickShots([v], needs, "en", used("en"), NOW), /last 90 days/);
  const recent = [{ ...used("es")[0]!, at: new Date(NOW.getTime() - 5 * 86_400_000).toISOString() }];
  assert.throws(() => pickShots([v], needs, "es", recent, NOW), /last 14 days/);
});

test("Spanish reuses a recent clip only with a shifted section, never the same frames", () => {
  const v = mk("video", 8, 1);
  const needs = Array.from({ length: 2 }, () => ({ seconds: 2, motion: "pushin" as const, speed: 1 as const, flash: false }));
  const at = new Date(NOW.getTime() - 2 * 86_400_000).toISOString();
  const prior: ClipUse[] = [
    { driveId: v.driveFileId, language: "es", start: 0.2, end: 2.6, at, job: "a", pending: false },
    { driveId: v.driveFileId, language: "es", start: 2.6, end: 5.0, at, job: "a", pending: false },
    { driveId: v.driveFileId, language: "es", start: 5.0, end: 7.4, at, job: "a", pending: false },
  ];
  const { used } = pickShots([v], needs, "es", prior, NOW);
  assert.equal(used.length, 2);
  for (const u of used) {
    for (const p of prior) assert.ok(Math.min(u.end, p.end) - Math.max(u.start, p.start) <= 0.5 * (u.end - u.start) + 1e-9);
    assert.ok(!prior.some((p) => p.start === u.start && p.end === u.end));
  }
  assert.ok(used[0]!.end <= used[1]!.start || used[1]!.end <= used[0]!.start, "no overlap inside one reel");
  assert.throws(() => pickShots([v], needs, "en", prior.map((p) => ({ ...p, language: "en" as const })), NOW), /Not enough fresh footage/);
});

test("English and Spanish reels of the same clips never use the same mix", () => {
  // George, Dec 7: same files are fine, but posted an hour apart the two must not look like one reel in two languages.
  const media = [mk("video", 30, 1), mk("video", 30, 2), mk("video", 30, 3)];
  const needs = Array.from({ length: 9 }, () => ({ seconds: 2, motion: "pushin" as const, speed: 1 as const, flash: false }));
  const en = pickShots(media, needs, "en", [], NOW).used.map((u) => ({ ...u, job: "en1", pending: true }));
  const twin = twinOf(en, media, "es", NOW);
  assert.equal(twin.length, en.length);
  const es = pickShots(media, needs, "es", en, NOW, twin).used;
  assert.ok(!sameMix(es, en), "Spanish reel repeats the English mix");
  const order = (x: ClipUse[]) => x.map((u) => u.driveId).join(",");
  assert.notEqual(order(es), order(en), "clips come in a different order");
  for (const u of es) for (const e of en.filter((x) => x.driveId === u.driveId))
    assert.ok(Math.min(u.end, e.end) <= Math.max(u.start, e.start), "fresh footage allows different sections");
  // Without the twin (the old behaviour) both languages picked the exact same mix.
  assert.ok(sameMix(pickShots(media, needs, "es", en, NOW).used, en));
  // One clip only: still different sections.
  const one = [mk("video", 40, 4)];
  const n4 = needs.slice(0, 4);
  const en1 = pickShots(one, n4, "en", [], NOW).used.map((u) => ({ ...u, job: "en2", pending: true }));
  assert.ok(!sameMix(pickShots(one, n4, "es", en1, NOW, twinOf(en1, one, "es", NOW)).used, en1));
});

test("reels made at the same moment see each other's shots", async () => {
  const h = deps();
  const maker = new ReelMaker(h.d);
  const media = [mk("video", 30, 1), mk("video", 30, 2)];
  await Promise.all([
    maker.make({ media, language: "en", caption: "one", hook: "", guide: "" }),
    maker.make({ media, language: "es", caption: "uno", hook: "", guide: "" }),
  ]);
  const usage = h.settings.get("clip_usage") as ClipUse[];
  const en = usage.filter((u) => u.language === "en"), es = usage.filter((u) => u.language === "es");
  assert.ok(en.length && es.length);
  assert.ok(!sameMix(es, en) && !sameMix(en, es));
});

test("a reel from photos only shows each photo more than once, never twice in a row, with a new motion each time", () => {
  const media = [mk("photo", 0, 1), mk("photo", 0, 2), mk("photo", 0, 3)];
  const needs = Array.from({ length: 8 }, () => ({ seconds: 2, motion: "pushin" as const, speed: 1 as const, flash: false }));
  const { shots } = pickShots(media, needs, "en", [], NOW);
  assert.equal(shots.length, 8);
  for (let i = 1; i < shots.length; i++) assert.notEqual(shots[i]!.sourceId, shots[i - 1]!.sourceId);
  for (const src of ["src1", "src2", "src3"]) {
    const motions = shots.filter((s) => s.sourceId === src).map((s) => s.motion);
    assert.equal(new Set(motions).size, motions.length, `${src}: ${motions}`);
  }
  // Two photos are too few for a reel: it asks for more.
  assert.throws(() => pickShots(media.slice(0, 2), needs, "en", [], NOW), FootageError);
});

test("English and Spanish made side by side by the Studio (live-reel list taken before either finished) never open on the same frame", async () => {
  // George, Dec 9: every post of a reel pair started on the same frame. The Studio makes both languages at once
  // and hands each the live-reel list from before either existed, so Spanish never saw the English shots.
  const h = deps();
  const maker = new ReelMaker(h.d);
  const media = [mk("video", 30, 1), mk("video", 30, 2), mk("video", 30, 3)];
  const live = new Set<string>();
  await Promise.all([
    maker.make({ media, language: "en", caption: "one", hook: "", guide: "", liveJobs: live }),
    maker.make({ media, language: "es", caption: "uno", hook: "", guide: "", liveJobs: live }),
  ]);
  const [a, b] = h.plans;
  assert.notEqual(`${a!.shots[0]!.sourceId}@${a!.shots[0]!.start}`, `${b!.shots[0]!.sourceId}@${b!.shots[0]!.start}`, "same opening frame");
  assert.notEqual(a!.shots[0]!.sourceId, b!.shots[0]!.sourceId, "with 3 clips the opening clip itself differs");
  assert.notDeepEqual(a!.shots.map((s) => s.sourceId), b!.shots.map((s) => s.sourceId), "same clip order");
  const usage = h.settings.get("clip_usage") as ClipUse[];
  assert.ok(!sameMix(usage.filter((u) => u.language === "es"), usage.filter((u) => u.language === "en")));
});

test("the backup check catches a repeated opening shot", () => {
  const u = (driveId: string, start: number): ClipUse => ({ driveId, language: "en", start, end: start + 2, at: NOW.toISOString() });
  assert.ok(sameMix([u("d1", 0.2), u("d2", 5)], [u("d1", 1.0), u("d3", 9)]));
  assert.ok(!sameMix([u("d2", 0.2), u("d1", 5)], [u("d1", 0.2), u("d3", 9)]));
});

test("an active, sharp section opens the reel when it is fresh", () => {
  const media = [mk("video", 19, 1), mk("video", 19, 2)];
  const needs = [
    { seconds: 2, motion: "punch" as const, speed: 1 as const, flash: false },
    { seconds: 2, motion: "pushin" as const, speed: 1 as const, flash: false },
  ];
  const moments = new Map(media.map((m) => [m.sourceId!, new Map(Array.from({ length: 19 }, (_, second) => [
    second, { second, quality: m.id === "m2" && second >= 10 && second < 14 ? 0.95 : 0.4, action: m.id === "m2" && second === 10 ? 0.95 : 0.1 },
  ]))]));
  const result = pickShots(media, needs, "en", [], NOW, [], { moments });
  assert.equal(result.shots[0]!.sourceId, "src2");
  assert.equal(Math.floor(result.shots[0]!.start), 10);
  assert.ok(result.used[1]!.driveId !== result.used[0]!.driveId || result.used[1]!.end <= result.used[0]!.start || result.used[1]!.start >= result.used[0]!.end);
  const old: ClipUse = { driveId: "d2", language: "en", start: 9, end: 16, at: NOW.toISOString() };
  const fresh = pickShots(media, needs, "en", [old], NOW, [], { moments });
  assert.ok(fresh.used.every((u) => u.driveId !== old.driveId || u.end <= old.start || u.start >= old.end));
});

test("moment ranking preserves a feasible reel when the top shot splits its only clip", () => {
  const media = [mk("video", 5.5, 1)];
  const need = { seconds: 2, motion: "pushin" as const, speed: 1 as const, flash: false };
  const moments = new Map([["src1", new Map(Array.from({ length: 5 }, (_, second) => [
    second, { second, quality: 0.5, action: second === 1 ? 1 : 0 },
  ]))]]);
  const result = pickShots(media, [need, need], "en", [], NOW, [], { moments });
  assert.deepEqual(result.shots.map((s) => s.start), [0.2, 2.7]);
});

test("a successful render records its real opening, cuts, music and voice", async () => {
  const h = deps();
  h.d.writer!.script = async () => ({
    hook: "HOW A FLAT ROOF\nWORKS",
    script: "This is how our crew secures a flat roof. We roll the membrane over the new boards and fasten the seams. Ask your roofer how the membrane is secured at those seams. Call us for a free inspection.",
  });
  const original = h.d.voice!.speak;
  h.d.voice!.speak = async (...args) => ({ ...(await original(...args)), voiceName: "Crew EN" });
  h.d.renderer.moments = async (sourceId) => sourceId === "src2"
    ? Array.from({ length: 30 }, (_, second) => ({ second, quality: 0.95, action: second === 12 ? 1 : 0 }))
    : null;
  const maker = new ReelMaker(h.d);
  const recipes: ReelRenderRecipe[] = [];
  const input = { media: [mk("video", 30, 1), mk("video", 30, 2)], language: "en" as const, caption: "a", hook: "", guide: "",
    onRecipe: (recipe: ReelRenderRecipe) => recipes.push(recipe) };
  await maker.make(input);
  const [plan] = h.plans;
  assert.deepEqual(recipes, [{ hookStyle: "observation", durationSeconds: 22.26, cutCount: plan!.shots.length - 1,
    openingShot: { mediaId: "m2", kind: "video", start: plan!.shots[0]!.start },
    musicTrack: "01_Valle_en_Marcha.wav", voice: "Crew EN" }]);
  assert.equal(Math.floor(plan!.shots[0]!.start), 12);
});

test("two concurrent renders with the same live-job snapshot reserve different openings", async () => {
  const h = deps();
  const maker = new ReelMaker(h.d);
  const media = [mk("video", 30, 1), mk("video", 30, 2), mk("video", 30, 3)];
  const input = { media, language: "en" as const, hook: "", guide: "", liveJobs: new Set<string>() };
  await Promise.all([maker.make({ ...input, caption: "first" }), maker.make({ ...input, caption: "second" })]);
  const [a, b] = h.plans.map((p) => p.shots[0]!);
  assert.ok(a!.sourceId !== b!.sourceId || Math.abs(a!.start - b!.start) >= 3);
  const usage = h.settings.get("clip_usage") as ClipUse[];
  assert.deepEqual([...new Set(usage.map((u) => u.job))], ["job1", "job2"]);
});

test("without an AI writer the spoken script reuses the checked caption and keeps the exact CTA", () => {
  const caption = "Pídele a tu techero que te explique cómo se instala un techo de metal de junta alzada.";
  const result = localBody("es", caption, "¿Cómo se revisa tu techo?");
  assert.match(result.script, /^¿Cómo se revisa tu techo\? /);
  assert.match(result.script, /metal standing seam/);
  assert.match(result.script, /Llámanos para una inspección gratis\.$/);
  assert.equal(result.hook, "¿CÓMO SE REVISA TU\nTECHO?");
  assert.deepEqual(result, localBody("es", caption, "¿Cómo se revisa tu techo?"));
  const risky = localBody("en", "Climb on your roof to see the fasteners. Insurance will pay for everything.", "Go up on the roof!");
  assert.match(risky.script, /^Questions about your roof\? Ask your roofer to show you photos/);
  assert.doesNotMatch(risky.script + risky.hook, /climb|go up|insurance/i);
  for (const r of [result, risky]) assert.ok(r.script.split(/\s+/).length >= 25, "long enough to carry a reel");
});

test("no voice provider: the reel is not made at all (never a silent reel)", async () => {
  const h = deps({ voice: undefined });
  const media = [mk("video", 30, 1), mk("video", 30, 2), mk("video", 30, 3)];
  await assert.rejects(
    new ReelMaker(h.d).make({ media, language: "en", caption: "Ask how your roofer checks the seams where the panels meet.", hook: "How are seams checked?", guide: "" }),
    (err: Error) => err.message === NO_VOICE,
  );
  assert.equal(h.plans.length, 0, "nothing was sent to the video server");
  assert.equal(h.settings.get("clip_usage"), undefined, "no footage was held");
});

test("no AI writer: the voice reads the caption, and the reel still has its voice over", async () => {
  const h = deps({ writer: undefined });
  const recipes: ReelRenderRecipe[] = [];
  const caption = "Ask how your roofer checks the seams where the panels meet.";
  const hook = "How are seams checked?";
  // A voice entry left by the silent build (no audio length, no words) must not be reused.
  h.settings.set("reel_voices", { [`en|${caption}|${hook}`]: { script: { hook: "X", script: "x" }, sourceId: "silent-track" } });
  const media = [mk("video", 30, 1), mk("video", 30, 2), mk("video", 30, 3)];
  await new ReelMaker(h.d).make({ media, language: "en", caption, hook, guide: "", onRecipe: (r) => recipes.push(r) });
  assert.equal(h.spoken.length, 1);
  assert.equal(h.spoken[0], `How are seams checked? ${caption} Ask your roofer to show you photos of what they found and explain what needs attention. Call us for a free inspection.`);
  assert.equal(h.plans[0]!.voiceSourceId, "s_VOICE");
  assert.equal(h.plans[0]!.hook, "HOW ARE SEAMS CHECKED?");
  assert.ok(recipes[0]!.voice, "the recipe records that the reel is voiced");
});

test("a voice over that comes back empty stops the reel", async () => {
  const h = deps();
  h.d.voice!.speak = async () => ({ audioUrl: "https://assets.vidiq.com/v.mp3", seconds: 0, words: [] });
  const media = [mk("video", 30, 1), mk("video", 30, 2), mk("video", 30, 3)];
  await assert.rejects(new ReelMaker(h.d).make({ media, language: "en", caption: "Seams fastened row by row.", hook: "", guide: "" }), /voice over came back empty/);
  assert.equal(h.plans.length, 0);
  assert.equal(h.settings.get("reel_voices"), undefined, "an empty voice is not saved for reuse");
});

test("a voice the video server hears as silent stops the reel and is not kept for reuse", async () => {
  const h = deps();
  h.d.renderer.submit = async () => { throw new Error("voiceSourceId: the voice over track is silent or nearly silent (no sound, 0.0 of 17.8 s audible). A reel is never made without a voice over."); };
  const media = [mk("video", 30, 1), mk("video", 30, 2), mk("video", 30, 3)];
  const input = { media, language: "en" as const, caption: "Seams fastened row by row.", hook: "", guide: "" };
  await assert.rejects(new ReelMaker(h.d).make(input), /never made without a voice over/);
  assert.deepEqual(h.settings.get("reel_voices"), {}, "the bad voice is forgotten");
  assert.equal(h.settings.get("clip_usage"), undefined, "no footage is held");
  await assert.rejects(new ReelMaker(h.d).make(input), /never made without a voice over/);
  assert.equal(h.spoken.length, 2, "the next try asks for a fresh voice");
});

test("the video never asks viewers to comment a word (Meta's engagement bait rule), and old saved words are updated", async () => {
  const body = "This is how our crew secures a flat roof. We roll the membrane over the new boards and fasten the seams. Ask your roofer how the seams are secured.";
  const req = { language: "en" as const, facts: [], caption: "", hook: "", guide: "" };
  const say = (script: string) => writeScript({ script: async () => ({ hook: "FLAT ROOF", script }) }, req);
  await assert.rejects(say(`${body} Comment ROOF for a free inspection.`), /comment a word/);
  await assert.rejects(say(`${body} Comment ROOF or call us for a free inspection.`), /comment a word/);
  await say(`${body} Call us for a free inspection.`);
  const saved = readReelRules({
    ctaEn: "Comment ROOF for a free inspection", ctaEs: "Comenta TECHO para una inspección gratis",
    writingGuide: 'One.\nVideos have one call to action, always the same words: "Comment ROOF" / "Comenta TECHO". Answer every ROOF or TECHO comment within a few hours.',
  });
  assert.equal(saved.ctaEn, "Call us for a free inspection");
  assert.equal(saved.ctaEs, "Llámanos para una inspección gratis");
  assert.match(saved.writingGuide, /"Call us for a free inspection"/);
  assert.equal(readReelRules({ ctaEn: "Text us today" }).ctaEn, "Text us today", "words a person chose stay");
});

// ---------------------------------------------------------------- the day is always full (George, Dec 25 2026)

test("footage from earlier reels comes back only when asked, never with an opening another reel had, never the same mix", () => {
  // George, Dec 25 2026: "If we have to reuse and repackage videos, then we can. Just they cannot have the same
  // opening screen and be the exact same as before as other reels."
  const media = [mk("video", 15, 1), mk("video", 15, 2), mk("video", 15, 3), mk("video", 15, 4)];
  const needs = Array.from({ length: 11 }, () => ({ seconds: 2, motion: "pushin" as const, speed: 1 as const, flash: false }));
  const usage: ClipUse[] = [];
  const reels: ClipUse[][] = [];
  let normalRanOut = false;
  for (let i = 0; i < 12; i++) {
    const language = i % 2 ? "es" as const : "en" as const;
    const now = new Date(NOW.getTime() + Math.floor(i / 2) * 86400e3);
    const twin = twinOf(usage, media, language, now);
    const openings = reels.map((r) => r[0]!);
    try { pickShots(media, needs, language, usage, now, twin, { openings }); } catch (err) { assert.ok(err instanceof Error); normalRanOut = true; }
    const { used } = pickShots(media, needs, language, usage, now, twin, { openings, reuse: true });
    for (const before of reels) {
      assert.ok(!(before[0]!.driveId === used[0]!.driveId && Math.abs(before[0]!.start - used[0]!.start) < 3), `reel ${i} opens like an earlier one`);
      assert.ok(!sameMix(used, before), `reel ${i} is an earlier reel again`);
    }
    for (let a = 0; a < used.length; a++) for (let b = a + 1; b < used.length; b++)
      if (used[a]!.driveId === used[b]!.driveId) assert.ok(used[a]!.end <= used[b]!.start || used[b]!.end <= used[a]!.start, "no section twice in one reel");
    const made = used.map((u) => ({ ...u, job: `j${i}` }));
    usage.push(...made);
    reels.push(made);
  }
  assert.ok(normalRanOut, "without reuse these clips are used up");
});

test("when every opening was used, a repackaged reel is not made rather than opening the same way", () => {
  const media = [mk("video", 40, 1)];
  const needs = Array.from({ length: 6 }, () => ({ seconds: 2, motion: "pushin" as const, speed: 1 as const, flash: false }));
  const usage: ClipUse[] = [];
  for (let s = 0; s < 40; s += 2.5) usage.push({ driveId: "d1", language: "en", start: s, end: s + 2.4, at: NOW.toISOString(), job: `old${s}` });
  assert.throws(() => pickShots(media, needs, "en", usage, NOW, [], { openings: usage, reuse: true }), FootageError);
});

test("an opening shot is remembered for a year, longer than the rest of the reel", async () => {
  const h = deps();
  const day = (n: number) => new Date(NOW.getTime() - n * 86400e3).toISOString();
  h.settings.set("clip_usage", [
    { driveId: "d1", language: "en", start: 5, end: 7, at: day(200), job: "a" },
    { driveId: "d1", language: "en", start: 9, end: 11, at: day(200), job: "a" },
    { driveId: "d2", language: "en", start: 5, end: 7, at: day(400), job: "b" },
  ]);
  await new ReelMaker(h.d).make({ media: [mk("video", 30, 1), mk("video", 30, 2)], language: "en", caption: "x", hook: "", guide: "", reuse: true });
  const old = (h.settings.get("clip_usage") as ClipUse[]).filter((u) => u.job === "a" || u.job === "b");
  assert.deepEqual(old.map((u) => [u.job, u.start]), [["a", 5]]);
});

// ---------------------------------------------------------------- more clips per reel (George, Dec 30 2026)

test("a reel goes around its clips: none twice in a row, none far more than another, even when one is the sharpest", () => {
  // George, Dec 30 2026, about a gutters Short: "it's the same clip, just with different zoom."
  const media = [1, 2, 3, 4].map((i) => mk("video", 40, i));
  const needs = Array.from({ length: 11 }, () => ({ seconds: 2.2, motion: "pushin" as const, speed: 1 as const, flash: false }));
  const moments = new Map([1, 2, 3, 4].map((i) => [`src${i}`, new Map(Array.from({ length: 40 }, (_, second) => [second, { second, quality: i === 1 ? 0.9 : 0.6, action: 0.5 }]))]));
  const seen: ClipUse[] = [2, 3, 4].flatMap((i) => Array.from({ length: 13 }, (_, k) => ({ driveId: `d${i}`, language: "en" as const, start: k * 3, end: k * 3 + 3, at: "2026-12-01T00:00:00Z", job: `old${i}` })));
  for (const [usage, options] of [[[], { moments }], [[], {}], [[], { moments, reuse: true }], [seen, { moments, reuse: true }]] as const) {
    const ids = pickShots(media, needs, "en", [...usage], NOW, [], options).used.map((u) => u.driveId);
    for (let i = 1; i < ids.length; i++) assert.notEqual(ids[i], ids[i - 1], ids.join(" "));
    const counts = media.map((m) => ids.filter((x) => x === m.driveFileId).length);
    assert.ok(Math.max(...counts) - Math.min(...counts) <= 1, ids.join(" "));
  }
});
