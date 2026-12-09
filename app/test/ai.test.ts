import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryRepository } from "../src/db/repository.ts";
import { Studio } from "../src/domain/studio.ts";
import { ClaudeDraftWriter, draftPost, draftPrompt, type Draft, type DraftRequest } from "../src/ai/drafts.ts";
import { analyzeMedia, type Verdict } from "../src/ai/selection.ts";
import { ClaudeClient } from "../src/ai/claude.ts";

async function setup() {
  const repo = new MemoryRepository();
  const studio = new Studio(repo, () => new Date("2026-12-04T12:00:00Z"));
  const m = await studio.registerMedia({ driveFileId: "d", name: "hail.jpg", mimeType: "image/jpeg" });
  await studio.startAnalysis(m.id);
  await studio.finishAnalysis(m.id, { keep: true, score: 80, description: "Close-up of shingles with round hail bruises", roofSystem: "shingles", reason: null });
  const post = await studio.createPost({ mediaIds: [m.id], platform: "facebook_post", language: "en" });
  return { repo, studio, post };
}

const writerFrom = (drafts: Draft[], seen: DraftRequest[] = []) => ({
  async write(req: DraftRequest) {
    seen.push(req);
    const d = drafts.shift();
    if (!d) throw new Error("no more drafts");
    return d;
  },
});

test("a clean first draft goes straight to review", async () => {
  const { repo, studio, post } = await setup();
  const seen: DraftRequest[] = [];
  const out = await draftPost({ repo, studio, writer: writerFrom([{ body: "Hail can bruise shingles without breaking them. Ask for photos of every slope.", topicTag: "HailDamage", sitePath: null, title: "" }], seen) }, post.id);
  assert.equal(out.status, "ready_for_review");
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0]!.mediaFacts, ["Close-up of shingles with round hail bruises"]);
});

test("a rule-breaking draft gets one retry with the problems listed", async () => {
  const { repo, studio, post } = await setup();
  const seen: DraftRequest[] = [];
  const out = await draftPost({ repo, studio, writer: writerFrom([
    { body: "We handle your insurance claim for you.", topicTag: "Hail", sitePath: null, title: "" },
    { body: "Hail can bruise shingles. We document damage with photos you can share with your insurance company.", topicTag: "Hail", sitePath: null, title: "" },
  ], seen) }, post.id);
  assert.equal(seen.length, 2);
  assert.ok(seen[1]!.fixThese!.some((v) => v.rule === "texas-claims-law"));
  assert.match(draftPrompt(seen[1]!), /Rewrite so none of them remain/);
  assert.equal(out.status, "ready_for_review");
});

test("two bad drafts land in needs_fix, and an API error marks the post failed", async () => {
  const a = await setup();
  const bad = { body: "Your insurance will pay for a new roof.", topicTag: "Hail", sitePath: null, title: "" };
  assert.equal((await draftPost({ ...a, writer: writerFrom([bad, bad]) }, a.post.id)).status, "needs_fix");
  const b = await setup();
  const failed = await draftPost({ ...b, writer: writerFrom([]) }, b.post.id);
  assert.equal(failed.status, "failed");
  assert.equal(failed.error, "no more drafts");
});

test("selection rejects privacy problems and records failures", async () => {
  const repo = new MemoryRepository();
  const studio = new Studio(repo);
  const verdict: Verdict = { keep: true, score: 90, description: "Front of house with metal roof", roofSystem: "metal", reason: null, privacyConcern: true, bakedInEdits: false };
  const m = await studio.registerMedia({ driveFileId: "a", name: "a.jpg", mimeType: "image/jpeg" });
  const judged = await analyzeMedia({ studio, judge: { judge: async () => verdict }, loadImages: async () => [{ mediaType: "image/jpeg", base64: "x" }] }, m);
  assert.equal(judged.status, "rejected");
  assert.match(judged.rejectReason!, /address/);
  const n = await studio.registerMedia({ driveFileId: "b", name: "b.mp4", mimeType: "video/mp4" });
  const failed = await analyzeMedia({ studio, judge: { judge: async () => verdict }, loadImages: async () => [] }, n);
  assert.equal(failed.status, "failed");
});

test("the Claude adapter sends the right request and handles refusals", async () => {
  const calls: any[] = [];
  let reply: any = { stop_reason: "end_turn", parsed_output: { body: "b", topicTag: "t", sitePath: null, title: "" } };
  const fake = { beta: { messages: { parse: async (p: any) => (calls.push(p), reply) } } };
  const writer = new ClaudeDraftWriter(new ClaudeClient(fake as any));
  const req: DraftRequest = { platform: "tiktok_video", language: "es", mediaFacts: ["x"], angle: null, fixThese: null, previousBody: null };
  assert.deepEqual(await writer.write(req), { body: "b", topicTag: "t", sitePath: null, title: "" });
  const p = calls[0];
  assert.equal(p.model, "claude-opus-5-5");
  assert.equal(p.fallbacks, "default");
  assert.deepEqual(p.betas, ["server-side-fallback-2026-07-01"]);
  assert.deepEqual(p.thinking, { type: "adaptive" });
  assert.match(p.system[0].text, /Texas law/);
  assert.ok(p.output_config.format);
  reply = { stop_reason: "refusal", parsed_output: null };
  await assert.rejects(writer.write(req), /declined/);
});

test("the writer is shown recent posts on the same roof system and told to say something different", async () => {
  const { batchPrompt, recentOnSameSystem } = await import("../src/ai/drafts.ts");
  const { MemoryRepository } = await import("../src/db/repository.ts");
  const { Studio } = await import("../src/domain/studio.ts");
  const p = batchPrompt({ kinds: ["reel"], languages: ["en"], mediaFacts: ["Metal panels"], angle: null, guide: null, sitePages: ["/"], recent: ["Underlayment goes on first, then the metal."] });
  assert.match(p, /DIFFERENT main point/);
  assert.match(p, /Underlayment goes on first/);
  assert.doesNotMatch(batchPrompt({ kinds: ["reel"], languages: ["en"], mediaFacts: ["x"], angle: null, guide: null, sitePages: ["/"] }), /DIFFERENT/);
  const repo = new MemoryRepository();
  const studio = new Studio(repo);
  const media = async (sys: string, i: number) => {
    const m = await studio.registerMedia({ driveFileId: `d${i}`, name: `${i}.mp4`, mimeType: "video/mp4" });
    await studio.startAnalysis(m.id);
    await studio.finishAnalysis(m.id, { keep: true, score: 80, description: sys, roofSystem: sys, reason: null });
    return m.id;
  };
  const metal = await media("metal", 1), shingles = await media("shingles", 2);
  for (const [id, lang, body] of [[metal, "en", "Underlayment goes on first, then the metal panels. Ask your roofer."], [metal, "es", "Primero el papel sintético."], [shingles, "en", "Shingles fade in the sun."]] as const) {
    const post = await studio.createPost({ mediaIds: [id], platform: "tiktok_video", language: lang });
    await studio.applyDraft(post.id, { body, topicTag: "Roof" });
  }
  assert.deepEqual(await recentOnSameSystem(repo, "metal", new Set()), ["Underlayment goes on first, then the metal panels. Ask your roofer."]);
  assert.deepEqual(await recentOnSameSystem(repo, null, new Set()), []);
});

test("roof-climbing advice is never saved: two retries, then the sentence is cut (George, Dec 9)", async () => {
  const a = await setup();
  const climb = { body: "Hail bruises shingles. Climb onto your roof after a storm and look. Ask us for a free inspection.", topicTag: "Hail", sitePath: null, title: "" };
  const seen: DraftRequest[] = [];
  const out = await draftPost({ ...a, writer: writerFrom([climb, climb, climb], seen) }, a.post.id);
  assert.equal(seen.length, 3);
  assert.ok(seen[2]!.fixThese!.some((v) => v.rule === "no-roof-climbing"));
  assert.doesNotMatch(out.body, /climb/i);
  assert.match(out.body, /Hail bruises shingles\. Ask us for a free inspection\./);
  const b = await setup();
  const only = { body: "Walk the roof on a dry day.", topicTag: "Hail", sitePath: null, title: "" };
  const failed = await draftPost({ ...b, writer: writerFrom([only, only, only]) }, b.post.id);
  assert.equal(failed.status, "failed");
  assert.equal(failed.body, "");
});
