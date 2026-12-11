// Finishing step for YouTube Shorts. Shorts upload Private on purpose (George, Dec 4 2026);
// this decides the final title, description, tags and settings, and whether it is safe to make
// the Short Public. Pure: no network, so it is easy to test.
import { applySpanishGlossary } from "./glossary.ts";
import { reelPostOfCampaign, studioLink } from "./leads.ts";
import { topicFromText } from "./planner.ts";
import { checkBody, isBlocking, PHONE, youtubeTitle, type Language } from "./rules.ts";

export interface YoutubeVideo {
  id: string;
  title: string;
  description: string;
  tags: string[];
  categoryId: string;
  privacyStatus: "private" | "unlisted" | "public";
  uploadStatus: string;
  publishedAt: string;
  durationSeconds: number;
  madeForKids: boolean | null;
  defaultLanguage?: string;
}

export interface FinishedShort {
  title: string;
  description: string;
  tags: string[];
  categoryId: string;
  language: Language;
}

/** YouTube's "Howto & Style" category. */
/** YouTube category for Marva Shorts: Entertainment (George, Dec 6 2026; was Howto & Style "26"). */
export const SHORTS_CATEGORY = "24";
const MAX_AGE_DAYS = 7;
const MAX_SHORT_SECONDS = 180;
const REQUIRED_HASHTAGS = ["#Shorts", "#MarvaRoofing", "#RGV", "#956", "#McAllen"];
const TAGS = {
  en: ["Marva Roofing", "roofing McAllen", "roofer Rio Grande Valley", "RGV roofing", "roof repair", "roof inspection", "roof replacement", "McAllen roofer"],
  es: ["Marva Roofing", "techos McAllen", "techero RGV", "reparación de techos", "inspección de techo", "roofing McAllen", "roofer Rio Grande Valley", "RGV roofing"],
};
const CONTACT = {
  en: [`📞 Call Marva Roofing: ${PHONE}`, "marvaroofing.com", "The Valley's Trusted Roofer"],
  es: [`📞 Llama a Marva Roofing: ${PHONE}`, "marvaroofing.com", "El techero de confianza del Valle"],
};
// Lines that are an old sign-off; they are replaced by the standard one.
const SIGNOFF = /956[-.\s]?217[-.\s]?9989|marvaroofing\.com|trusted roofer|techero de confianza|^marva roofing\s*[—-]/i;

/** Why a video is left alone, or null when the finishing step should handle it. */
/** A recent Public Marva Short still on the old settings (category not Entertainment): bring it up to date. */
export function needsSettingsUpdate(v: YoutubeVideo, now = Date.now()): boolean {
  return v.privacyStatus === "public" && v.categoryId !== SHORTS_CATEGORY && skipReason({ ...v, privacyStatus: "private" }, now) === null;
}

export function skipReason(v: YoutubeVideo, now = Date.now()): string | null {
  if (v.privacyStatus !== "private") return "not private";
  if (v.uploadStatus !== "processed") return "still processing";
  if (v.durationSeconds <= 0 || v.durationSeconds > MAX_SHORT_SECONDS) return "not a Short";
  if (now - Date.parse(v.publishedAt) > MAX_AGE_DAYS * 86400e3) return "older than 7 days";
  const text = `${v.title} ${v.description} ${v.tags.join(" ")}`;
  if (!/marva\s*roofing|#marvaroofing/i.test(text)) return "not a Marva Roofing reel";
  return null;
}

export function detectLanguage(v: Pick<YoutubeVideo, "title" | "description" | "defaultLanguage">): Language {
  if (v.defaultLanguage?.startsWith("es")) return "es";
  if (v.defaultLanguage?.startsWith("en")) return "en";
  const text = `${v.title} ${v.description}`.toLowerCase();
  const es = (text.match(/[¿¡ñ]|\b(de|tu|tus|el|la|los|las|que|qué|por|para|techo|techos|tejas|llama|cómo|así)\b/g) ?? []).length;
  const en = (text.match(/\b(the|your|you|what|why|how|this|roof|call|of|and|is)\b/g) ?? []).length;
  return es > en ? "es" : "en";
}

/** "WHAT GOES UNDER YOUR SHINGLES?" -> "What Goes Under Your Shingles?" (English) or sentence case (Spanish). */
function fixCaps(hook: string, language: Language): string {
  const letters = hook.replace(/[^\p{L}]/gu, "");
  if (!letters || letters !== letters.toUpperCase()) return hook;
  const lower = hook.toLowerCase();
  if (language === "es") return lower.replace(/^([¿¡]?)(\p{L})/u, (_m, p: string, c: string) => p + c.toUpperCase());
  return lower.replace(/(^|[\s¿¡"(])(\p{L})/gu, (_m, p: string, c: string) => p + c.toUpperCase());
}

/**
 * vidIQ's description score lives only in its browser extension (no API), so the Studio follows the
 * same checklist itself: the title's search words in the first line, the channel's main tags repeated
 * in plain words, a link, and hashtags last.
 */
export const KEYWORD_LINE: Record<Language, string> = {
  en: "Roofing contractor in McAllen and the Rio Grande Valley: roof repair, roof replacement and roof inspection.",
  es: "Techos en McAllen y el Valle del Río Grande: reparación de techos, techos nuevos e inspección de techos.",
};
const words = (t: string) => new Set(t.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").match(/\p{L}{4,}/gu) ?? []);
/** True when most of the title's search words already appear in the first line. */
export function firstLineHasTitle(firstLine: string, hook: string): boolean {
  const want = [...words(hook)];
  if (!want.length) return true;
  const have = words(firstLine);
  return want.filter((w) => have.has(w)).length / want.length >= 0.6;
}

export function finishShort(raw: YoutubeVideo): FinishedShort {
  const language = detectLanguage(raw);
  // Spanish Shorts get Marva's word list ("papel sintético") before anything else.
  const v = language === "es" ? { ...raw, title: applySpanishGlossary(raw.title), description: applySpanishGlossary(raw.description) } : raw;
  // Metricool already sends the Studio's title; it is only rebuilt when the brand suffix is missing.
  const title = /\|\s*marva roofing\s*$/i.test(v.title) && v.title.length <= 100
    ? v.title
    : youtubeTitle("", "", fixCaps(v.title.replace(/\s*\|\s*marva roofing\s*$/i, "").trim(), language));
  const hook = title.replace(/\s*\|\s*marva roofing\s*$/i, "").trim();

  const hashtags: string[] = [];
  const body: string[] = [];
  let trackedLink: string | null = null;
  for (const raw of v.description.split("\n")) {
    for (const h of raw.match(/#[\p{L}\p{N}_]+/gu) ?? []) hashtags.push(h);
    const line = raw.replace(/#[\p{L}\p{N}_]+/gu, "").trim();
    // The Studio includes the exact reel on its own website line at upload time.
    if (line.startsWith("https://marvaroofing.com/?")) {
      const link = URL.parse(line);
      const campaign = link?.searchParams.get("utm_campaign") ?? "";
      if (link?.searchParams.get("utm_source") === "youtube" && link.searchParams.get("utm_medium") === "social" && reelPostOfCampaign(campaign))
        trackedLink = `https://marvaroofing.com/?${new URLSearchParams({ utm_source: "youtube", utm_medium: "social", utm_campaign: campaign })}`;
    }
    if (line && !SIGNOFF.test(line) && line !== KEYWORD_LINE.en && line !== KEYWORD_LINE.es) body.push(line);
  }
  if (!body.length || !firstLineHasTitle(body[0]!, hook)) body.unshift(fixCaps(hook, language));
  body.push(KEYWORD_LINE[language]);
  const seen = new Set<string>();
  const tagsLine = [...REQUIRED_HASHTAGS, ...hashtags]
    .filter((h) => !seen.has(h.toLowerCase()) && seen.add(h.toLowerCase()))
    .slice(0, 12)
    .join(" ");
  // The website line is a tracked link, so a lead from this Short is credited to YouTube and its roof system.
  const contact = CONTACT[language].map((l) => (l === "marvaroofing.com" ? trackedLink ?? studioLink("youtube", topicFromText(`${v.title} ${v.description}`)) : l));
  const signoff = `\n\n${contact.join("\n")}\n\n${tagsLine}`;
  const description = body.join("\n").slice(0, 5000 - signoff.length).trimEnd() + signoff;

  // George's approved tag set (Dec 4) comes from the Metricool draft and is kept as is.
  if (v.tags.length) return { title, description: description.slice(0, 5000), tags: v.tags, categoryId: SHORTS_CATEGORY, language };
  const tagSeen = new Set<string>();
  const tags = [...TAGS[language]]
    .map((t) => t.trim())
    .filter((t) => t && !tagSeen.has(t.toLowerCase()) && tagSeen.add(t.toLowerCase()));
  // YouTube allows 500 characters of tags in total; keep it to 15 tags well under that.
  while (tags.length > 15 || tags.join(",").length > 450) tags.pop();

  return { title, description: description.slice(0, 5000), tags, categoryId: SHORTS_CATEGORY, language };
}

/** Texas insurance-law and brand checks on the finished text. Any problem keeps the Short Private. */
export function finishProblems(f: FinishedShort): string[] {
  const text = `${f.title}\n${f.description.split("\n\n")[0]}`;
  const v = checkBody(text, f.language).filter((x) => x.rule !== "short-posts" && x.rule !== "no-links-in-body");
  return isBlocking(v) ? v.filter((x) => x.severity === "block").map((x) => x.message) : [];
}
