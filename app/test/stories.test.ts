// Stories every 6 hours (George, Dec 14 2026). Some of these tests are George's rules written as code:
// photos only, the language switches every story, no story repeats for ~3 months, never climb the roof,
// and every story has a voice over. Do not weaken them to get green.
import test from "node:test";
import assert from "node:assert/strict";
import {
  checkStoryLines, chooseStory, PHOTO_REUSE_DAYS, PHOTOS_PER_STORY, storyCuts, storyLanguage, storyLines, storyPlan, storyScript, storyTimes,
  STORY_CALL, STORY_SLOTS_KEY, type StoryPhoto, type StorySlot,
} from "../src/domain/stories.ts";
import { STORY_CLOSINGS, STORY_TIPS } from "../src/domain/storyTips.ts";
import { TOPICS } from "../src/domain/planner.ts";
import { NO_STORY_VOICE, Stories } from "../src/stories.ts";

const T0 = Date.parse("2026-12-15T06:00:00Z"); // 12 AM Central

test("every tip and closing passes the posting rules in English and Spanish", () => {
  for (const tip of STORY_TIPS)
    for (let c = 0; c < STORY_CLOSINGS.length; c++)
      for (const lang of ["en", "es"] as const) {
        const lines = storyLines(tip, c, lang);
        assert.equal(lines.length, PHOTOS_PER_STORY, tip.id);
        assert.deepEqual(checkStoryLines(lines, lang), [], `${tip.id} ${lang}`);
        const said = storyScript(tip, c, lang);
        assert.equal(said.shots.length, PHOTOS_PER_STORY, tip.id);
        assert.ok(said.script.endsWith(STORY_CALL[lang]), tip.id);
        // Safety rule (Dec 9): no story tells anyone to get on their roof.
        assert.doesNotMatch(said.script, /\b(climb|get) (up )?on(to)? (your|the) roof|s[uú]bete al techo/i, tip.id);
      }
});

test("the language switches every story, around the clock", () => {
  const times = storyTimes(T0, T0 + 3 * 86400e3);
  assert.equal(times.length, 13);
  for (let i = 1; i < times.length; i++) {
    assert.equal(times[i]! - times[i - 1]!, 6 * 3600e3);
    assert.notEqual(storyLanguage(times[i]!), storyLanguage(times[i - 1]!));
  }
});

function library(perTopic: number): StoryPhoto[] {
  return TOPICS.flatMap((topic) => Array.from({ length: perTopic }, (_, i) => ({ id: `${topic}-${i}`, topic, score: 50 + (i % 40) })));
}

function simulate(days: number, photos: StoryPhoto[]) {
  const history: StorySlot[] = [];
  for (const at of storyTimes(T0, T0 + days * 86400e3 - 1)) {
    const c = chooseStory({ at, history, photos, weather: [] });
    if ("skip" in c) {
      history.push({ at: new Date(at).toISOString(), lang: storyLanguage(at), topic: "tips", tipId: null, why: "homeowner tip", mediaIds: [], jobId: null, postIds: [], state: "skipped", notes: [c.skip], startedAt: "" });
      continue;
    }
    history.push({ at: new Date(at).toISOString(), lang: storyLanguage(at), topic: c.topic, tipId: c.tip.id, why: c.why, mediaIds: c.photos, jobId: null, postIds: [], state: "sent", notes: [], startedAt: "" });
  }
  return history;
}

test("no photo comes back within 90 days, no topic twice in a row, tips come back only after many others", () => {
  const history = simulate(20, library(60));
  const made = history.filter((h) => h.state === "sent");
  assert.equal(made.length, history.length, "a big library never runs out in 20 days");
  const seen = new Map<string, number>();
  for (const h of made) {
    assert.equal(new Set(h.mediaIds).size, PHOTOS_PER_STORY);
    for (const m of h.mediaIds) {
      const last = seen.get(m);
      assert.ok(last === undefined || Date.parse(h.at) - last >= PHOTO_REUSE_DAYS * 86400e3, `${m} reused`);
      seen.set(m, Date.parse(h.at));
    }
  }
  for (let i = 1; i < made.length; i++) assert.notEqual(`${made[i]!.topic}|${made[i]!.why}`, `${made[i - 1]!.topic}|${made[i - 1]!.why}`);
  const tipAt = new Map<string, number>();
  for (const h of made) {
    const last = tipAt.get(h.tipId!);
    // Fewer tips than stories in 3 weeks, so words do come back, but only after every other tip that fits.
    assert.ok(last === undefined || Date.parse(h.at) - last >= 7 * 86400e3, `${h.tipId} came back too soon`);
    tipAt.set(h.tipId!, Date.parse(h.at));
  }
});

test("weather goes first, and stories stop with a plain reason when photos run out", () => {
  const c = chooseStory({ at: T0, history: [], photos: library(10), weather: ["rain"] });
  assert.ok(!("skip" in c) && c.why === "weather: rain");
  const out = chooseStory({ at: T0, history: [], photos: library(10).slice(0, 3), weather: [] });
  assert.ok("skip" in out && /Add new job photos/.test(out.skip));
});

test("photos change when the voice starts their words; the end card comes with the call", () => {
  // 4 photos: sentences 1, 1, 1, 2 (the closing has two), then the call to action.
  assert.deepEqual(storyCuts([1, 1, 1, 2], [0, 2.116, 4.389, 6.661, 8.1, 9.509], 11.7), [2.116, 4.389, 6.661, 9.509]);
  assert.equal(storyCuts([1, 1, 1, 1], [0, 2, 4], 9), null, "missing times");
  assert.equal(storyCuts([1, 1, 1, 1], [0, 0.5, 4, 6, 8], 9), null, "a photo shorter than 1.2 s");
  const plan = storyPlan({ sourceIds: ["a", "b", "c", "d"], lines: [["A"], ["B"], ["C"], ["D"]], lang: "es", music: { sourceId: "m", beatPeriod: 0.5, beatPhase: 1 }, logoSourceId: "l", voiceSourceId: "v", cuts: [2, 4, 6, 8], n: 3 });
  assert.equal(plan.voiceSourceId, "v");
  assert.deepEqual(plan.cuts, [2, 4, 6, 8]);
  assert.ok(plan.musicVolume < 0.5, "the music sits under the voice");
  assert.equal(plan.label, "CONSEJO PARA TU CASA");
});

// ---------------------------------------------------------------- the service

function fakeService(opts: { voice: boolean; lineStarts?: () => number[]; jobStatus?: () => string }) {
  const settings = new Map<string, unknown>();
  const posts = new Map<string, any>();
  const submitted: any[] = [];
  const photos = library(8).map((p) => ({ id: p.id, name: p.id, kind: "photo", roofSystem: p.topic, score: p.score, sourceId: `src-${p.id}` }));
  const repo = {
    getSetting: async (k: string) => settings.get(k) ?? null,
    setSetting: async (k: string, v: unknown) => { settings.set(k, structuredClone(v)); },
    getMedia: async (id: string) => photos.find((p) => p.id === id) ?? null,
    getPost: async (id: string) => posts.get(id) ?? null,
  };
  let n = 0, speaks = 0;
  const now = T0 - 8 * 3600e3;
  const stories = new Stories({
    repo: repo as any,
    studio: {
      createPost: async (i) => { const p = { id: `p${++n}`, ...i, status: "draft", violations: [] }; posts.set(p.id, p); return p as any; },
      applyDraft: async (id) => { const p = posts.get(id); p.status = "ready_for_review"; return p; },
      setMediaRef: async (id) => posts.get(id),
      reject: async (id) => { const p = posts.get(id); p.status = "rejected"; return p; },
    },
    pipeline: {
      showcasable: async () => photos as any,
      live: async (m) => m,
      approve: async (id) => { const p = posts.get(id); p.status = "approved"; return p; },
      send: async (id) => { const p = posts.get(id); p.status = "scheduled"; return p; },
    },
    renderer: {
      submit: async (plan) => { submitted.push(plan); return `job${submitted.length}`; },
      job: async () => ({ status: opts.jobStatus?.() ?? "done", error: "ffmpeg timed out" }),
      upload: async () => ({ sourceId: "voice-src", isAudio: true, duration: 11.7 }),
    },
    voice: opts.voice ? { speak: async () => ({ spoken: speaks++,  audioUrl: "https://example.test/v.mp3", seconds: 11.7, lineStarts: opts.lineStarts?.() ?? [0, 2.1, 4.4, 6.7, 8.1, 9.5] }) } : undefined,
    fetch: (async () => new Response(new Uint8Array([1, 2, 3]))) as typeof fetch,
    kit: async () => ({ logoSourceId: "logo", music: { sourceId: "music", beatPeriod: 0.5, beatPhase: 0 } }),
    now: () => now,
  });
  return { stories, submitted, posts, settings, now, speaks: () => speaks };
}

test("a story is never made without a voice over", async () => {
  process.env.ENABLED_PLATFORMS = "facebook_story,instagram_story";
  const { stories, submitted, posts } = fakeService({ voice: false });
  await stories.run();
  const slots = Object.values(await stories.slots());
  assert.equal(slots.length, 1);
  assert.equal(slots[0]!.state, "held");
  assert.deepEqual(slots[0]!.notes, [NO_STORY_VOICE]);
  assert.equal(submitted.length, 0, "nothing rendered");
  assert.equal(posts.size, 0, "nothing posted");
});

test("with the voice, the story is rendered on its voice and posted to both story places", async () => {
  process.env.ENABLED_PLATFORMS = "facebook_story,instagram_story";
  const { stories, submitted, posts } = fakeService({ voice: true });
  await stories.run();
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].kind, "marva_story");
  assert.equal(submitted[0].voiceSourceId, "voice-src");
  assert.equal(submitted[0].cuts.length, PHOTOS_PER_STORY);
  assert.equal(posts.size, 2);
  const slot = Object.values(await stories.slots())[0]!;
  assert.equal(slot.state, "making");
  assert.equal(slot.lang, storyLanguage(Date.parse(slot.at)));
});

test("a story whose video failed is made once more from its plan, without paying for a new voice", async () => {
  process.env.ENABLED_PLATFORMS = "facebook_story,instagram_story";
  const { stories, submitted, posts, speaks } = fakeService({ voice: true, jobStatus: () => "failed" });
  await stories.run(); // made
  await stories.run(); // video failed -> held -> made again
  let slot = Object.values(await stories.slots())[0]!;
  assert.equal(slot.state, "making");
  assert.equal(slot.retried, true);
  assert.equal(submitted.length, 2);
  assert.deepEqual(submitted[1], submitted[0], "same plan, same voice");
  assert.equal(speaks(), 1, "one voice over bought");
  assert.equal(posts.size, 4, "the held posts were rejected and new ones made");
  await stories.run(); // fails again -> stays held (the next story time is made instead)
  slot = (await stories.slots())[slot.at]!;
  assert.equal(slot.state, "held");
  assert.equal(submitted.filter((p) => JSON.stringify(p) === JSON.stringify(submitted[0])).length, 2);
});

test("a story the app was stopped in the middle of is made again once, not left stuck until its time passes", async () => {
  process.env.ENABLED_PLATFORMS = "facebook_story,instagram_story";
  const { stories, submitted, settings, now } = fakeService({ voice: true });
  await stories.run();
  const made = Object.values(await stories.slots())[0]!;
  const stuck = (minutesAgo: number, more = {}) => {
    const { plan: _plan, ...rest } = made;
    settings.set(STORY_SLOTS_KEY, { [made.at]: { ...rest, jobId: null, postIds: [], startedAt: new Date(now - minutesAgo * 60e3).toISOString(), ...more } });
  };
  stuck(5);
  await stories.run();
  assert.equal((await stories.slots())[made.at]!.jobId, null, "may still be in the works elsewhere");
  stuck(20);
  const before = submitted.length;
  await stories.run();
  const slot = (await stories.slots())[made.at]!;
  assert.equal(submitted.length, before + 1);
  assert.ok(slot.jobId);
  assert.equal(slot.retried, true);
  stuck(20, { retried: true });
  await stories.run();
  assert.equal((await stories.slots())[made.at]!.jobId, null, "only once");
});

test("a voice whose timing doesn't fit the photos: the story is made again once, with another tip", async () => {
  // Dec 26 2026: the noon story was held for this and its time stayed empty.
  process.env.ENABLED_PLATFORMS = "facebook_story,instagram_story";
  const { stories, submitted, speaks } = fakeService({ voice: true, lineStarts: () => [0, 0.2, 0.4, 0.6, 0.8, 1] });
  await stories.run();
  const held = Object.values(await stories.slots())[0]!;
  assert.equal(held.state, "held");
  await stories.run();
  const again = (await stories.slots())[held.at]!;
  assert.notEqual(again.tipId, held.tipId);
  assert.equal(again.retried, true);
  assert.equal(speaks(), 2);
  await stories.run(); // still doesn't fit: this time is left, the next one is made
  assert.equal((await stories.slots())[held.at]!.startedAt, again.startedAt);
  assert.equal((await stories.slots())[held.at]!.tipId, again.tipId);
  assert.equal(submitted.length, 0);
});

test("the day is always full: with no new photos left, the oldest come back with another opening and never the same four", () => {
  // George, Dec 25 2026: "no matter what, the day has to be full every day", reused media never opens the same or repeats exactly.
  const photos = library(4); // 36 photos: 9 stories' worth, for 30 days of 4 stories
  const history: StorySlot[] = [];
  const sets = new Set<string>();
  for (const at of storyTimes(T0, T0 + 30 * 86400e3 - 1)) {
    const ask = { at, history, photos, weather: [] };
    let c = chooseStory(ask);
    if ("skip" in c) c = chooseStory({ ...ask, reuse: true });
    assert.ok(!("skip" in c), `${new Date(at).toISOString()} is empty`);
    const last = history.filter((h) => h.mediaIds[0] === (c as { photos: string[] }).photos[0]).at(-1);
    assert.ok(!last || at - Date.parse(last.at) >= 3 * 86400e3, "opens on a photo that opened a story days ago");
    const set = [...c.photos].sort().join();
    assert.equal(new Set(c.photos).size, PHOTOS_PER_STORY);
    if (c.topic === "tips") { assert.ok(!sets.has(set), "the same four photos again"); sets.add(set); }
    history.push({ at: new Date(at).toISOString(), lang: storyLanguage(at), topic: c.topic, tipId: c.tip.id, why: c.why, mediaIds: c.photos, jobId: null, postIds: [], state: "sent", notes: [], startedAt: "" });
  }
  const all = history.map((h) => [...h.mediaIds].sort().join());
  assert.equal(new Set(all).size, all.length, "no story repeats another's photos exactly");
});
