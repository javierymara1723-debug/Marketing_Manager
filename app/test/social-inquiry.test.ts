import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { MemoryRepository } from "../src/db/repository.ts";
import { CRM_INQUIRY_URL, classifyInquiry, inquiryPayload, mightAskForWork, signCrmRequest, type SocialComment } from "../src/domain/socialInquiry.ts";
import { SocialInquiries, INQUIRY_STATE_KEY } from "../src/socialInquiries.ts";
import { sealToken } from "../src/integrations/youtube.ts";
import { YT_TOKEN_KEY } from "../src/shortsFinisher.ts";

const NOW = Date.parse("2026-12-09T15:00:00Z");
const SUB = "66e15bf7-60d2-4724-93d3-a0e1629175a1", CRM_SECRET = "mrvevt_test_secret_0123456789";

test("the first filter lets through quote, inspection and Spanish price questions, not praise", () => {
  for (const t of ["How much for a metal roof like this?", "Can someone come look at my roof in Weslaco", "¿Cuánto cuesta un techo de metal?", "Necesito cambiar mi techo, tienen número?", "do you guys do insurance claims", "I have a leak over my kitchen"])
    assert.ok(mightAskForWork(t), t);
  for (const t of ["Great job guys!", "🔥🔥🔥", "Que bonito quedó", "first"]) assert.ok(!mightAskForWork(t), t);
});

test("the payload names the platform, the person, the video and its roof system, and the signature is the CRM's subscriber check", () => {
  const c: SocialComment = { id: "UgxAbc", platform: "youtube", author: "@MariaGarza956", authorUrl: "http://www.youtube.com/@MariaGarza956", authorChannelId: "UC1",
    text: "How much for a metal roof in McAllen?", postId: "vid1", postUrl: "https://www.youtube.com/watch?v=vid1", postTitle: "Standing seam metal roof in McAllen | Marva Roofing", publishedAt: "2026-12-09T14:00:00Z" };
  const p = inquiryPayload(c, { asksForWork: true, reason: "asks for a price", language: "en" });
  assert.deepEqual({ id: p.requestId, name: p.name, handle: p.handle, topic: p.topic, profileUrl: p.profileUrl, kind: p.kind }, { id: "yt:UgxAbc", name: "MariaGarza956", handle: "@MariaGarza956", topic: "metal", profileUrl: "", kind: "comment" });
  const body = JSON.stringify(p), h = signCrmRequest(SUB, CRM_SECRET, body, String(NOW), "ab".repeat(24));
  // Same as Marva CRM lib/events.mjs verifySubscriberRequest.
  const expected = createHmac("sha256", CRM_SECRET).update([SUB, String(NOW), "ab".repeat(24), createHash("sha256").update(body).digest("hex")].join("\n")).digest("hex");
  assert.equal(h["x-marva-signature"], expected);assert.equal(h["x-marva-subscriber"], SUB);assert.match(h["x-marva-time"]!, /^\d{13}$/);
});

function fakes(comments: any[]) {
  const posted: { url: string; body: any; headers: any }[] = [];
  const fetchImpl = (async (url: string, init: any) => {
    const u = String(url);
    if (u.startsWith("https://oauth2.googleapis.com/token")) return Response.json({ access_token: "tok", expires_in: 3600 });
    if (u.includes("/channels?")) return Response.json({ items: [{ id: "UCmarva", snippet: { title: "Marva Roofing" }, contentDetails: { relatedPlaylists: { uploads: "UU" } } }] });
    if (u.includes("/commentThreads?")) return Response.json({ items: comments });
    if (u.includes("/videos?")) return Response.json({ items: [{ id: "vid1", snippet: { title: "Metal roof install in Edinburg" } }] });
    if (u === CRM_INQUIRY_URL) { posted.push({ url: u, body: JSON.parse(init.body), headers: init.headers }); return Response.json({ accepted: true, state: "created" }); }
    throw new Error("unexpected " + u);
  }) as unknown as typeof fetch;
  return { posted, fetchImpl };
}
const thread = (id: string, text: string, author = "@Someone", channel = "UCother") => ({ id, snippet: { videoId: "vid1", topLevelComment: { id, snippet: { authorDisplayName: author, authorChannelUrl: `http://www.youtube.com/${author}`, authorChannelId: { value: channel }, textOriginal: text, publishedAt: "2026-12-09T14:30:00Z" } } } });

test("one pass uses Studio rules to send real requests and skips Marva's own comments, praise, and repeat deliveries", async () => {
  const repo = new MemoryRepository();
  await repo.setSetting(YT_TOKEN_KEY, sealToken("refresh", "s3ssion"));
  const { posted, fetchImpl } = fakes([thread("c1", "How much for a roof like this in Mission?"), thread("c2", "Great job!"), thread("c3", "How much? Reply to us", "@MarvaRoofing", "UCmarva"), thread("c4", "how much do you guys pay roofers, I need a job")]);
  const svc = new SocialInquiries({
    repo, oauth: { clientId: "c", clientSecret: "s", redirectUri: "https://x/cb" }, secret: "s3ssion", fetch: fetchImpl, now: () => NOW,
    credentials: async () => ({ subscriberId: SUB, secret: CRM_SECRET }),
  });
  assert.deepEqual(await svc.run(true), { checked: 3, sent: 1 });
  assert.equal(posted.length, 1);assert.equal(posted[0]!.body.requestId, "yt:c1");assert.equal(posted[0]!.body.topic, "metal");assert.equal(posted[0]!.headers["x-marva-subscriber"], SUB);
  assert.deepEqual(await svc.run(true), { checked: 0, sent: 0 });
  assert.equal(posted.length, 1);
  assert.equal(await svc.run(), null, "waits 30 minutes between passes unless forced");
  const view = await svc.view();
  assert.equal(view.recent.length, 1);assert.equal(view.recent[0]!.note, "new lead");assert.ok(view.linked && view.youtube);
  assert.ok(((await repo.getSetting(INQUIRY_STATE_KEY)) as any).seen.includes("c2"));
});

test("Studio inquiry rules understand direct Spanish requests and skip trivia", () => {
  const direct = ["Necesito reparar mi techo, ¿me pueden llamar?", "¿Cuánto cuesta un techo de metal?", "¿Dan servicio en Weslaco?"];
  for (const text of direct) {
    assert.ok(mightAskForWork(text));
    assert.equal(classifyInquiry(text).language, "es");
    assert.equal(classifyInquiry(text).asksForWork, true, text);
  }
  for (const text of ["How much does roof pitch change the air flow?", "I'm looking for a job as a roofer.", "You can inspect for that every year."])
    assert.equal(classifyInquiry(text).asksForWork, false, text);
});

test("nothing runs until the Studio is linked to the CRM (receiver id and secret)", async () => {
  const repo = new MemoryRepository();
  await repo.setSetting(YT_TOKEN_KEY, sealToken("refresh", "s3ssion"));
  const { fetchImpl } = fakes([]);
  const svc = new SocialInquiries({ repo, oauth: { clientId: "c", clientSecret: "s", redirectUri: "https://x/cb" }, secret: "s3ssion", fetch: fetchImpl, now: () => NOW,
    credentials: async () => null, classify: async () => { throw new Error("no"); } });
  assert.equal(await svc.run(true), null);
});

test("the CRM receiver id can be added later without pasting the secret again", async () => {
  const { Leads } = await import("../src/leads.ts");
  const repo = new MemoryRepository();
  const leads = new Leads({ repo });
  await assert.rejects(leads.connect("", "george", SUB), /receiver secret/);
  await leads.connect(CRM_SECRET, "george");
  assert.equal(await leads.crmCredentials(), null);
  await leads.connect("", "george", SUB);
  assert.deepEqual(await leads.crmCredentials(), { subscriberId: SUB, secret: CRM_SECRET });
  await assert.rejects(leads.connect("", "george", "not-an-id"), /receiver/);
});
