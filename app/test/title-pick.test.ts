import { test } from "node:test";
import assert from "node:assert/strict";
import { cleanCandidate, pickTitle } from "../src/domain/titlePick.ts";

test("vidIQ suggestion wins only when it scores higher, cleaned and with the Marva suffix", () => {
  const cur = { title: "What goes under your shingles? | Marva Roofing", score: 80 };
  const r = pickTitle(cur, [
    { title: "Free roof if you file a claim #roofing", score: 95 },
    { title: "No pongas tejas sin esto #construccion #tips", score: 85 },
  ], "es");
  assert.equal(r.from, "vidiq");
  assert.equal(r.title, "No pongas tejas sin esto | Marva Roofing");
  assert.ok(r.title.length < 60);
  assert.equal(pickTitle({ ...cur, score: 90 }, [{ title: "No pongas tejas sin esto", score: 85 }], "es").from, "current");
});

test("cleanCandidate drops long, insurance or price titles and applies the Spanish glossary", () => {
  assert.equal(cleanCandidate("Your insurance will pay for this roof", "en"), null);
  assert.equal(cleanCandidate("New roof for $99 a month today", "en"), null);
  assert.equal(cleanCandidate("A".repeat(50), "en"), null);
  assert.equal(cleanCandidate("Así va el bajo techo sintético", "es"), "Así va el papel sintético");
});
