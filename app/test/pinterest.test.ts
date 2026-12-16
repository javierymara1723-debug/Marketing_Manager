import { test } from "node:test";
import assert from "node:assert/strict";
import { boardFor, pinLink, pinnableTopics, pinTitle } from "../src/domain/pinterest.ts";
import { pickPin, pinLanguage, showcaseLanguage } from "../src/domain/autopilot.ts";
import { buildPayload, parseBoards, pinFields } from "../src/integrations/metricool.ts";
import { checkPost, composePost } from "../src/domain/rules.ts";
import { enabledPlatforms } from "../src/domain/enabled.ts";
import { PLATFORM_RULES } from "../src/domain/platformRules.ts";
import { MemoryRepository } from "../src/db/repository.ts";
import { Studio } from "../src/domain/studio.ts";

// Marva's boards on Dec 16 2026, plus the one George was asked to make.
const BOARDS = [
  { id: "10", name: "Standing Seam Metal Roof System" },
  { id: "20", name: "Shingles Roof System" },
  { id: "30", name: "Ideas for the House" },
];

test("boards: each roof system goes on its own board; none for a system without one", () => {
  assert.equal(boardFor("metal", BOARDS)?.id, "10");
  assert.equal(boardFor("shingles", BOARDS)?.id, "20");
  assert.equal(boardFor("tpo", BOARDS), null);
  assert.equal(boardFor("stone_coated", [...BOARDS, { id: "40", name: "Stone Coated Metal Roofs" }])?.id, "40");
  assert.equal(boardFor("tpo", [...BOARDS, { id: "50", name: "Flat & TPO Roof System" }])?.id, "50");
  assert.deepEqual(pinnableTopics(BOARDS).sort(), ["metal", "shingles"]);
});

test("Metricool board list is read in any of its shapes", () => {
  assert.deepEqual(parseBoards({ data: [{ id: 123, name: "A" }] }), [{ id: "123", name: "A" }]);
  assert.deepEqual(parseBoards([{ boardId: "9", boardName: "B" }]), [{ id: "9", name: "B" }]);
  assert.deepEqual(parseBoards({ boards: [{ id: "1", name: "" }] }), []);
  assert.deepEqual(parseBoards(null), []);
});

test("pin link: the roof's page with Pinterest tracking; title: search words, city, brand, 100 characters max", () => {
  assert.equal(pinLink("metal", "en"), "https://marvaroofing.com/metal-roofing-systems-mcallen/?utm_source=pinterest&utm_medium=social&utm_campaign=studio_metal&utm_content=pin_en");
  assert.match(pinLink(null, "es"), /^https:\/\/marvaroofing\.com\/free-roof-inspection-mcallen\/\?utm_source=pinterest/);
  assert.equal(pinTitle("metal", "en", "Edinburg homeowners — what makes a finished roof stand out?"), "New Metal Roof in Edinburg, TX | Marva Roofing");
  assert.equal(pinTitle("shingles", "es", "Un techo terminado."), "Techo de tejas nuevo en el Valle, TX | Marva Roofing");
  assert.ok(pinTitle("stone_coated", "en", "San Benito").length <= 100);
});

test("pin text: no hashtags, no links in the text, phone and site name, passes Marva's and Pinterest's rules", () => {
  const body = "McAllen homeowners — what makes a finished roof stand out? Notice where the roof lines meet at the edges.";
  for (const language of ["en", "es"] as const) {
    const text = composePost({ platform: "pinterest_pin", language, body, topicTag: "MetalRoofing" });
    assert.ok(!/#/.test(text), text);
    assert.ok(!/https?:/.test(text), text);
    assert.match(text, /956-217-9989/);
    assert.ok(text.length <= PLATFORM_RULES.pinterest_pin.maxChars);
    assert.deepEqual(checkPost({ platform: "pinterest_pin", language, body, topicTag: "MetalRoofing", text }).filter((v) => v.severity === "block"), []);
  }
  // The safety rule holds on Pinterest too.
  const climb = "Climb on your roof and check the seams.";
  const text = composePost({ platform: "pinterest_pin", language: "en", body: climb, topicTag: "Roof" });
  assert.ok(checkPost({ platform: "pinterest_pin", language: "en", body: climb, topicTag: "Roof", text }).some((v) => v.rule === "no-roof-climbing"));
});

test("Pinterest is offered only while Metricool shows it connected", () => {
  assert.ok(!enabledPlatforms("", new Set(["facebook"])).includes("pinterest_pin"));
  assert.ok(enabledPlatforms("", new Set(["facebook", "pinterest"])).includes("pinterest_pin"));
});

test("payload: a pin carries its board, title and tracked link; without a board it isn't sent", async () => {
  const repo = new MemoryRepository();
  const studio = new Studio(repo, () => new Date("2026-12-16T12:00:00Z"));
  const m = await studio.registerMedia({ driveFileId: "d1", name: "metal.jpg", mimeType: "image/jpeg" });
  await studio.startAnalysis(m.id);
  await studio.setMediaSource(m.id, "src1", 0);
  await studio.finishAnalysis(m.id, { keep: true, score: 90, description: "Finished standing seam metal roof", roofSystem: "metal", reason: null });
  const p0 = await studio.createPost({ mediaIds: [m.id], platform: "pinterest_pin", language: "en" });
  let post = await studio.applyDraft(p0.id, { body: "Pharr homeowners — a finished metal roof with clean lines.", topicTag: "MetalRoofing" });
  post = { ...post, mediaRef: "source:photosrc1", mediaUrl: "https://example.test/p.jpg", scheduledFor: "2026-12-17T02:05:00Z" };
  const pin = await pinFields(repo, async () => BOARDS, post);
  assert.deepEqual(pin, { boardId: "10", pinTitle: "New Metal Roof in Pharr, TX | Marva Roofing", pinLink: pinLink("metal", "en") });
  const payload = buildPayload(post, new Date("2026-12-16T12:00:00Z"), { pin });
  assert.deepEqual(payload.providers, [{ network: "pinterest" }]);
  assert.deepEqual(payload.pinterestData, { ...pin, pinNewFormat: true, isAiGenerated: false });
  assert.throws(() => buildPayload(post, new Date("2026-12-16T12:00:00Z")), /board/);
  const flat = { ...post, body: "A finished commercial TPO roof." };
  await assert.rejects(pinFields(repo, async () => BOARDS.slice(2), flat), /No Pinterest board for metal roofs/);
});

test("pick: finished photos of a system with a board, never repeated, a different system than last time", () => {
  const photo = (id: string, roofSystem: string, description = "Finished new roof, clean lines", score = 85) => ({ id, kind: "photo" as const, roofSystem, score, description, sourceId: "s" + id });
  const photos = [photo("a", "metal", undefined, 95), photo("b", "shingles"), photo("c", "tpo", undefined, 99), photo("d", "metal", "Roof with hail damage"), photo("e", "metal", undefined, 60)];
  assert.deepEqual(pickPin({ photos, topics: ["metal", "shingles"], pinned: new Set(), lastTopic: null }), { topic: "metal", mediaId: "a" });
  assert.deepEqual(pickPin({ photos, topics: ["metal", "shingles"], pinned: new Set(), lastTopic: "metal" }), { topic: "shingles", mediaId: "b" });
  assert.deepEqual(pickPin({ photos, topics: ["metal", "shingles"], pinned: new Set(["a", "b"]), lastTopic: null }), null);
  for (const d of ["2026-12-16", "2026-12-17"]) assert.notEqual(pinLanguage(d), showcaseLanguage(d));
});
