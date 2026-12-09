import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryRepository } from "../src/db/repository.ts";
import { Studio } from "../src/domain/studio.ts";
import { Planner } from "../src/plan.ts";
import { Autopilot } from "../src/autopilot.ts";
import { Neighbors } from "../src/neighbors.ts";
import { dayOf } from "../src/domain/planner.ts";
import { stormPostTime, stormsFrom, stormWhat, STORM_KEY } from "../src/domain/storm.ts";
import type { Language, Platform } from "../src/domain/rules.ts";
import type { Post } from "../src/domain/types.ts";

const NOW = Date.parse("2026-12-07T19:00:00Z"); // 1 PM Central
const fmt = (t: number) => new Date(t).toLocaleString("en-US", { timeZone: "America/Chicago", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

function alert(id: string, event: string, opts: { hail?: string; wind?: string; zones?: string[]; onset?: string; ends?: string; status?: string } = {}) {
  return {
    id, type: "Feature",
    properties: {
      id, event, status: opts.status ?? "Actual", messageType: "Alert", headline: `${event} issued`,
      onset: opts.onset ?? "2026-12-07T18:00:00Z", ends: opts.ends ?? "2026-12-07T20:00:00Z", expires: opts.ends ?? "2026-12-07T20:00:00Z",
      geocode: { UGC: opts.zones ?? ["TXC215"] },
      parameters: { ...(opts.hail ? { maxHailSize: [opts.hail] } : {}), ...(opts.wind ? { maxWindGust: [opts.wind] } : {}) },
    },
  };
}

test("only roof-damaging warnings for our four counties count", () => {
  const storms = stormsFrom({ features: [
    alert("a", "Severe Thunderstorm Warning", { hail: "1.75", wind: "60 MPH", zones: ["TXC215", "TXC061"] }),
    alert("b", "Severe Thunderstorm Warning", { hail: "0.75", wind: "50 MPH" }),
    alert("c", "Flood Warning"),
    alert("d", "Tornado Warning", { zones: ["TXC427"] }),
    alert("e", "Tornado Warning", { zones: ["TXC201"] }),
    alert("f", "Tornado Warning", { status: "Test" }),
  ] });
  assert.deepEqual(storms.map((s) => s.id), ["a", "d"]);
  assert.deepEqual(storms[0]!.counties, ["Hidalgo", "Cameron"]);
  assert.equal(stormWhat(storms[0]!), "hail up to 1.75 inches and winds up to 60 mph");
  assert.deepEqual(stormsFrom(null), []);
});

test("storm posts wait for the storm to pass and stay inside posting hours", () => {
  const [s] = stormsFrom({ features: [alert("a", "Tornado Warning", { ends: "2026-12-07T20:00:00Z" })] });
  assert.equal(fmt(stormPostTime(s!, NOW)), "Dec 7, 4:00 PM");
  const night = { ...s!, ends: "2026-12-08T03:00:00Z" }; // 9 PM Central
  assert.equal(fmt(stormPostTime(night, NOW)), "Dec 8, 8:30 AM");
  const early = { ...s!, ends: "2026-12-08T09:00:00Z" }; // 3 AM Central
  assert.equal(fmt(stormPostTime(early, NOW)), "Dec 8, 8:30 AM");
});

async function setup(features: unknown[]) {
  const repo = new MemoryRepository();
  let now = NOW;
  const studio = new Studio(repo, () => new Date(now));
  const pipeline = {
    approve: (id: string, actor: string, at: string | null) => studio.approve(id, actor, at),
    send: async (id: string) => { await studio.markSending(id); return studio.markScheduled(id, "mc-" + id.slice(0, 6)); },
  };
  const planner = new Planner({ repo, studio, pipeline, now: () => now, metricool: { listScheduled: async () => [] } });
  let n = 0;
  async function file(system: string, description: string, score = 80) {
    const m = await studio.registerMedia({ driveFileId: `d${++n}`, name: `${system}-${n}.jpg`, mimeType: "image/jpeg" });
    await studio.startAnalysis(m.id);
    await studio.setMediaSource(m.id, `src${n}`, 0);
    await studio.finishAnalysis(m.id, { keep: true, score, description, roofSystem: system, reason: null });
    return m.id;
  }
  await file("shingles", "New shingle roof", 95);
  const hailPhoto = await file("shingles", "Hail damage on shingles, dented vent", 70);
  const started: { mediaIds: string[]; platforms: Platform[]; angle: string | null; languages: Language[] }[] = [];
  const autopilot = new Autopilot({
    repo, planner, now: () => now,
    alerts: async () => ({ features }),
    pipeline: {
      pickable: async () => (await repo.listMedia("selected")).map((m) => ({ ...m, similar: 0 })),
      startPosts: async (input) => {
        started.push(input);
        const out: Post[] = [];
        for (const platform of input.platforms)
          for (const language of input.languages) {
            if (input.skip?.some((x) => x.platform === platform && x.language === language)) continue;
            const p = await studio.createPost({ mediaIds: input.mediaIds, platform, language });
            const k = started.length;
            const body = language === "en" ? `After storm number ${k}, check your gutters and vents for dents from the ground.` : `Después de la tormenta número ${k}, revisa tus canaletas desde el suelo.`;
            out.push(await studio.applyDraft(p.id, { body, topicTag: "Storm" }));
            await studio.setMediaRef(p.id, `source:photosource${input.mediaIds[0]!.slice(0, 8)}`);
          }
        return out;
      },
      mediaState: async () => ({ state: "done", error: null }),
      send: pipeline.send,
    },
  });
  return { repo, autopilot, started, hailPhoto, features, setNow: (t: number) => { now = t; } };
}

test("a hail warning becomes one storm check post on our pages, English then Spanish, sent by Autopilot", async () => {
  const features = [alert("w1", "Severe Thunderstorm Warning", { hail: "1.25" })];
  const { repo, autopilot, started, hailPhoto, setNow } = await setup(features);
  // Autopilot off: storms are not acted on.
  await autopilot.run();
  assert.equal(started.length, 0);
  await autopilot.set({ on: true }, "george");
  const r = await autopilot.run();
  assert.equal(r!.storm, "Severe Thunderstorm Warning");
  const storm = started.find((s) => /Storm check/.test(s.angle ?? ""))!;
  assert.ok(storm, "storm post started");
  assert.deepEqual(storm.mediaIds, [hailPhoto], "a hail damage photo is picked first");
  assert.match(storm.angle!, /Hidalgo County/);
  assert.match(storm.angle!, /hail up to 1.25 inches/);
  assert.ok(storm.platforms.includes("facebook_post"));
  await autopilot.run();
  const stormPosts = (await repo.listPosts()).filter((p) => p.topicTag === "Storm" && p.mediaIds[0] === hailPhoto);
  assert.ok(stormPosts.length >= 2);
  assert.ok(stormPosts.every((p) => p.status === "scheduled"));
  const en = stormPosts.find((p) => p.language === "en")!, es = stormPosts.find((p) => p.language === "es")!;
  assert.equal(fmt(Date.parse(en.scheduledFor!)), "Dec 7, 4:00 PM");
  assert.ok(Date.parse(es.scheduledFor!) - Date.parse(en.scheduledFor!) >= 2 * 3600e3);
  assert.equal(dayOf(Date.parse(es.scheduledFor!)), "2026-12-07");
  const v = await autopilot.view();
  assert.equal(v.storm.pieces[0]!.state, "sent");

  // Another warning the next day: no second post within 3 days.
  features.push(alert("w2", "Tornado Warning", { onset: "2026-12-08T18:00:00Z", ends: "2026-12-08T19:00:00Z" }));
  setNow(NOW + 86400e3);
  const before = started.length;
  await autopilot.run();
  assert.equal(started.filter((s) => /Storm check/.test(s.angle ?? "")).length, 1);
  assert.ok(started.length >= before);
  assert.match((await autopilot.view()).storm.lastNote!, /no new post/);
});

test("the Neighbors page shows a recent storm and writes a group post", async () => {
  const repo = new MemoryRepository();
  await repo.setSetting(STORM_KEY, { seen: ["w1"], latest: stormsFrom({ features: [alert("w1", "Severe Thunderstorm Warning", { hail: "2" })] })[0], lastPostAt: null, lastCheckAt: null, lastNote: null });
  let prompt = "";
  const nb = new Neighbors({ repo, now: () => NOW, writer: { write: async (_s, p) => { prompt = p; return { worthReplying: true, why: "storm", language: "en", reply: "Neighbors in McAllen, after yesterday's hail check your gutters from the ground. Marva Roofing in Edinburg does free inspections: 956-217-9989." }; } } });
  const v = await nb.view();
  assert.equal(v.storm!.what, "hail up to 2 inches");
  const d = await nb.stormDraft();
  assert.match(prompt, /hail up to 2 inches/);
  assert.deepEqual(d.problems.filter((p) => p.severity === "block"), []);
  // A week later it's gone from the page.
  const later = new Neighbors({ repo, now: () => NOW + 7 * 86400e3 });
  assert.equal((await later.view()).storm, null);
});
