import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { MemoryRepository } from "../src/db/repository.ts";
import { Studio } from "../src/domain/studio.ts";
import { buildApp } from "../src/web/app.ts";
import { hashPassword, makeSession } from "../src/web/auth.ts";
import { Leads } from "../src/leads.ts";
import { leadsByTopic, studioUtm, summarizeLeads, topicOfLead, withLeads, type Lead } from "../src/domain/leads.ts";
import { chooseTopics } from "../src/domain/autopilot.ts";

const SECRET = "mrvevt_" + randomBytes(32).toString("base64url");
const NOW = Date.parse("2026-12-09T03:00:00Z");

/** Signs a delivery exactly like Marva CRM's lib/events.mjs (eventHeaders + signEvent). */
function delivery(data: Record<string, unknown>, opts: { type?: string; time?: number; secret?: string; id?: string } = {}) {
  const id = opts.id ?? randomUUID(), type = opts.type ?? "lead.created";
  const body = JSON.stringify({ id, sequence: 1, type, occurredAt: new Date(NOW - 60e3).toISOString(), jobId: null, entity: { kind: "customer", id: data.customerId }, data });
  const time = String(opts.time ?? NOW), nonce = randomBytes(24).toString("hex");
  const sha = createHash("sha256").update(body).digest("hex");
  const mac = createHmac("sha256", opts.secret ?? SECRET).update([id, type, time, nonce, sha].join("\n")).digest("hex");
  return { body, headers: { "content-type": "application/json", "x-marva-event-id": id, "x-marva-event-type": type, "x-marva-event-time": time, "x-marva-event-nonce": nonce, "x-marva-event-signature": mac } };
}
const tiktokLead = { customerId: randomUUID(), number: "C-01234", leadSource: "tiktok", leadSourceLabel: "TikTok", channel: "website", utmSource: "tiktok", utmMedium: "social", utmCampaign: "studio_metal", referrer: "www.tiktok.com" };

async function setup(envSecret?: string) {
  const repo = new MemoryRepository();
  const leads = new Leads({ repo, envSecret, now: () => NOW });
  const app = buildApp({
    studio: new Studio(repo), repo, pipeline: {} as any, users: new Map([["george", hashPassword("correct horse battery")]]),
    preview: () => ({ url: "", headers: {} }), sessionSecret: "s".repeat(32), secureCookies: true, leads,
  });
  const cookie = `ss2_session=${makeSession("george", "s".repeat(32))}`;
  return { app, repo, leads, cookie };
}

test("a signed lead.created from the CRM is stored once; retries are not double counted", async () => {
  const { app, leads } = await setup(SECRET);
  const d = delivery(tiktokLead);
  const r = await app.inject({ method: "POST", url: "/hooks/crm-events", headers: d.headers, payload: d.body });
  assert.equal(r.statusCode, 200);
  assert.equal((await app.inject({ method: "POST", url: "/hooks/crm-events", headers: d.headers, payload: d.body })).json().duplicate, true);
  const all = await leads.list();
  assert.equal(all.length, 1);
  assert.equal(all[0]!.source, "tiktok");
  assert.equal(topicOfLead(all[0]!), "metal");
});

test("a signed booking credits a matching reel campaign and keeps a topic fallback for other leads", async () => {
  const { app, repo, leads } = await setup(SECRET);
  const studio = new Studio(repo, () => new Date(NOW - 3600e3));
  const media = await studio.registerMedia({ driveFileId: "metal", name: "metal.mp4", mimeType: "video/mp4" });
  await studio.startAnalysis(media.id);
  await studio.finishAnalysis(media.id, { keep: true, score: 85, description: "Metal roof", roofSystem: "metal", reason: null });
  const post = await studio.createPost({ mediaIds: [media.id], platform: "facebook_reel", language: "en" });
  await studio.applyDraft(post.id, { body: "A standing seam metal roof hides its fasteners. Ask how your panels will be attached.", topicTag: "MetalRoofing" });
  await studio.setMediaRef(post.id, "job:abcdefghijklmnop1234");
  await studio.approve(post.id, "george");
  await studio.markSending(post.id);
  const scheduled = await studio.markScheduled(post.id, "metricool-reel");
  const link = new URL(scheduled.text.match(/https:\/\/marvaroofing\.com\/\?\S+/)![0]);
  const utmCampaign = link.searchParams.get("utm_campaign");
  assert.equal(utmCampaign, `studio_metal_reel_${post.id}`);
  for (const d of [
    delivery({ ...tiktokLead, leadSource: "website", utmSource: "facebook", utmCampaign }),
    delivery({ ...tiktokLead, utmCampaign }),
    delivery(tiktokLead),
  ]) assert.equal((await app.inject({ method: "POST", url: "/hooks/crm-events", headers: d.headers, payload: d.body })).statusCode, 200);
  assert.deepEqual((await leads.list()).flatMap((l) => l.postId ?? []), [post.id]);
  assert.deepEqual(await leads.byTopic(), { metal: 3 });
  assert.deepEqual(await leads.byTopic(28, { unattributedOnly: true }), { metal: 2 });
});

test("bad signatures, expired times and an unconnected Studio are refused (the CRM retries 5xx, not 401)", async () => {
  const { app } = await setup(SECRET);
  const wrong = delivery(tiktokLead, { secret: "mrvevt_someone_else_secret_value" });
  assert.equal((await app.inject({ method: "POST", url: "/hooks/crm-events", headers: wrong.headers, payload: wrong.body })).statusCode, 401);
  const old = delivery(tiktokLead, { time: NOW - 10 * 60e3 });
  assert.equal((await app.inject({ method: "POST", url: "/hooks/crm-events", headers: old.headers, payload: old.body })).statusCode, 401);
  const d = delivery(tiktokLead);
  assert.equal((await app.inject({ method: "POST", url: "/hooks/crm-events", headers: d.headers, payload: d.body.replace("tiktok", "youtube") })).statusCode, 401, "body changed after signing");
  const none = await setup();
  assert.equal((await none.app.inject({ method: "POST", url: "/hooks/crm-events", headers: d.headers, payload: d.body })).statusCode, 503);
});

test("other event types are acknowledged and ignored", async () => {
  const { app, leads } = await setup(SECRET);
  const d = delivery({ number: "M-1" }, { type: "job.created" });
  assert.equal((await app.inject({ method: "POST", url: "/hooks/crm-events", headers: d.headers, payload: d.body })).statusCode, 200);
  assert.equal((await leads.list()).length, 0);
});

test("the office pastes the CRM secret once on What's working; then deliveries count", async () => {
  const { app, cookie, leads } = await setup();
  assert.equal((await app.inject({ method: "GET", url: "/api/leads", headers: { cookie } })).json().connected, false);
  const bad = await app.inject({ method: "POST", url: "/api/leads/connect", headers: { cookie, "x-requested-with": "ss2" }, payload: { secret: "short" } });
  assert.equal(bad.statusCode, 422);
  const ok = await app.inject({ method: "POST", url: "/api/leads/connect", headers: { cookie, "x-requested-with": "ss2" }, payload: { secret: SECRET } });
  assert.equal(ok.statusCode, 200);
  const d = delivery(tiktokLead);
  assert.equal((await app.inject({ method: "POST", url: "/hooks/crm-events", headers: d.headers, payload: d.body })).statusCode, 200);
  const view = (await app.inject({ method: "GET", url: "/api/leads?days=28", headers: { cookie } })).json();
  assert.equal(view.connected, true);
  assert.deepEqual(view.bySource, [{ label: "TikTok", leads: 1, social: true }]);
  assert.deepEqual(view.byTopic, [{ label: "Metal", leads: 1 }]);
  assert.equal((await leads.list()).length, 1);
  assert.equal((await app.inject({ method: "POST", url: "/api/leads/connect", payload: { secret: SECRET } })).statusCode, 401, "needs sign-in");
});

const lead = (source: string, at: string, utmCampaign = "", label = source): Lead =>
  ({ id: randomUUID(), at, customerId: randomUUID(), source, sourceLabel: label, channel: "website", utmSource: "", utmMedium: "", utmCampaign });

test("summary counts leads per platform and roof system inside the period only", () => {
  const xs = [lead("instagram", "2026-12-08T10:00:00Z", "studio_shingles"), lead("instagram", "2026-12-07T10:00:00Z"), lead("ai_receptionist", "2026-12-06T10:00:00Z", "", "AI Receptionist"),
    lead("youtube", "2026-12-05T10:00:00Z", "studio_shingles"), lead("tiktok", "2026-10-01T10:00:00Z", "studio_metal")];
  const s = summarizeLeads(xs, NOW, 28, true);
  assert.equal(s.total, 4);
  assert.equal(s.social, 3);
  assert.deepEqual(s.bySource, [{ label: "Instagram", leads: 2, social: true }, { label: "AI Receptionist", leads: 1, social: false }, { label: "YouTube", leads: 1, social: true }]);
  assert.deepEqual(s.byTopic, [{ label: "Shingles", leads: 2 }]);
  assert.deepEqual(leadsByTopic(xs, NOW, 28), { shingles: 2 });
});

test("leads outweigh views when Autopilot ranks roof systems", () => {
  assert.deepEqual(withLeads({ metal: 1.6, shingles: 0.9 }, { shingles: 2 }), { metal: 1.6, shingles: 2.9 });
  assert.deepEqual(withLeads(null, { gutters: 1, tpo: 1 }), { gutters: 2, tpo: 2 });
  assert.equal(withLeads(null, { gutters: 1 }), null, "one system alone can't be compared");
  const stock = new Map(["shingles", "metal", "gutters"].map((t) => [t as any, { videos: [], photos: [{ id: t, score: 1 }, { id: t + "2", score: 1 }, { id: t + "3", score: 1 }] }]));
  const lastUsed = { shingles: "2026-12-08", metal: "2026-12-01", gutters: "2026-12-08" };
  const { picked } = chooseTopics({ stock: stock as any, lastUsed, lastReel: {}, topicsPerDay: 2, reelsPerDay: 0, scores: withLeads({ metal: 1.2, shingles: 1, gutters: 1 }, { gutters: 3 }) });
  assert.deepEqual(picked.map((p) => p.topic), ["metal", "gutters"], "oldest keeps its slot, then the system with leads");
});

test("Studio link tags name the platform and the roof system", () => {
  assert.equal(studioUtm("youtube", "metal"), "?utm_source=youtube&utm_medium=social&utm_campaign=studio_metal");
  assert.equal(studioUtm("gbp", null), "?utm_source=google&utm_medium=organic&utm_campaign=studio_other");
});
