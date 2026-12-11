import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryRepository } from "../src/db/repository.ts";
import { detectLanguage, finishProblems, finishShort, skipReason, type YoutubeVideo , needsSettingsUpdate } from "../src/domain/shortsFinish.ts";
import { isoSeconds, openToken, sealToken } from "../src/integrations/youtube.ts";
import { ShortsFinisher, YT_LAST_RUN_KEY } from "../src/shortsFinisher.ts";
import { YOUTUBE_TAGS } from "../src/integrations/metricool.ts";
import { studioLink } from "../src/domain/leads.ts";

const NOW = Date.parse("2026-12-06T12:00:00Z");
const short = (o: Partial<YoutubeVideo> = {}): YoutubeVideo => ({
  id: "t9l4syDaIzs", title: "WHAT GOES UNDER YOUR SHINGLES? | Marva Roofing",
  description: "Here is what sits under the shingles on this job.\n\nMarva Roofing — The Valley's Trusted Roofer\nCall 956-217-9989 | marvaroofing.com\n\n#MarvaRoofing #Underlayment",
  tags: [...YOUTUBE_TAGS], categoryId: "26", privacyStatus: "private", uploadStatus: "processed",
  publishedAt: "2026-12-05T16:04:18Z", durationSeconds: 22, madeForKids: false, ...o,
});

test("only new, processed, private Marva Shorts are handled", () => {
  assert.equal(skipReason(short(), NOW), null);
  assert.equal(skipReason(short({ privacyStatus: "public" }), NOW), "not private");
  assert.equal(skipReason(short({ uploadStatus: "uploaded" }), NOW), "still processing");
  assert.equal(skipReason(short({ durationSeconds: 600 }), NOW), "not a Short");
  assert.equal(skipReason(short({ publishedAt: "2023-08-31T20:33:37Z" }), NOW), "older than 7 days");
  assert.equal(skipReason(short({ title: "Shingles Roof Replacement", description: "", tags: [] }), NOW), "not a Marva Roofing reel");
});

test("keeps Metricool's title and approved tags, rebuilds the sign-off once", () => {
  const f = finishShort(short());
  assert.equal(f.title, "WHAT GOES UNDER YOUR SHINGLES? | Marva Roofing");
  assert.deepEqual(f.tags, [...YOUTUBE_TAGS]);
  assert.equal(f.categoryId, "24");
  assert.equal(f.language, "en");
  assert.equal(f.description.match(/956-217-9989/g)?.length, 1);
  assert.match(f.description, /^Here is what sits under the shingles on this job\.\nRoofing contractor in McAllen and the Rio Grande Valley: roof repair, roof replacement and roof inspection\.\n\n📞 Call Marva Roofing: 956-217-9989/);
  assert.match(f.description, /\nhttps:\/\/marvaroofing\.com\/\?utm_source=youtube&utm_medium=social&utm_campaign=studio_shingles\n/, "tracked link credits YouTube and the roof system");
  // Running it again changes nothing (no second keyword line).
  assert.equal(finishShort(short({ description: f.description })).description, f.description);
  assert.match(f.description, /#Shorts #MarvaRoofing #RGV #956 #McAllen #Underlayment$/);
});

test("Shorts finishing preserves the exact Studio reel link when rebuilding the contact lines", () => {
  const link = studioLink("youtube", "metal", "7b3d7fe0-acde-4f69-ae7c-18a46090a874");
  const f = finishShort(short({ description: `How a standing seam metal roof hides its fasteners.\n\n${link}\n\n#MarvaRoofing` }));
  assert.ok(f.description.split("\n").includes(link));
  assert.equal(f.description.split(link).length, 2);
  assert.match(f.description, /#Shorts #MarvaRoofing #RGV #956 #McAllen$/);
});

test("Spanish Short gets the Spanish sign-off; missing suffix and tags are filled", () => {
  const f = finishShort(short({ title: "¿QUÉ VA DEBAJO DE TUS TEJAS?", description: "Así se ve el techo por dentro. #MarvaRoofing", tags: [] }));
  assert.equal(f.language, "es");
  assert.equal(f.title, "¿Qué va debajo de tus tejas? | Marva Roofing");
  assert.match(f.description, /Llama a Marva Roofing: 956-217-9989/);
  // The title's words lead the description (vidIQ's first-lines check).
  assert.match(f.description, /^¿Qué va debajo de tus tejas\?\nAsí se ve el techo por dentro\.\nTechos en McAllen/);
  assert.ok(f.tags.includes("techos McAllen"));
  assert.equal(detectLanguage({ title: "Is your roof leaking?", description: "" }), "en");
});

test("Texas insurance-law problems keep the Short Private", () => {
  assert.deepEqual(finishProblems(finishShort(short())), []);
  const bad = finishShort(short({ description: "We waive your deductible! #MarvaRoofing" }));
  assert.ok(finishProblems(bad).length > 0);
});

test("token sealing and durations", () => {
  assert.equal(openToken(sealToken("1//refresh", "secret"), "secret"), "1//refresh");
  assert.throws(() => openToken(sealToken("1//refresh", "secret"), "other"));
  assert.equal(isoSeconds("PT1M1S"), 61);
  assert.equal(isoSeconds("P0D"), 0);
});

test("finisher fixes settings then makes the Short Public", async () => {
  const repo = new MemoryRepository();
  const puts: any[] = [];
  const api = async (url: string | URL, init?: RequestInit) => {
    const u = String(url);
    const json = (b: unknown) => new Response(JSON.stringify(b), { headers: { "content-type": "application/json" } });
    if (u.includes("oauth2.googleapis.com/token")) return json({ access_token: "at", expires_in: 3600 });
    if (u.includes("/channels")) return json({ items: [{ id: "UC1", snippet: { title: "Marva Roofing" }, contentDetails: { relatedPlaylists: { uploads: "UU1" } } }] });
    if (u.includes("/playlistItems")) return json({ items: [{ contentDetails: { videoId: "a" } }, { contentDetails: { videoId: "b" } }] });
    if (u.includes("/videos?part=snippet,status,contentDetails"))
      return json({ items: [
        { id: "a", snippet: { title: "Roof check | Marva Roofing", description: "Check your vents.", tags: ["Marva Roofing"], categoryId: "22", publishedAt: "2026-12-05T16:00:00Z" }, status: { privacyStatus: "private", uploadStatus: "processed" }, contentDetails: { duration: "PT20S" } },
        { id: "b", snippet: { title: "Old public", description: "Marva Roofing", categoryId: "24", publishedAt: "2026-12-05T16:00:00Z" }, status: { privacyStatus: "public", uploadStatus: "processed" }, contentDetails: { duration: "PT20S" } },
      ] });
    if (init?.method === "PUT") { puts.push(JSON.parse(String(init.body))); return json({}); }
    return new Response("{}", { status: 404 });
  };
  const f = new ShortsFinisher({ repo, oauth: { clientId: "c", clientSecret: "s", redirectUri: "r" }, secret: "x", fetch: api as any, now: () => NOW });
  assert.equal(await f.run(), null, "not connected yet");
  await f.saveToken("1//refresh", "george");
  const run = await f.run();
  assert.equal(run?.results.length, 1);
  assert.equal(run?.results[0]!.outcome, "published");
  assert.equal(puts.length, 2, "settings, then paid promotion = No");
  assert.deepEqual(puts[1], { id: "a", paidProductPlacementDetails: { hasPaidProductPlacement: false } });
  assert.equal(puts[0].id, "a");
  assert.equal(puts[0].status.containsSyntheticMedia, false);
  assert.equal(puts[0].snippet.defaultAudioLanguage, "en");
  assert.equal(puts[0].status.privacyStatus, "public");
  assert.equal(puts[0].status.selfDeclaredMadeForKids, false);
  assert.equal(puts[0].snippet.categoryId, "24");
  assert.match(puts[0].snippet.description, /956-217-9989/);
  assert.ok(await repo.getSetting(YT_LAST_RUN_KEY));
});

test("Spanish Short descriptions say papel sintético", () => {
  const f = finishShort(short({ title: "¿QUÉ VA DEBAJO DE TUS TEJAS? | Marva Roofing", description: "Así se instala el bajo techo sintético en McAllen. #Techos", tags: [] }));
  assert.equal(f.language, "es");
  assert.match(f.description, /papel sintético/);
  assert.doesNotMatch(f.description, /bajo techo/i);
});

test("recent Public Marva Shorts on the old category get today's settings once", () => {
  assert.equal(needsSettingsUpdate(short({ privacyStatus: "public", categoryId: "26" }), NOW), true);
  assert.equal(needsSettingsUpdate(short({ privacyStatus: "public", categoryId: "24" }), NOW), false);
  assert.equal(needsSettingsUpdate(short({ privacyStatus: "public", categoryId: "26", title: "Client video", description: "", tags: [] }), NOW), false);
  assert.equal(needsSettingsUpdate(short({ privacyStatus: "public", categoryId: "26", publishedAt: "2026-10-01T00:00:00Z" }), NOW), false);
});
