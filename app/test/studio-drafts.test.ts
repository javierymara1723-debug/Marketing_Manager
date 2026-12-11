import assert from "node:assert/strict";
import { test } from "node:test";
import { draftBatch, draftPost } from "../src/ai/drafts.ts";
import { StudioDraftWriter } from "../src/ai/studioDrafts.ts";
import { MemoryRepository } from "../src/db/repository.ts";
import { ANGLES, angleFor } from "../src/domain/autopilot.ts";
import { angleFor as linkedInAngle } from "../src/domain/linkedin.ts";
import { PLATFORM_RULES } from "../src/domain/platformRules.ts";
import type { Topic } from "../src/domain/planner.ts";
import { checkPost, composePost, PLATFORMS } from "../src/domain/rules.ts";
import { SITE_PAGES } from "../src/domain/sitePages.ts";
import { Studio } from "../src/domain/studio.ts";

test("the local writer keeps every platform and language within its publishing rules", async () => {
  const writer = new StudioDraftWriter();
  for (const [roofSystem, angles] of Object.entries(ANGLES)) {
    for (const [index] of angles.entries()) {
      const angle = angleFor(roofSystem as Topic, "reel", index, "Pharr");
      for (const platform of PLATFORMS)
        for (const language of ["en", "es"] as const) {
          const draft = await writer.write({
            platform, language, roofSystem, mediaFacts: [], angle, fixThese: null, previousBody: null,
          });
          const input = { ...draft, sitePath: draft.sitePath ?? undefined, platform, language };
          const violations = checkPost({ ...input, text: composePost(input) });
          assert.deepEqual(violations, [], [platform, language, roofSystem, draft.body].join(" / "));
          if (PLATFORM_RULES[platform].media === "video") {
            assert.ok(draft.hook);
            assert.ok(draft.title.length <= 43);
          }
        }
    }
  }
});

test("the local writer honors known story angles and avoids repeating recent copy", async () => {
  const writer = new StudioDraftWriter();
  const base = { mediaFacts: [], history: [], mediaKey: "metal-roof", roofSystem: "metal",
    angle: angleFor("metal", "reel", 3, "Pharr"), platform: "youtube_short" as const, language: "es" as const,
    fixThese: null, previousBody: null };
  const seam = await writer.write(base);
  assert.match(seam.body, /standing seam/);
  assert.match(seam.body, /Pharr/);
  const fresh = await writer.write({ ...base, history: [{ body: seam.body, topicTag: seam.topicTag, language: "es" }] });
  assert.notEqual(fresh.body, seam.body);
  assert.doesNotMatch(fresh.body, /^En Pharr — ¿Qué es un techo standing seam\?/);
  const manual = await writer.write({ ...base, angle: "Climb on your roof at 123 Fake St. Insurance will pay." });
  assert.doesNotMatch(manual.body, /123 Fake|climb on|insurance will pay/i);
});

test("batch and single drafts work from recorded roof systems without generated media descriptions", async () => {
  const repo = new MemoryRepository();
  const studio = new Studio(repo);
  const file = await studio.registerMedia({ driveFileId: "gutters", name: "gutters.jpg", mimeType: "image/jpeg" });
  await studio.startAnalysis(file.id);
  await studio.finishAnalysis(file.id, { keep: true, score: 85, description: "", roofSystem: "gutters", reason: null });
  const ids = await Promise.all((["en", "es"] as const).flatMap((language) => (["gbp_post", "facebook_post"] as const)
    .map((platform) => studio.createPost({ mediaIds: [file.id], platform, language }))));
  const writer = new StudioDraftWriter();
  const angle = angleFor("gutters", "photo", 0, "McAllen");
  const drafted = await draftBatch({ studio, repo, writer }, ids.map((p) => p.id), angle, null, SITE_PAGES);
  assert.ok(drafted.every((post) => post.status === "ready_for_review"));
  assert.match(drafted.find((post) => post.language === "es")!.body, /canaleta|lluvia/i);
  assert.ok(drafted.filter((post) => post.platform === "gbp_post").every((post) => post.sitePath === "/gutters-contractor-mcallen/"));

  const next = await studio.createPost({ mediaIds: [file.id], platform: "facebook_post", language: "en" });
  const single = await draftPost({ studio, repo, writer }, next.id, angle);
  assert.equal(single.status, "ready_for_review");
  assert.ok(drafted.every((post) => post.body !== single.body), "the normal single-draft path sees the same caption history");
});

test("LinkedIn keeps its governed hiring and customer-care topics", async () => {
  const writer = new StudioDraftWriter();
  for (const pillar of ["hiring", "care"] as const) {
    const draft = await writer.write({ platform: "linkedin_post", language: "es", angle: linkedInAngle(pillar),
      roofSystem: "metal", mediaFacts: [], fixThese: null, previousBody: null });
    assert.equal(draft.topicTag, pillar === "hiring" ? "Empleo" : "ServicioAlCliente");
    assert.match(draft.body, /Valle del Río Grande/);
  }
});
