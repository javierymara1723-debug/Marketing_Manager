import { test } from "node:test";
import assert from "node:assert/strict";
import {
  addDays, dayOf, dayProblems, freeTimeOn, placePiece, slotTimes, topicFromText, zonedTime, langFromText, type PlanEntry,
} from "../src/domain/planner.ts";

const NOW = Date.parse("2026-12-04T18:00:00Z"); // 12:00 PM Central, Friday
const TOMORROW = "2026-12-05";

function piece(name: string, topic: PlanEntry["topic"], media = [name + "-m"]): PlanEntry[] {
  return (["en", "es"] as const).map((lang) => ({
    id: `${name}:${lang}`, piece: name, lang, topic, media, platforms: ["facebook_reel", "tiktok_video", "youtube_short"], at: null, fixed: false,
  }));
}
function addAll(pieces: PlanEntry[][], start: PlanEntry[] = []) {
  const plan = [...start];
  for (const p of pieces) {
    const placed = placePiece(p, plan, { now: NOW });
    assert.ok(placed, `no room for ${p[0].piece}`);
    for (const e of plan) if (placed.has(e.id)) e.at = placed.get(e.id)!;
    for (const e of p) plan.push({ ...e, at: placed.get(e.id)! });
  }
  return plan;
}
const fmt = (t: number) => new Date(t).toLocaleTimeString("en-US", { timeZone: "America/Chicago", hour: "numeric", minute: "2-digit" });

test("Central time slots: 2 + 2 a day at the best hours, through daylight saving", () => {
  assert.equal(new Date(zonedTime("2026-12-05", "07:00")).toISOString(), "2026-12-05T13:00:00.000Z");
  assert.equal(new Date(zonedTime("2026-07-05", "07:00")).toISOString(), "2026-07-05T12:00:00.000Z");
  assert.equal(new Date(zonedTime("2027-03-14", "07:00")).toISOString(), "2027-03-14T12:00:00.000Z"); // DST starts 2 AM that day
  assert.deepEqual(slotTimes(TOMORROW).map(fmt), ["10:30 AM", "1:00 PM", "4:00 PM", "6:30 PM"]);
  assert.equal(addDays("2026-12-31", 1), "2027-01-01");
  assert.equal(dayOf(Date.parse("2026-12-05T05:30:00Z")), "2026-12-04"); // 11:30 PM Central
});

test("four pieces with different topics fill one day and pass every rule", () => {
  const plan = addAll([piece("A", "shingles"), piece("B", "metal"), piece("C", "flat"), piece("D", "tile")]);
  // Today has slots left after 12:20 PM; the plan starts there and spills into tomorrow only if needed.
  for (const day of new Set(plan.map((e) => dayOf(e.at!)))) assert.deepEqual(dayProblems(plan.filter((e) => dayOf(e.at!) === day)), []);
  for (const e of plan) assert.ok(e.at! >= NOW + 20 * 60e3, "never in the past or too soon");
  // Each piece's English and Spanish share a day.
  for (const n of "ABCD") assert.equal(dayOf(plan.find((e) => e.id === `${n}:en`)!.at!), dayOf(plan.find((e) => e.id === `${n}:es`)!.at!));
});

test("a second piece of the same topic goes to another day; same footage never shares a day", () => {
  const plan = addAll([piece("A", "shingles"), piece("B", "shingles"), piece("C", "metal", ["A-m"])]);
  const day = (id: string) => dayOf(plan.find((e) => e.id === id)!.at!);
  assert.notEqual(day("A:en"), day("B:en"));
  assert.notEqual(day("A:en"), day("C:en"));
});

test("adding a piece keeps what is already placed when it can", () => {
  const plan = addAll([piece("A", "shingles"), piece("B", "metal")]);
  const before = new Map(plan.map((e) => [e.id, e.at]));
  const after = addAll([piece("C", "flat")], plan.map((e) => ({ ...e })));
  for (const [id, at] of before) assert.equal(after.find((e) => e.id === id)!.at, at, `${id} moved`);
});

test("a full day of 4 pieces with 2 topics is re-ordered to pass, like schedule_check.py", () => {
  const plan = addAll([piece("A", "shingles"), piece("B", "metal"), piece("C", "shingles"), piece("D", "metal")]);
  for (const day of new Set(plan.map((e) => dayOf(e.at!)))) assert.deepEqual(dayProblems(plan.filter((e) => dayOf(e.at!) === day)), []);
});

test("Metricool's own posts are never moved and count for back-to-back topics", () => {
  const ext: PlanEntry = { id: "mc:1", piece: "mc:1", lang: "en", topic: "metal", media: [], platforms: ["facebook_post"], at: zonedTime(TOMORROW, "07:05"), fixed: true };
  const late = NOW + 12 * 3600e3; // plan from tonight, so tomorrow is the first day with room
  const placed = placePiece(piece("A", "metal"), [ext], { now: late })!;
  const at = [...placed.values()];
  assert.ok(at.every((t) => dayOf(t) !== TOMORROW), "same topic as Metricool's post that day goes to another day first");
  const placed2 = placePiece(piece("B", "shingles"), [ext], { now: late })!;
  assert.ok([...placed2.values()].every((t) => Math.abs(t - ext.at!) >= 30 * 60e3), "the 7:00 slot is taken by Metricool's 7:05 post");
  assert.ok(!placed2.has("mc:1"));
});

test("daily platform caps are kept (Google Business: 2 a day)", () => {
  const gbp = (n: string, topic: PlanEntry["topic"]) => piece(n, topic).map((e) => ({ ...e, platforms: ["gbp_post" as const] }));
  const p2 = [...gbp("A", "shingles"), ...gbp("B", "metal")];
  const plan2: PlanEntry[] = [];
  for (const p of [p2.slice(0, 2), p2.slice(2)]) {
    const placed = placePiece(p, plan2, { now: NOW, caps: { gbp_post: 2 } })!;
    for (const e of p) plan2.push({ ...e, at: placed.get(e.id)! });
  }
  const perDay = new Map<string, number>();
  for (const e of plan2) perDay.set(dayOf(e.at!), (perDay.get(dayOf(e.at!)) ?? 0) + 1);
  assert.ok([...perDay.values()].every((n) => n <= 2));
});

test("topic and language guesses for posts made outside the Studio", () => {
  assert.equal(topicFromText("Does your metal roof pop when the sun hits it?"), "metal");
  assert.equal(topicFromText("If a commercial roof estimate calls for work at the metal wall cap"), "metal");
  assert.equal(topicFromText("Every seam on this flat roof gets fastened down"), "flat");
  assert.equal(topicFromText("Synthetic underlayment under the shingles"), "shingles");
  assert.equal(topicFromText("Roofs should be inspected twice a year"), "tips");
  assert.equal(topicFromText("A nivel nacional, un reemplazo de techo residencial costó en promedio $17,631"), "tips");
  assert.equal(topicFromText("Happy holidays from our crew"), null);
  assert.equal(langFromText("Cada costura de este techo plano. Llama al 956"), "es");
  assert.equal(langFromText("Every seam on this flat roof"), "en");
  assert.equal(langFromText("La revista Professional Roofing, de la NRCA, dice que los techos residenciales deben inspeccionarse dos veces al año."), "es");
  assert.equal(langFromText("Professional Roofing, the NRCA's magazine, says residential roofs should be inspected"), "en");
});

// ---------------------------------------------------------------- the service, end to end in memory
import { MemoryRepository } from "../src/db/repository.ts";
import { Studio } from "../src/domain/studio.ts";
import { Planner, PLAN_PIECES_KEY } from "../src/plan.ts";
const batchOf = async (repo: any, postId: string) => ((await repo.getSetting(PLAN_PIECES_KEY)) as Record<string, string>)[postId];

async function service(external: any[] = []) {
  const repo = new MemoryRepository();
  const now = () => NOW;
  const studio = new Studio(repo, () => new Date(NOW));
  const sent: string[] = [];
  const pipeline = {
    approve: (id: string, actor: string, at: string | null) => studio.approve(id, actor, at),
    send: async (id: string) => { sent.push(id); await studio.markSending(id); return studio.markScheduled(id, "mc-" + id.slice(0, 6)); },
  };
  const planner = new Planner({ repo, studio, pipeline, now, metricool: { listScheduled: async () => external } });
  let n = 0;
  async function batch(system: string) {
    const m = await studio.registerMedia({ driveFileId: `d${++n}`, name: `${system}.mp4`, mimeType: "video/mp4" });
    await studio.startAnalysis(m.id);
    await studio.finishAnalysis(m.id, { keep: true, score: 80, description: "x", roofSystem: system, reason: null });
    const ids: string[] = [];
    for (const language of ["en", "es"] as const)
      for (const platform of ["facebook_reel", "tiktok_video"] as const) {
        const p = await studio.createPost({ mediaIds: [m.id], platform, language });
        await studio.applyDraft(p.id, { body: language === "en" ? `Crew finishing a ${system} roof ${n}. Ask your roofer how it's done.` : `Cuadrilla terminando un techo ${n}. Pregúntale a tu techero cómo se hace.`, topicTag: "Roof" });
        await studio.setMediaRef(p.id, `job:abcdefghijklmnop${String(n).padStart(4, "0")}`);
        ids.push(p.id);
      }
    return ids;
  }
  return { repo, studio, planner, batch, sent };
}

test("plan service: batches are approved into slots, shown on the calendar, then sent by a person", async () => {
  const ext = { id: "999", at: new Date(zonedTime("2026-12-04", "14:30")).toISOString(), text: "Does your metal roof pop?", networks: ["facebook"], facebookType: "POST", draft: false };
  const { repo, planner, batch, sent } = await service([ext]);
  const a = await batch("shingles"), b = await batch("metal");
  const placedA = await planner.add(a, "george");
  await planner.add(b, "george");
  assert.equal(placedA.length, 2);
  for (const id of [...a, ...b]) assert.equal((await repo.getPost(id))!.status, "approved");
  // Both platforms of one language share one time.
  const enA = (await Promise.all(a.map((id) => repo.getPost(id)))).filter((p) => p!.language === "en").map((p) => p!.scheduledFor);
  assert.equal(new Set(enA).size, 1);
  const cal = await planner.view("2026-12-04", 3);
  const items = cal.days.flatMap((d) => d.items);
  assert.ok(items.some((i) => i.state === "other" && i.topic === "metal"), "Metricool's own post is on the calendar");
  assert.equal(items.filter((i) => i.state === "planned").length, 4);
  for (const d of cal.days) assert.deepEqual(d.problems, []);
  // Nothing went to Metricool until a person pressed Send.
  assert.equal(sent.length, 0);
  const res = await planner.send(null, "george");
  assert.equal(res.sent, 8);
  assert.deepEqual(res.errors, []);
});

test("plan service: removing a piece puts its posts back to waiting; topic changes re-place it", async () => {
  const { repo, planner, batch } = await service();
  const a = await batch("shingles");
  await planner.add(a, "george");
  const piece = await batchOf(repo, a[0]);
  const moved = await planner.setTopic(piece, "flat", "george");
  assert.equal(moved.length, 2);
  const cal = await planner.view(null, 3);
  assert.ok(cal.days.flatMap((d) => d.items).every((i) => i.topic === "flat"));
  await planner.remove(piece, "george");
  for (const id of a) {
    const p = (await repo.getPost(id))!;
    assert.equal(p.status, "ready_for_review");
    assert.equal(p.scheduledFor, null);
  }
});

test("posts made elsewhere: crowded ones are flagged and moved in Metricool; twins count once; topic can be set", async () => {
  const day = "2026-12-05";
  const at = (hm: string) => new Date(zonedTime(day, hm)).toISOString();
  const rows = [
    { id: "1", uuid: "u1", at: at("10:00"), text: "Roofs should be inspected twice a year.", networks: ["facebook"], facebookType: "POST", draft: true },
    { id: "2", uuid: "u2", at: at("10:00"), text: "Un reemplazo de techo costó en promedio $17,631.", networks: ["facebook"], facebookType: "POST", draft: true },
    { id: "3", uuid: "u3", at: at("10:30"), text: "Los techos deben inspeccionarse dos veces al año.", networks: ["facebook"], facebookType: "POST", draft: true },
    { id: "4", uuid: "u4", at: at("16:00"), text: "Fresh standing seam metal.", networks: ["tiktok"], facebookType: null, draft: true },
    { id: "5", uuid: "u5", at: at("16:01"), text: "Fresh standing seam metal.", networks: ["youtube"], facebookType: null, draft: true },
  ];
  const moves: string[] = [];
  const s = await service(rows);
  (s.planner as any).d.metricool.moveScheduled = async (id: string, iso: string) => {
    moves.push(id);
    const r = rows.find((x) => x.id === id)!;
    r.at = iso;
    return id;
  };
  let cal = await s.planner.view(day, 1);
  const items = cal.days[0].items;
  assert.equal(items.length, 4, "the TikTok and YouTube copies of one post count once");
  assert.ok(items.every((i) => i.topic), "every post made elsewhere got a topic");
  assert.equal(items.filter((i) => i.problem).length, 2, "the 10:00 twin and the 10:30 post are flagged");
  const res = await s.planner.fixDay(day, "george");
  assert.equal(res.moved, 2);
  cal = await s.planner.view(day, 1);
  assert.deepEqual(cal.days[0].problems, []);
  assert.ok(moves.length >= 2);
  assert.ok(rows.every((r) => r.at >= at("00:00")), "moved posts never go to an earlier day");
  await s.planner.setTopic("mc:u4", "flat", "george");
  cal = await s.planner.view(day, 1);
  assert.equal(cal.days[0].items.find((i) => i.piece === "mc:u4")!.topic, "flat");
});

test("plan service: a person can drag a planned post or a Metricool post to another time", async () => {
  const rows: any[] = [{ id: "7", uuid: "u7", at: new Date(zonedTime("2026-12-05", "10:00")).toISOString(), text: "Roof inspections twice a year.", networks: ["facebook"], facebookType: "POST", draft: true }];
  const s = await service(rows);
  (s.planner as any).d.metricool.moveScheduled = async (id: string, iso: string) => ((rows.find((r) => r.id === id).at = iso), id);
  const a = await s.batch("metal");
  await s.planner.add(a, "george");
  const target = new Date(zonedTime("2026-12-06", "13:00")).toISOString();
  const entry = `${await batchOf(s.repo, a[0])}:en`;
  await s.planner.moveTo(entry, target, "george");
  for (const id of a) { const p = (await s.repo.getPost(id))!; if (p.language === "en") assert.equal(p.scheduledFor, target); }
  await s.planner.moveTo("mc:u7", target, "george");
  assert.equal(rows[0].at, target);
  await assert.rejects(s.planner.moveTo(entry, new Date(NOW + 5 * 60e3).toISOString(), "george"), /too soon/);
});

test("plan service: two batches made from the same video stay two pieces (every reel shows on the plan)", async () => {
  const { studio, planner, batch } = await service();
  const first = await batch("shingles");
  const mediaIds = (await studio["repo"].getPost(first[0]))!.mediaIds;
  const second: string[] = [];
  for (const language of ["en", "es"] as const)
    for (const platform of ["facebook_reel", "tiktok_video", "youtube_short"] as const) {
      const p = await studio.createPost({ mediaIds, platform, language });
      await studio.applyDraft(p.id, { body: language === "en" ? "A second reel from the same shingle job. Ask your roofer." : "Otro video del mismo trabajo. Pregúntale a tu techero.", topicTag: "Roof" });
      await studio.setMediaRef(p.id, "job:zzzzzzzzzzzzzzzz0001");
      second.push(p.id);
    }
  await planner.add(first, "george");
  await planner.add(second, "george");
  const cal = await planner.view("2026-12-04", 7);
  const items = cal.days.flatMap((d) => d.items).filter((i) => i.state === "planned");
  assert.equal(items.length, 4, "two rows per batch, one per language");
  assert.equal(items.reduce((n, i) => n + i.posts.length, 0), 10, "every post is on the plan");
  // Same footage still never shares a day.
  const days = new Map<string, number>();
  for (const d of cal.days) for (const i of d.items) if (i.state === "planned" && i.lang === "en") days.set(d.day, (days.get(d.day) ?? 0) + 1);
  for (const n of days.values()) assert.equal(n, 1);
});

test("posts planned before batches were recorded: same footage made far apart counts as two pieces", async () => {
  const { pieceResolver, pieceOf: base } = await import("../src/plan.ts");
  const mk = (id: string, at: string) => ({ id, mediaIds: ["m1"], createdAt: at }) as any;
  const posts = [mk("a", "2026-12-05T10:00:00Z"), mk("b", "2026-12-05T10:00:05Z"), mk("c", "2026-12-05T11:00:00Z"), mk("d", "2026-12-05T11:00:03Z")];
  const pid = pieceResolver(posts, { d: "b123" });
  assert.equal(pid(posts[0]), base(posts[0]));
  assert.equal(pid(posts[1]), base(posts[0]));
  assert.equal(pid(posts[2]), base(posts[0]) + "-1");
  assert.equal(pid(posts[3]), "b123");
});

test("a TikTok post that failed on 4 hashtags is rebuilt with 5 on retry and goes back into the plan", async () => {
  const { repo, studio, planner } = await service();
  const m = await studio.registerMedia({ driveFileId: "dx", name: "shingles.mp4", mimeType: "video/mp4" });
  await studio.startAnalysis(m.id);
  await studio.finishAnalysis(m.id, { keep: true, score: 80, description: "x", roofSystem: "shingles", reason: null });
  const p = await studio.createPost({ mediaIds: [m.id], platform: "tiktok_video", language: "en" });
  await studio.applyDraft(p.id, { body: "Before a single shingle goes on, our crew nails synthetic underlayment down. Ask your roofer what goes under yours.", topicTag: "" });
  await studio.setMediaRef(p.id, "job:abcdefghijklmnop0042");
  await studio.approve(p.id, "george", new Date(NOW + 3 * 3600e3).toISOString());
  // As it was sent before the fix: the text ended with only 4 hashtags.
  const old = (await repo.getPost(p.id))!;
  old.text = old.text.replace(/\s#Roofing$/, "");
  await repo.updatePost(old, old.status);
  await studio.markSending(p.id);
  await studio.markSendFailed(p.id, "Not sent. Platform rules: TikTok video needs exactly 5 hashtags, has 4.");
  const again = await studio.retry(p.id, "george");
  assert.equal(again.text.match(/#[\p{L}\p{N}_]+/gu)!.length, 5);
  assert.ok(again.text.endsWith("#Roofing"));
  const placed = await planner.add([p.id], "george");
  assert.equal(placed.length, 1);
  assert.ok(Date.parse((await repo.getPost(p.id))!.scheduledFor!) > NOW);
});

test("retry keeps the video: a TikTok post that lost its video gets it back from its Facebook twin", async () => {
  const { repo, studio } = await service();
  const m = await studio.registerMedia({ driveFileId: "dy", name: "shingles.mp4", mimeType: "video/mp4" });
  await studio.startAnalysis(m.id);
  await studio.finishAnalysis(m.id, { keep: true, score: 80, description: "x", roofSystem: "shingles", reason: null });
  const ids: string[] = [];
  for (const platform of ["facebook_reel", "tiktok_video"] as const) {
    const p = await studio.createPost({ mediaIds: [m.id], platform, language: "es" });
    await studio.applyDraft(p.id, { body: "Antes de poner una sola teja, el equipo clava el papel sintético. Pregúntale a tu techero.", topicTag: "" });
    await studio.setMediaRef(p.id, "job:twinjobtwinjob0001");
    await studio.approve(p.id, "george", new Date(NOW + 3 * 3600e3).toISOString());
    ids.push(p.id);
  }
  // As the first "Fix and try again" left it: failed, no video, no approval.
  const tk = (await repo.getPost(ids[1]))!;
  await studio.markSending(tk.id);
  await studio.markSendFailed(tk.id, "This post has no finished media.");
  const broken = (await repo.getPost(tk.id))!;
  broken.mediaRef = null; broken.approvedBy = null; broken.approvedAt = null;
  await repo.updatePost(broken, broken.status);
  const again = await studio.retry(tk.id, "george");
  assert.equal(again.status, "approved");
  assert.equal(again.mediaRef, "job:twinjobtwinjob0001");
  assert.equal(again.approvedBy, "george");
  assert.equal(again.text.match(/#[\p{L}\p{N}_]+/gu)!.length, 5);
});

test("a post dropped on a day takes a planned slot, else a free half hour an hour from others", () => {
  const day = "2026-12-08";
  assert.equal(fmt(freeTimeOn(day, [], 0)!), "10:30 AM");
  const full = slotTimes(day);
  const t = freeTimeOn(day, full, 0)!;
  assert.ok(full.every((x) => Math.abs(x - t) >= 3600e3), fmt(t));
  assert.equal(fmt(t), "8:00 AM");
  const everyHour = Array.from({ length: 14 }, (_, i) => zonedTime(day, `${String(7 + i).padStart(2, "0")}:15`));
  assert.equal(freeTimeOn(day, everyHour, 0), null);
});

test("plan service: a post already sent to Metricool (Autopilot) can be dragged; Metricool is moved and its new id kept", async () => {
  const s = await service();
  const moves: [string, string][] = [];
  (s.planner as any).d.metricool.moveScheduled = async (id: string, iso: string) => (moves.push([id, iso]), "new-" + id);
  const a = await s.batch("gutters");
  await s.planner.add(a, "autopilot");
  await s.planner.send(null, "autopilot");
  const entry = `${await batchOf(s.repo, a[0])}:es`;
  let item = (await s.planner.view("2026-12-04", 7)).days.flatMap((d) => d.items).find((i) => i.entry === entry)!;
  assert.equal(item.state, "sent");
  assert.equal(item.canMove, true, "a post in Metricool can be dragged");
  const target = new Date(zonedTime("2026-12-08", "13:00")).toISOString();
  await s.planner.moveTo(entry, target, "george");
  const es = (await Promise.all(a.map((id) => s.repo.getPost(id)))).filter((p) => p!.language === "es");
  assert.equal(moves.length, es.length, "each platform's Metricool post moved");
  for (const p of es) { assert.equal(p!.scheduledFor, target); assert.match(p!.metricoolPostId!, /^new-/); assert.equal(p!.status, "scheduled"); }
  // A second drag right after works too (the new Metricool ids are used).
  await s.planner.moveToDay(entry, "2026-12-09", "george");
  assert.ok(moves.slice(es.length).every(([id]) => id.startsWith("new-")));
  item = (await s.planner.view("2026-12-04", 7)).days.flatMap((d) => d.items).find((i) => i.entry === entry)!;
  assert.equal(new Date(item.at).toLocaleDateString("en-CA", { timeZone: "America/Chicago" }), "2026-12-09");
  // Posted ones can't move.
  for (const p of es) { const q = (await s.repo.getPost(p!.id))!; q.status = "published"; await s.repo.updatePost(q, "scheduled"); }
  item = (await s.planner.view("2026-12-04", 7)).days.flatMap((d) => d.items).find((i) => i.entry === entry)!;
  assert.equal(item.canMove, false);
});
