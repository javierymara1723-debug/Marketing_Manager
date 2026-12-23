import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryRepository } from "../src/db/repository.ts";
import { Studio } from "../src/domain/studio.ts";
import { buildApp, enabledPlatforms } from "../src/web/app.ts";
import { hashPassword, makeSession, readSession } from "../src/web/auth.ts";

async function setup() {
  const repo = new MemoryRepository();
  const studio = new Studio(repo);
  const calls: string[] = [];
  const pipeline = {
    createPosts: async () => [],
    startPosts: async () => [],
    prepareMedia: async (p: any) => p,
    reelRules: async () => (await import("../src/domain/reelRules.ts")).readReelRules(await repo.getSetting("reel_rules")),
    mediaState: async () => ({ state: "done", error: null }),
    thumb: async () => Buffer.from("JPEG"),
    approveAndSend: async (id: string, actor: string) => (calls.push(`approve ${id} ${actor}`), (await repo.getPost(id))!),
    send: async (id: string) => (await repo.getPost(id))!,
    setRoofSystem: (id: string, system: string | null, actor: string) => studio.setRoofSystem(id, system, actor),
    tick: async () => void calls.push("tick"),
    reanalyze: async (id: string) => (await repo.getMedia(id))!,
  };
  const app = buildApp({
    studio, repo, pipeline: pipeline as any, users: new Map([["george", hashPassword("correct horse battery")]]),
    preview: () => ({ url: "http://renderer/x", headers: {} }), sessionSecret: "s".repeat(32), secureCookies: true,
    fetch: (async () => new Response(Buffer.from("MP4DATA"), { headers: { "content-type": "video/mp4" } })) as any,
  });
  return { app, repo, studio, calls };
}

test("public /health shows which build is live (proof a GitHub deploy went out)", async () => {
  const { app } = await setup();
  const res = await app.inject({ method: "GET", url: "/health" });
  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.equal(body.ok, true);
  assert.equal(body.build, (await import("../src/version.ts")).DEPLOY_MARKER);
  // The outside watchdog reads this: false means no reels are being made (a reel never goes out without a voice over).
  assert.equal(typeof body.reelVoice, "boolean");
});

test("the reel voice counts as connected only with a real vidIQ key", async () => {
  const { reelVoiceConfigured } = await import("../src/domain/reelRecipe.ts");
  assert.equal(reelVoiceConfigured({ VIDIQ_API_KEY: "abc" }), true);
  assert.equal(reelVoiceConfigured({ VIDIQ_API_KEY: "  " }), false);
  assert.equal(reelVoiceConfigured({}), false);
});

// Tripwire (George, Dec 13 2026): reels went out silent for three days after a change removed the voice from
// the production wiring and rewrote the tests to expect silence. Do not delete or weaken this test to get green.
// If the voice provider really has to change, keep a voice wired here and get George's OK first.
test("production wiring gives every reel a voice over", async () => {
  const { readFile } = await import("node:fs/promises");
  const server = await readFile(new URL("../src/server.ts", import.meta.url), "utf8");
  const maker = server.slice(server.indexOf("new ReelMaker({"), server.indexOf("});", server.indexOf("new ReelMaker({")));
  assert.match(maker, /\bvoice:\s*vidiqKey \? new VidiqVoice\(/, "server.ts must pass a voice to ReelMaker: a reel is never made without a voice over");
  assert.match(maker, /\bwriter:/, "server.ts must pass a script writer to ReelMaker");
  assert.doesNotMatch(server, /silentReelsOk/, "silentReelsOk is for the demo and tests only, never production");
});

// Tripwire (George, Dec 14 2026): stories have a voice over, same as reels. Do not delete or weaken this test.
test("production wiring gives every story a voice over", async () => {
  const { readFile } = await import("node:fs/promises");
  const server = await readFile(new URL("../src/server.ts", import.meta.url), "utf8");
  const at = server.indexOf("new Stories({");
  const stories = server.slice(at, server.indexOf("log:", at));
  assert.match(stories, /\bvoice:\s*vidiqKey \? new VidiqVoice\(/, "server.ts must pass a voice to Stories: a story is never made without a voice over");
});

// Tripwire (George, Dec 22 2026): standing seam reels showed metal deck because nothing looked at the clips.
// Do not delete or weaken this test.
test("production wiring looks at every clip before a reel uses it", async () => {
  const { readFile } = await import("node:fs/promises");
  const server = await readFile(new URL("../src/server.ts", import.meta.url), "utf8");
  const at = server.indexOf("new Pipeline({");
  assert.match(server.slice(at, server.indexOf("});", at)), /\bfootage:\s*claudeKey \? new ClaudeFootageLooker\(new ClaudeClient\(\)\) : blindLooker/, "server.ts must pass a footage looker to Pipeline");
});

test("sessions: tampered or expired cookies are refused", () => {
  const s = makeSession("george", "k", 1000);
  assert.equal(readSession(`ss2_session=${s}`, "k", 2000), "george");
  assert.equal(readSession(`ss2_session=${s}x`, "k", 2000), null);
  assert.equal(readSession(`ss2_session=${s}`, "other", 2000), null);
  assert.equal(readSession(`ss2_session=${s}`, "k", 1000 + 13 * 3600e3), null);
});

test("API needs sign-in and our own page header; login works and is rate limited", async () => {
  const { app, calls } = await setup();
  assert.equal((await app.inject({ method: "GET", url: "/api/posts" })).statusCode, 401);
  const bad = await app.inject({ method: "POST", url: "/login", payload: { user: "george", password: "nope" } });
  assert.equal(bad.statusCode, 401);
  const ok = await app.inject({ method: "POST", url: "/login", payload: { user: "george", password: "correct horse battery" } });
  assert.equal(ok.statusCode, 200);
  const cookie = String(ok.headers["set-cookie"]).split(";")[0]!;
  assert.match(String(ok.headers["set-cookie"]), /HttpOnly; SameSite=Strict/);
  assert.equal((await app.inject({ method: "GET", url: "/api/posts", headers: { cookie } })).statusCode, 200);
  assert.equal((await app.inject({ method: "POST", url: "/api/tick", headers: { cookie } })).statusCode, 403);
  assert.equal((await app.inject({ method: "POST", url: "/api/tick", headers: { cookie, "x-requested-with": "ss2" } })).statusCode, 200);
  assert.deepEqual(calls, ["tick"]);
  for (let i = 0; i < 5; i++) await app.inject({ method: "POST", url: "/login", payload: { user: "maria", password: "x" } });
  assert.equal((await app.inject({ method: "POST", url: "/login", payload: { user: "maria", password: "x" } })).statusCode, 429);
});

test("approve records the signed-in person; bad input and rule errors read clearly", async () => {
  const { app, repo, studio, calls } = await setup();
  const cookie = `ss2_session=${makeSession("george", "s".repeat(32))}`;
  const h = { cookie, "x-requested-with": "ss2" };
  const m = await studio.registerMedia({ driveFileId: "d", name: "a.jpg", mimeType: "image/jpeg" });
  await studio.startAnalysis(m.id);
  await studio.finishAnalysis(m.id, { keep: true, score: 80, description: "x", roofSystem: null, reason: null });
  const post = await studio.createPost({ mediaIds: [m.id], platform: "facebook_post", language: "en" });
  const r = await app.inject({ method: "POST", url: `/api/posts/${post.id}/approve`, headers: h, payload: { scheduledFor: null } });
  assert.equal(r.statusCode, 200);
  assert.deepEqual(calls, [`approve ${post.id} george`]);
  const bad = await app.inject({ method: "POST", url: "/api/posts", headers: h, payload: { mediaIds: ["nope"] } });
  assert.equal(bad.statusCode, 422);
  const edit = await app.inject({ method: "PUT", url: `/api/posts/${post.id}`, headers: h, payload: { body: "x", topicTag: "y" } });
  assert.equal(edit.statusCode, 422);
  assert.match(edit.json().error, /can't be edited/);
  assert.equal((await app.inject({ method: "GET", url: `/api/posts/${post.id}/preview`, headers: h })).statusCode, 404);
  await studio.applyDraft(post.id, { body: "Shingles age. Ask for photos.", topicTag: "Roof" });
  await studio.setMediaRef(post.id, "source:abcdefghijklmnop1234");
  // Jumping to a moment in the video needs parts of the file.
  const part = await app.inject({ method: "GET", url: `/api/posts/${post.id}/preview`, headers: { ...h, range: "bytes=3-" } });
  assert.deepEqual([part.statusCode, part.body, part.headers["content-range"]], [206, "DATA", "bytes 3-6/7"]);
  assert.equal((await app.inject({ method: "GET", url: `/api/posts/${post.id}/preview`, headers: { ...h, range: "bytes=9-" } })).statusCode, 416);
  const prev = await app.inject({ method: "GET", url: `/api/posts/${post.id}/preview`, headers: h });
  assert.equal(prev.statusCode, 200);
  assert.equal(prev.body, "MP4DATA");
  assert.equal((await repo.getPost(post.id))!.status, "ready_for_review");
});

test("the page is served with a content security policy", async () => {
  const { app } = await setup();
  const res = await app.inject({ method: "GET", url: "/" });
  assert.equal(res.statusCode, 200);
  assert.match(String(res.headers["content-security-policy"]), /default-src 'self'/);
  assert.match(res.body, /Marva Social Studio/);
});

test("the Photo library accepts only known roof-system labels and records the reviewer", async () => {
  const { app, repo, studio } = await setup();
  const m = await studio.registerMedia({ driveFileId: "d", name: "IMG_3939.mov", mimeType: "video/quicktime" });
  const url = `/api/media/${m.id}/roof-system`;
  const headers = { cookie: `ss2_session=${makeSession("george", "s".repeat(32))}`, "x-requested-with": "ss2" };
  assert.equal((await app.inject({ method: "PUT", url, headers, payload: { roofSystem: "metal" } })).statusCode, 422);
  await studio.startAnalysis(m.id);
  await studio.finishAnalysis(m.id, { keep: false, score: 80, description: "", roofSystem: null, reason: "Review needed." });
  assert.equal((await app.inject({ method: "PUT", url, headers, payload: { roofSystem: "made_up" } })).statusCode, 422);
  assert.equal((await app.inject({ method: "PUT", url, headers, payload: { roofSystem: "tpo" } })).json().roofSystem, "tpo");
  assert.equal((await repo.getMedia(m.id))!.status, "rejected");
  assert.ok((await repo.listEvents(m.id)).some((e) => e.actor === "george" && e.note === "roof system set to tpo"));
  assert.equal((await app.inject({ method: "PUT", url, headers, payload: { roofSystem: null } })).json().roofSystem, null);
});

test("Instagram is off until Metricool shows it connected, and refused by the API while off", async () => {
  assert.ok(!enabledPlatforms("").includes("instagram_reel"));
  assert.ok(!enabledPlatforms("", new Set(["facebook"])).includes("instagram_post"));
  assert.ok(!enabledPlatforms("").includes("instagram_story"), "Instagram Stories are off too until Metricool shows Instagram");
  assert.deepEqual(enabledPlatforms("", new Set(["instagram"])).filter((p) => p.startsWith("instagram")), ["instagram_post", "instagram_reel", "instagram_story"]);
  assert.deepEqual(enabledPlatforms("tiktok_video, instagram_reel"), ["instagram_reel", "tiktok_video"]);
  const { app, studio } = await setup();
  const cookie = `ss2_session=${makeSession("george", "s".repeat(32))}`;
  const me = await app.inject({ method: "GET", url: "/api/me", headers: { cookie } });
  assert.ok(!me.json().platforms.some((p: { id: string }) => p.id === "instagram_reel"));
  const m = await studio.registerMedia({ driveFileId: "d", name: "a.mp4", mimeType: "video/mp4" });
  const r = await app.inject({ method: "POST", url: "/api/posts", headers: { cookie, "x-requested-with": "ss2" },
    payload: { mediaIds: [m.id], platforms: ["instagram_reel"], languages: ["en"] } });
  assert.equal(r.statusCode, 422);
  assert.match(r.json().error, /Not turned on yet/);
});

test("reel rules: read defaults, save valid changes, refuse bad ones", async () => {
  const { app } = await setup();
  const login = await app.inject({ method: "POST", url: "/login", payload: { user: "george", password: "correct horse battery" } });
  const cookie = String(login.headers["set-cookie"]).split(";")[0]!;
  const h = { cookie, "x-requested-with": "ss2" };
  const first = (await app.inject({ method: "GET", url: "/api/settings/reel-rules", headers: h })).json();
  assert.equal(first.rules.maxSeconds, 45);
  const changed = { ...first.rules, maxSeconds: 30, writingGuide: "Start with a question." };
  assert.equal((await app.inject({ method: "PUT", url: "/api/settings/reel-rules", headers: h, payload: changed })).statusCode, 200);
  assert.equal((await app.inject({ method: "GET", url: "/api/settings/reel-rules", headers: h })).json().rules.maxSeconds, 30);
  assert.equal((await app.inject({ method: "PUT", url: "/api/settings/reel-rules", headers: h, payload: { ...changed, maxSeconds: 999 } })).statusCode, 422);
});

test("cron tick needs the key", async () => {
  const { app } = await setup();
  const bad = await app.inject({ method: "GET", url: "/cron/tick?key=nope" });
  assert.equal(bad.statusCode, 403);
});
