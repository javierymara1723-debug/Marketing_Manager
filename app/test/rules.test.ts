import { test } from "node:test";
import assert from "node:assert/strict";
import { checkBody, checkPost, composePost, isBlocking, roofClimbing } from "../src/domain/rules.ts";

const rules = (v: { rule: string }[]) => v.map((x) => x.rule);

test("blocks Texas claim-handling language in English and Spanish", () => {
  assert.ok(rules(checkBody("We handle your insurance claim from start to finish.", "en")).includes("texas-claims-law"));
  assert.ok(rules(checkBody("We can waive your deductible.", "en")).includes("texas-claims-law"));
  assert.ok(rules(checkBody("Tramitamos tu reclamo con el seguro.", "es")).includes("texas-claims-law"));
});

test("blocks insurer names and coverage promises", () => {
  assert.ok(rules(checkBody("State Farm customers, call us.", "en")).includes("no-insurer-names"));
  assert.ok(rules(checkBody("Your insurance will pay for a new roof.", "en")).includes("no-coverage-promise"));
  assert.ok(rules(checkBody("El seguro paga tu techo nuevo.", "es")).includes("no-coverage-promise"));
});

test("allows the TDI guidance the rules ask for", () => {
  const v = checkBody(
    "TDI says to photograph damage before repairs. Questions? Call the TDI Help Line at 800-252-3439. We document damage with photos you can share with your insurance company.",
    "en",
  );
  assert.equal(isBlocking(v), false, JSON.stringify(v));
});

test("blocks links and unknown phone numbers in the body", () => {
  assert.ok(rules(checkBody("Read more at www.example.com.", "en")).includes("no-links-in-body"));
  assert.ok(rules(checkBody("Call 956-555-1234 today.", "en")).includes("unknown-phone"));
});

test("warns on usted in Spanish and on prices", () => {
  const v = checkBody("Llame hoy. Le ahorramos 20% en su techo.", "es");
  assert.ok(rules(v).includes("spanish-tu"));
  assert.ok(rules(v).includes("verify-numbers"));
  assert.equal(isBlocking(v), false);
});

test("composes a Facebook Reel with CTA, sign-off and exactly 4 hashtags", () => {
  const input = {
    platform: "facebook_reel" as const,
    language: "es" as const,
    body: "Las ventilas de cumbrera dejan salir el aire caliente del ático.",
    topicTag: "#Ventilación del techo",
  };
  const text = composePost(input);
  // Facebook asks for a message, not a comment word (Meta demotes comment baiting).
  assert.match(text, /Mándanos un mensaje para una inspección gratis\./);
  assert.doesNotMatch(text, /Comenta TECHO/);
  // Facebook links are clickable, so they carry the platform and roof system for Marva CRM (George, Dec 9).
  assert.match(text, /Llama al 956-217-9989 \| https:\/\/marvaroofing\.com\/\?utm_source=facebook&utm_medium=social&utm_campaign=studio_\w+\n/);
  assert.match(text, /#MarvaRoofing #VentilaciónDelTecho #RGV #McAllen$/);
  assert.equal(isBlocking(checkPost({ ...input, text })), false);
});

test("Google Business posts end with the matching page and have no hashtags", () => {
  const input = { platform: "gbp_post" as const, language: "en" as const, body: "Hail can bruise shingles.", topicTag: "Hail", sitePath: "/hail-damage-repair-mcallen/" };
  const text = composePost(input);
  assert.match(text, /\nhttps:\/\/marvaroofing\.com\/hail-damage-repair-mcallen\/\?utm_source=google&utm_medium=organic&utm_campaign=gbp_post&utm_content=studio_en$/);
  assert.doesNotMatch(text, /#/);
  assert.equal(isBlocking(checkPost({ ...input, text })), false);
});

test("blocks text that is too long for the platform", () => {
  const input = { platform: "gbp_post" as const, language: "en" as const, body: "Roof tip. ".repeat(200), topicTag: "x" };
  const text = composePost(input);
  assert.ok(rules(checkPost({ ...input, text })).includes("length"));
});

test("tracked links: Facebook and YouTube credit the roof system; Instagram and TikTok keep the plain name", () => {
  const body = "A metal roof holds up to Valley hail and heat.";
  assert.match(composePost({ platform: "facebook_post", language: "en", body, topicTag: "#MetalRoof" }), /\| https:\/\/marvaroofing\.com\/\?utm_source=facebook&utm_medium=social&utm_campaign=studio_metal\n/);
  assert.match(composePost({ platform: "youtube_short", language: "en", body, topicTag: "#MetalRoof" }), /\nhttps:\/\/marvaroofing\.com\/\?utm_source=youtube&utm_medium=social&utm_campaign=studio_metal\n/);
  for (const platform of ["tiktok_video", "instagram_reel"] as const) {
    const t = composePost({ platform, language: "en", body, topicTag: "#MetalRoof" });
    assert.match(t, /\| marvaroofing\.com\s/);
    assert.doesNotMatch(t, /utm_/);
  }
});

test("no post tells people to go up on a roof (George, Dec 9)", () => {
  for (const bad of [
    "Walk the roof on a dry day and look at each drain.",
    "Climb onto your roof after a storm and check the shingles.",
    "Grab a ladder and look at your gutters.",
    "Get up on the roof and clear the scuppers.",
    "Súbete al techo y revisa las tejas.",
    "Camina sobre el techo para ver las uniones.",
  ]) {
    assert.ok(roofClimbing(bad).length > 0, bad);
    assert.ok(checkBody(bad, /[áéíóúñ]|techo/.test(bad) ? "es" : "en").some((v) => v.rule === "no-roof-climbing" && v.severity === "block"), bad);
  }
  for (const ok of [
    "No need to climb up or recreate the leak.",
    "Never climb on your roof; call a roofer instead.",
    "Our crew walking on the roof checks every seam.",
    "Nuestro equipo camina sobre el techo con línea de seguridad.",
    "Look for stains on the ceiling and missing shingles you can see from the street.",
    "Water runs off from the roof into the gutters.",
  ])
    assert.deepEqual(roofClimbing(ok), [], ok);
});

import { withoutRoofClimbing } from "../src/domain/rules.ts";
test("withoutRoofClimbing cuts only the climbing sentences", () => {
  assert.equal(withoutRoofClimbing("Look for stains.\nGrab a ladder and check the gutters. Then call us."), "Look for stains.\nThen call us.");
  assert.equal(withoutRoofClimbing("Súbete al techo y revisa. Llámanos."), "Llámanos.");
  const safe = "No need to climb up. Call us.";
  assert.equal(withoutRoofClimbing(safe), safe);
});
