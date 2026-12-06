// vidIQ title pick for YouTube Shorts (George, Dec 6 2026): before a Short is sent to Metricool,
// vidIQ suggests scored titles and the best one that still follows Marva's rules is used.
import { applySpanishGlossary } from "./glossary.ts";
import { checkBody, isBlocking, youtubeTitle, type Language } from "./rules.ts";

export interface ScoredTitle { title: string; score: number }

/** Room left for the title itself once " | Marva Roofing" is added (whole title under 60). */
const ROOM = 59 - " | Marva Roofing".length;

/** A vidIQ suggestion cleaned up for Marva: no hashtags, emoji or brackets, glossary words, rules checked. */
export function cleanCandidate(raw: string, language: Language): string | null {
  let t = raw.replace(/#[\p{L}\p{N}_]+/gu, "").replace(/[\p{Extended_Pictographic}<>|]/gu, "").replace(/\s+/g, " ").trim();
  t = t.replace(/[\s,;:–-]+$/, "").trim();
  if (language === "es") t = applySpanishGlossary(t);
  if (t.length < 12 || t.length > ROOM) return null;
  if (isBlocking(checkBody(t, language))) return null;
  // No prices, free roofs or insurance promises in a title.
  if (/\$\s?\d|\bfree roof|\btecho gratis|\binsurance (?:will )?pay|\bseguro (?:lo )?paga|\bdeductible|\bdeducible/i.test(t)) return null;
  return t;
}

/**
 * Picks the final YouTube title. `current` is the title Marva would use today with its vidIQ score;
 * a suggestion replaces it only when vidIQ scores it higher. Returns the full title with the suffix.
 */
export function pickTitle(current: ScoredTitle, suggestions: ScoredTitle[], language: Language): { title: string; score: number; from: "vidiq" | "current" } {
  const best = suggestions
    .map((s) => ({ title: cleanCandidate(s.title, language), score: Number(s.score) || 0 }))
    .filter((s): s is ScoredTitle => s.title !== null)
    .sort((a, b) => b.score - a.score)[0];
  if (best && best.score > current.score) return { title: youtubeTitle("", "", best.title), score: best.score, from: "vidiq" };
  return { ...current, from: "current" };
}
