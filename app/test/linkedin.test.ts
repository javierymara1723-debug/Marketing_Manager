import { test } from "node:test";
import assert from "node:assert/strict";
import { checkPost, composePost, isBlocking } from "../src/domain/rules.ts";
import { checkPlatformMedia, checkPlatformText } from "../src/domain/platformRules.ts";
import { buildPayload } from "../src/integrations/metricool.ts";
import { enabledPlatforms } from "../src/web/app.ts";
import { batchPrompt, kindOf } from "../src/ai/drafts.ts";
import type { Post } from "../src/domain/types.ts";

const body =
  "Water still sitting on a McAllen flat roof two days after a rain isn't normal.\n\nIt adds weight, wears the membrane faster and finds every weak seam. Check that drains and scuppers are clear before hurricane season.";
const rules = (v: { rule: string }[]) => v.map((x) => x.rule);

test("LinkedIn: no links, phone and commercial ask, exactly 3 hashtags", () => {
  for (const language of ["en", "es"] as const) {
    const input = { platform: "linkedin_post" as const, language, body, topicTag: "FlatRoof" };
    const text = composePost(input);
    assert.doesNotMatch(text, /https?:|www\.|marvaroofing\.com/i, "LinkedIn cuts reach for outside links");
    assert.match(text, /956-217-9989/);
    assert.match(text, language === "en" ? /free commercial roof assessment/ : /evaluación gratis/);
    assert.equal(text.match(/#[\p{L}\p{N}_]+/gu)!.length, 3);
    assert.match(text, language === "en" ? /#CommercialRoofing #FlatRoof #RGV$/ : /#TechosComerciales #FlatRoof #RGV$/);
    assert.equal(isBlocking(checkPost({ ...input, text })), false, JSON.stringify(checkPost({ ...input, text })));
  }
});

test("LinkedIn: a topic tag that repeats a fixed one is swapped so there are still 3", () => {
  const text = composePost({ platform: "linkedin_post", language: "en", body, topicTag: "CommercialRoofing" });
  assert.match(text, /#CommercialRoofing #Roofing #RGV$/);
});

test("LinkedIn: links and engagement bait are blocked; photos only", () => {
  const withLink = `${body} Read more at https://marvaroofing.com/commercial-roofing-mcallen/`;
  assert.ok(rules(checkPlatformText("linkedin_post", withLink, withLink)).includes("no-links"));
  const bait = "Like and share if you agree this helps a friend who manages buildings.";
  assert.ok(rules(checkPlatformText("linkedin_post", bait, bait)).includes("engagement-bait"));
  assert.ok(rules(checkPlatformMedia("linkedin_post", { kind: "video" })).includes("needs-photo"));
});

test("LinkedIn: Metricool payload goes to the company page as a post with no link preview", () => {
  const text = composePost({ platform: "linkedin_post", language: "en", body, topicTag: "FlatRoof" });
  const post: Post = {
    id: "p1", mediaIds: ["m1"], platform: "linkedin_post", language: "en", status: "approved", body, topicTag: "FlatRoof",
    sitePath: null, hook: "", title: "", text, violations: [], mediaRef: "source:abc", mediaUrl: "https://video.marvaroofing.com/out/a.jpg",
    scheduledFor: "2026-12-10T17:00:00Z", approvedBy: "george", approvedAt: null, metricoolPostId: null, error: null,
    createdAt: "", updatedAt: "",
  };
  const p = buildPayload(post, new Date("2026-12-09T00:00:00Z")) as any;
  assert.deepEqual(p.providers, [{ network: "linkedin" }]);
  assert.deepEqual(p.linkedinData, { type: "post", previewIncluded: false });
  assert.equal(p.publicationDate.dateTime, "2026-12-10T11:00:00");
});

test("LinkedIn is on (George approved Dec 9); ENABLED_PLATFORMS still overrides", () => {
  assert.ok(enabledPlatforms("").includes("linkedin_post"));
  assert.ok(!enabledPlatforms("facebook_post").includes("linkedin_post"));
  assert.ok(enabledPlatforms("facebook_post,linkedin_post").includes("linkedin_post"));
});

test("LinkedIn gets its own business-reader draft, never a homeowner caption", () => {
  assert.equal(kindOf("linkedin_post"), "linkedin");
  const prompt = batchPrompt({ kinds: ["linkedin"], languages: ["en"], mediaFacts: ["Flat roof with ponding water"], angle: null, guide: null, sitePages: ["/"] });
  assert.match(prompt, /- linkedin: LinkedIn post \(Marva's company page\)/);
  assert.match(prompt, /- facebook: leave both empty/);
});

// ---------------------------------------------------------------- LinkedIn autopilot (George chose automatic, Dec 9)
import { isoWeek, languageFor, pickMedia, pillarFor, readLinkedInSettings } from "../src/domain/linkedin.ts";
import { MemoryRepository } from "../src/db/repository.ts";
import { Studio } from "../src/domain/studio.ts";
import { Planner } from "../src/plan.ts";
import { LinkedInAutopilot } from "../src/linkedin.ts";
import type { Language, Platform } from "../src/domain/rules.ts";

test("LinkedIn week: Tue job, Wed tip, Thu hiring, Fri care; nothing Sat to Mon; hiring switches language weekly", () => {
  assert.deepEqual(["2026-12-07", "2026-12-08", "2026-12-09", "2026-12-10", "2026-12-11", "2026-12-12", "2026-12-13"].map(pillarFor), ["hiring", "proof", "tip", "hiring", "care", null, null]);
  assert.notEqual(languageFor("2026-12-10", "hiring"), languageFor("2026-12-17", "hiring"));
  assert.equal(languageFor("2026-12-08", "proof"), "en");
  assert.equal(isoWeek("2026-12-10"), 50);
  assert.equal(readLinkedInSettings(null).on, true, "George chose automatic");
});

test("LinkedIn photos: commercial roofs on Tue/Wed, people at work first for hiring, never the same photo twice", () => {
  const m = (id: string, roofSystem: string | null, description: string, score = 70) => ({ id, kind: "photo" as const, roofSystem, description, score });
  const all = [m("a", "shingles", "Asphalt shingles on a house", 95), m("b", "flat", "Flat roof with ponding water"), m("c", null, "Crew installing metal panels", 60), m("d", "metal", "Commercial warehouse metal roof")];
  assert.equal(pickMedia("proof", all, all, new Set())!.id, "b");
  assert.equal(pickMedia("proof", all, all, new Set(["b"]))!.id, "d");
  assert.equal(pickMedia("proof", [], [m("a", "shingles", "Asphalt shingles")], new Set()), null);
  assert.equal(pickMedia("hiring", all, all, new Set())!.id, "c");
  assert.equal(pickMedia("care", all, all, new Set())!.id, "a");
});

test("LinkedIn hiring and care posts get their own ask and hashtags, still no links", () => {
  const hire = composePost({ platform: "linkedin_post", language: "es", body, topicTag: "Empleo" });
  assert.match(hire, /Aplica en marvaroofing\.com\/unete-a-nuestro-equipo o llama al 956-217-9989 y pregunta por George Villegas\./);
  assert.match(hire, /#CarreraEnVentas #Ventas #RGV$/);
  assert.doesNotMatch(hire, /evaluación/);
  const care = composePost({ platform: "linkedin_post", language: "en", body, topicTag: "CustomerService" });
  assert.match(care, /We answer in English or Spanish\./);
  assert.match(care, /#CustomerService #Roofing #RGV$/);
  for (const [text, tag] of [[hire, "Empleo"], [care, "CustomerService"]] as const)
    assert.equal(isBlocking(checkPost({ platform: "linkedin_post", language: tag === "Empleo" ? "es" : "en", body, topicTag: tag, text })), false);
});

const MON_1PM = Date.parse("2026-12-07T19:00:00Z");
async function liSetup() {
  const repo = new MemoryRepository();
  let now = MON_1PM;
  const studio = new Studio(repo, () => new Date(now));
  const sent: string[] = [];
  const send = async (id: string) => { sent.push(id); await studio.markSending(id); return studio.markScheduled(id, "mc-" + id.slice(0, 6)); };
  const planner = new Planner({ repo, studio, pipeline: { approve: (id: string, a: string, at: string | null) => studio.approve(id, a, at), send }, now: () => now, metricool: { listScheduled: async () => [] } });
  let n = 0;
  for (const [sys, desc] of [["flat", "Flat roof with ponding water near a drain"], ["tpo", "New white TPO membrane on a warehouse"], [null, "Crew installing shingles"], ["shingles", "Clean finished shingle roof"]] as const) {
    const m = await studio.registerMedia({ driveFileId: `d${++n}`, name: `p${n}.jpg`, mimeType: "image/jpeg" });
    await studio.startAnalysis(m.id);
    await studio.setMediaSource(m.id, `photosource0000${n}`, 0);
    await studio.finishAnalysis(m.id, { keep: true, score: 80, description: desc, roofSystem: sys, reason: null });
  }
  const started: { mediaIds: string[]; platforms: Platform[]; languages: Language[]; angle: string | null }[] = [];
  const li = new LinkedInAutopilot({
    repo, studio, planner, now: () => now,
    pipeline: {
      pickable: () => repo.listMedia("selected"),
      startPosts: async (input) => {
        started.push(input);
        const out: Post[] = [];
        for (const language of input.languages) {
          const p = await studio.createPost({ mediaIds: input.mediaIds, platform: "linkedin_post", language });
          const b = `Water that sits on a flat roof for two days in the Valley is a warning sign number ${started.length}.\n\nCheck that drains and scuppers are clear before storm season.`;
          out.push(await studio.applyDraft(p.id, { body: b, topicTag: "FlatRoof" }));
          await studio.setMediaRef(p.id, `source:${(await repo.getMedia(input.mediaIds[0]))!.sourceId}`);
        }
        return out;
      },
      send,
    },
  });
  return { li, repo, sent, started, setNow: (t: number) => { now = t; } };
}

test("LinkedIn autopilot: Monday afternoon makes Tuesday's commercial post and sends it for 11 AM; Wednesday afternoon makes Thursday's hiring post", async () => {
  const { li, repo, sent, started, setNow } = await liSetup();
  const r = await li.run();
  assert.equal(r!.built, "2026-12-08");
  assert.equal(started.length, 1);
  assert.deepEqual(started[0].platforms, ["linkedin_post"]);
  assert.match(started[0].angle!, /commercial job proof/);
  const r2 = await li.run();
  assert.equal(r2!.sent, 1, JSON.stringify((await li.view()).days));
  const post = (await repo.getPost(sent[0]))!;
  assert.equal(post.status, "scheduled");
  assert.equal(post.scheduledFor, "2026-12-08T17:00:00.000Z"); // 11 AM Central
  // Wednesday afternoon: Thursday is hiring, tagged so it gets the hiring ask and hashtags.
  setNow(Date.parse("2026-12-09T19:00:00Z"));
  await li.run();
  await li.run();
  const hire = (await repo.listPosts()).find((p) => p.scheduledFor === "2026-12-10T17:00:00.000Z")!;
  assert.ok(hire, "Thursday's post was sent");
  assert.match(hire.text, /#SalesCareers #Sales #RGV$|#CarreraEnVentas #Ventas #RGV$/);
  assert.equal((await li.view()).days.length, 2);
});

test("LinkedIn autopilot: stopped means nothing new is made and unsent posts are held", async () => {
  const { li, started } = await liSetup();
  await li.set(false, "george");
  assert.deepEqual(await li.run(), { built: null, sent: 0, held: 0 });
  assert.equal(started.length, 0);
});

test("LinkedIn posts must tie to the Rio Grande Valley (George, Dec 9: the goal is more Valley work)", () => {
  const plain = "Ponding water wears a membrane out faster. Check your drains before storm season.";
  assert.ok(rules(checkPlatformText("linkedin_post", plain, plain)).includes("valley-place"));
  for (const ok of ["Facility managers in Pharr: check your drains.", "En el Valle, revisa tus drenajes.", "Across the RGV, flat roofs hold water."])
    assert.ok(!rules(checkPlatformText("linkedin_post", ok, ok)).includes("valley-place"), ok);
  // Other platforms don't need it.
  assert.ok(!rules(checkPlatformText("facebook_post", plain, plain)).includes("valley-place"));
});

import { isCommercial } from "../src/domain/linkedin.ts";
test("recruiting campaign: Monday hiring posts in the other language, until Jan 15 (George, Dec 16)", () => {
  assert.equal(pillarFor("2026-12-21"), "hiring");
  assert.equal(pillarFor("2027-01-18"), null);
  assert.notEqual(languageFor("2026-12-21", "hiring"), languageFor("2026-12-24", "hiring"));
});
test("a shingle house is never a commercial-day photo", () => {
  const m = (roofSystem: string | null, description: string) => ({ id: "x", kind: "photo" as const, roofSystem, description, score: 90 });
  assert.equal(isCommercial(m("shingles", "Shingle roof on a two-story building with drip edge")), false);
  assert.equal(isCommercial(m(null, "Architectural shingles on a house next to a commercial plaza")), false);
  assert.equal(isCommercial(m("flat", "White membrane with parapet")), true);
  assert.equal(isCommercial(m(null, "Warehouse roof with a scupper and ponding water")), true);
});

test("recruiting posts never say hire: reps are 1099 contractors (George, Dec 22)", () => {
  const check = (body: string, language: "en" | "es") => {
    const input = { platform: "linkedin_post" as const, language, body, topicTag: language === "es" ? "Empleo" : "Hiring" };
    return checkPost({ ...input, text: composePost(input) }).filter((v) => v.rule === "contractor-words");
  };
  assert.equal(check("We're hiring sales reps in McAllen.", "en").length, 1);
  assert.equal(check("Estamos contratando representantes en el Valle.", "es").length, 1);
  assert.equal(check("We bring you on, train and support you for a successful sales career in the Rio Grande Valley.", "en").length, 0);
});
