import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryRepository } from "../src/db/repository.ts";
import { Studio } from "../src/domain/studio.ts";
import { buildApp } from "../src/web/app.ts";
import { hashPassword, makeSession } from "../src/web/auth.ts";
import { NextdoorPoster, nextdoorText, ND_LOG_KEY } from "../src/nextdoor.ts";
import { authorizeUrl } from "../src/integrations/nextdoor.ts";

const TUE_11AM = Date.parse("2026-12-15T17:00:00Z"); // Tuesday 11 AM Central
const WED_11AM = Date.parse("2026-12-16T17:00:00Z");
const REDIRECT = "https://studio-staging.marvaroofing.com/nextdoor/callback";

test("authorize link and post text", () => {
  const u = authorizeUrl({ clientId: "abc123", redirectUri: REDIRECT });
  assert.ok(u.startsWith("https://www.nextdoor.com/v3/authorize/?scope=openid%20post%3Awrite%20post%3Aread%20profile%3Aread&client_id=abc123&redirect_uri="));
  const t = nextdoorText({ body: "Check your gutters after a storm. #RGV #MarvaRoofing" });
  assert.match(t, /^Check your gutters after a storm\.\n\nMarva Roofing, family- and veteran-owned in Edinburg/);
  assert.doesNotMatch(t, /#/);
});

async function setup(now: number) {
  const repo = new MemoryRepository();
  let clock = now - 2 * 86400e3;
  const studio = new Studio(repo, () => new Date(clock));
  const calls: { url: string; init?: RequestInit }[] = [];
  const fetch = (async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    if (url.startsWith("https://auth.nextdoor.com/v2/token")) return new Response(JSON.stringify({ access_token: "tok", token_type: "Bearer", expires_in: 31536000 }));
    if (url.endsWith("/me/profiles")) return new Response(JSON.stringify({ primary_profile_id: "1", profile_list: [{ id: "1", first_name: "George", is_neighbor_profile: true }, { id: "biz9", business_name: "Marva Roofing", is_business_profile: true }] }));
    if (url.endsWith("/post/create/")) return new Response(JSON.stringify({ result: "success", share_link: "https://nextdoor.com/p/abc" }));
    return new Response("{}", { status: 404 });
  }) as unknown as typeof globalThis.fetch;
  const nd = new NextdoorPoster({ repo, publish: async (ref) => `https://video.example/pub/${ref.split(":")[1]}.jpg`, redirectUri: REDIRECT, fetch, now: () => now });
  const app = buildApp({
    studio, repo, pipeline: {} as any, users: new Map([["george", hashPassword("correct horse battery")]]),
    preview: () => ({ url: "", headers: {} }), sessionSecret: "s".repeat(32), secureCookies: true, nextdoor: nd,
  });
  const headers = { cookie: `ss2_session=${makeSession("george", "s".repeat(32))}`, "x-requested-with": "ss2" };
  // An English Facebook photo post that went out yesterday.
  const m = await studio.registerMedia({ driveFileId: "d1", name: "roof.jpg", mimeType: "image/jpeg" });
  await studio.startAnalysis(m.id);
  await studio.setMediaSource(m.id, "src1", 0);
  await studio.finishAnalysis(m.id, { keep: true, score: 80, description: "New shingle roof", roofSystem: "shingles", reason: null });
  const p = await studio.createPost({ mediaIds: [m.id], platform: "facebook_post", language: "en" });
  await studio.applyDraft(p.id, { body: "New shingle roof in Pharr. Ask your roofer about ridge vents.", topicTag: "Roof" });
  await studio.setMediaRef(p.id, "source:photosource1234abcd");
  await studio.approve(p.id, "autopilot", new Date(now - 86400e3 + 3600e3).toISOString());
  await studio.markSending(p.id);
  await studio.markScheduled(p.id, "mc-1");
  clock = now;
  return { repo, nd, app, headers, calls, postId: p.id };
}

test("the return address explains itself when opened by hand", async () => {
  const { app } = await setup(TUE_11AM);
  const r = await app.inject({ method: "GET", url: "/nextdoor/callback" });
  assert.equal(r.statusCode, 200);
  assert.match(r.body, /Nextdoor return address/);
  const cancelled = await app.inject({ method: "GET", url: "/nextdoor/callback?error=access_denied" });
  assert.match(cancelled.body, /cancelled/);
  const withCode = await app.inject({ method: "GET", url: "/nextdoor/callback?code=abc<script>" });
  assert.doesNotMatch(withCode.body, /<script>fetch/);
});

test("connect, then post on Tuesday once, by itself", async () => {
  const { repo, nd, app, headers, calls, postId } = await setup(TUE_11AM);
  // Not connected: the text waits on the page for a person.
  let v = (await app.inject({ method: "GET", url: "/api/nextdoor", headers })).json();
  assert.equal(v.connected, false);
  assert.equal(v.today.postId, postId);
  assert.equal((await nd.run()), null);

  assert.equal((await app.inject({ method: "POST", url: "/api/nextdoor/app", headers, payload: { clientId: "x", clientSecret: "y" } })).statusCode, 422);
  assert.equal((await app.inject({ method: "POST", url: "/api/nextdoor/app", headers, payload: { clientId: "client-123", clientSecret: "secret-abcdef" } })).statusCode, 200);
  const go = await app.inject({ method: "GET", url: "/nextdoor/connect", headers });
  assert.equal(go.statusCode, 302);
  assert.match(go.headers.location as string, /client_id=client-123/);
  const page = await app.inject({ method: "GET", url: "/nextdoor/callback?code=good-code_1" });
  assert.match(page.body, /"code":"good-code_1"|code:"good-code_1"/);
  assert.equal((await app.inject({ method: "POST", url: "/api/nextdoor/finish", payload: { code: "good-code_1" }, headers: { "x-requested-with": "ss2" } })).statusCode, 401);
  const fin = await app.inject({ method: "POST", url: "/api/nextdoor/finish", headers, payload: { code: "good-code_1" } });
  assert.equal(fin.statusCode, 200);
  assert.equal(fin.json().profile, "Marva Roofing");
  const tokenCall = calls.find((c) => c.url.startsWith("https://auth.nextdoor.com"))!;
  assert.equal((tokenCall.init!.headers as Record<string, string>).Authorization, `Basic ${Buffer.from("client-123:secret-abcdef").toString("base64")}`);

  await new Promise((r) => setTimeout(r, 20));
  const created = calls.filter((c) => c.url.endsWith("/post/create/"));
  assert.equal(created.length, 1);
  const body = JSON.parse(String(created[0]!.init!.body));
  assert.equal(body.secure_profile_id, "biz9");
  assert.deepEqual(body.media_attachments, ["https://video.example/pub/photosource1234abcd.jpg"]);
  assert.match(body.body_text, /^New shingle roof in Pharr/);
  assert.match(body.smartlink_url, /utm_source=nextdoor/);
  // Once a day only, and only on Tue/Thu/Sat.
  assert.equal(await nd.run(), null);
  assert.equal(calls.filter((c) => c.url.endsWith("/post/create/")).length, 1);
  const log = (await repo.getSetting(ND_LOG_KEY)) as { link: string }[];
  assert.equal(log[0]!.link, "https://nextdoor.com/p/abc");
  v = (await app.inject({ method: "GET", url: "/api/nextdoor", headers })).json();
  assert.equal(v.connected, true);
  assert.equal(v.today, null);
});

test("no posts on other days", async () => {
  const { nd, calls } = await setup(WED_11AM);
  await nd.saveApp("client-123", "secret-abcdef", "george");
  await nd.finishConnect("c0de", "george");
  assert.equal(await nd.run(), null);
  assert.equal(calls.filter((c) => c.url.endsWith("/post/create/")).length, 0);
});
