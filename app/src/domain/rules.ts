// Marva's single rulebook. Claude gets RULES_FOR_PROMPT when it drafts, and
// checkPost() runs on every draft. A blocking violation means the post cannot
// be approved. Rules come from Marva Post Studio's posting rules; each platform's own
// rules (lengths, links, hashtags, media) come from platformRules.ts.
import { glossaryMisses } from "./glossary.ts";
import { pillarOfTag } from "./linkedin.ts";
import { studioLink } from "./leads.ts";
import { topicFromText } from "./planner.ts";
import { captionFingerprint, checkPlatformText, PLATFORM_RULES, SHARED_PLATFORM_RULES } from "./platformRules.ts";
export { captionFingerprint };

export const PLATFORMS = [
  "facebook_post",
  "facebook_reel",
  "facebook_story",
  "instagram_post",
  "instagram_reel",
  "instagram_story",
  "tiktok_video",
  "youtube_short",
  "gbp_post",
  "linkedin_post",
  "pinterest_pin",
] as const;
export type Platform = (typeof PLATFORMS)[number];

export const LANGUAGES = ["en", "es"] as const;
export type Language = (typeof LANGUAGES)[number];

export const PHONE = "956-217-9989";
export const SITE = "https://marvaroofing.com";
export const BRAND_LINE = "Marva Roofing — The Valley's Trusted Roofer";

const FIXED_TAGS = ["#MarvaRoofing", "#RGV", "#McAllen"] as const;

/** Short view of each platform's rules (full rules in platformRules.ts). */
export const PLATFORM_INFO: Record<Platform, { label: string; maxChars: number; video: boolean; hashtags: boolean }> =
  Object.fromEntries(
    PLATFORMS.map((p) => {
      const r = PLATFORM_RULES[p];
      return [p, { label: r.label, maxChars: r.maxChars, video: r.media === "video" || p === "facebook_story" || p === "instagram_story", hashtags: r.hashtags.use > 0 }];
    }),
  ) as Record<Platform, { label: string; maxChars: number; video: boolean; hashtags: boolean }>;

/**
 * How Claude writes video titles so they rank. Based on Marva's own Shorts: the ones that got
 * ~1,000 views led with what homeowners search ("¿Tu techo está listo para el calor de Texas?",
 * "Por qué nunca debes ignorar las tejas que faltan"); vague titles ("Equipment around the house")
 * stalled under 100.
 */
export const TITLE_RULES = `Video title (YouTube Shorts and Facebook Reels), one per language:
- At most 43 characters; the app adds " | Marva Roofing".
- Start with the words a homeowner would type into search: the roof part or problem plus "roof"/"techo" (roof leak, missing shingles, metal roof, roof vents, ridge cap, flat roof, gotera, tejas, techo de metal).
- Make it a question or a "why/what/how" line that the video answers, e.g. "Is your roof leaking from here?", "Why you should never ignore missing shingles", "¿Tu techo está listo para el calor de Texas?".
- Add Texas, RGV or the Valley when it fits naturally. Spanish titles are natural Valley Spanish, not translations.
- Must be true to what the video shows. No clickbait, no ALL CAPS, no emoji, no prices, no insurance promises.`;

/** Rules Claude follows when writing. Mechanical parts (signature, phone, fixed
 * hashtags, links) are added by composePost(), not by the model. */
export const RULES_FOR_PROMPT = `Marva Roofing posting rules. Follow every one.
1. Write 2 to 4 short sentences that teach one thing and end with what the homeowner should ask or check. Educational, no hard sell, no scare tactics.
2. English and Spanish are separate posts. Spanish uses "tú" (Llama, Pide, Comenta), natural Mexican / South Texas Spanish. Never mix languages in one post.
3. Never name an insurance company. Never promise insurance will pay; the insurer decides coverage.
4. Texas law (Insurance Code 4102.163; Business & Commerce Code 27.02): never say Marva files, handles or negotiates a claim, speaks for the homeowner with the insurer, or waives, covers or absorbs a deductible. Instead say Marva documents damage with photos the homeowner can share with their insurance company.
5. For insurance tips, quote the Texas Department of Insurance ("TDI says...") and point people to the TDI Help Line, 800-252-3439. No legal or coverage advice of Marva's own.
6. Describe only what the photos or video actually show. Never invent damage, roof type, inspection findings, warranties, measurements or numbers.
7. Never mention a customer's name, street, house number or neighborhood unless the request says the customer gave written permission.
8. Never name competitors.
9. When it fits, mention that Marva is family- and veteran-owned, based in Edinburg, serving the Valley, and shows homeowners photos of what it finds before they decide.
10. Safety (George, Dec 9): never tell homeowners or building staff to climb, walk on, get on or go up on a roof, use a ladder, or check anything from the roof. Point them to what they can see safely from the ground or from inside (stains, sagging, debris in gutters seen from the yard, missing shingles seen from the street), then to call a roofer or ask Marva for a free inspection.
11. Do not write the phone number, website, links, the sign-off, the call to action or the fixed hashtags; the app adds them. Provide exactly one topic hashtag (in the post's language) separately.

${SHARED_PLATFORM_RULES}

${TITLE_RULES}

Each platform's own rules:
${PLATFORMS.map((p) => `- ${PLATFORM_RULES[p].writing}`).join("\n")}`;

export type Severity = "block" | "warn";
export interface Violation {
  rule: string;
  severity: Severity;
  message: string;
}

const INSURERS =
  /\b(state farm|allstate|usaa|farmers insurance|progressive|liberty mutual|nationwide|travelers|geico|chubb|allied|twia|texas windstorm|tfpa)\b/i;
const PROMISE =
  /insurance (will|is going to|should) (pay|cover)|(get|gets) (your|a) (new )?roof (paid|for free)|free roof|el seguro (va a |te va a )?(pagar|cubrir)|seguro (paga|cubre)|techo gratis/i;
const CLAIMS =
  /(file|handle|negotiate|manage|process)\s+(your|the|a)\s+(insurance\s+)?claim|help(ing)?\s+(you\s+)?(with|file)\s+(your|the|an?)\s+(insurance\s+)?claim|walk\s+you\s+through\s+(the|your)\s+(insurance\s+)?claim|deal\s+with\s+(your|the)\s+insur|waive|absorb\s+(your|the)\s+deductible|cover\s+(your|the)\s+deductible|(tramitamos|negociamos|manejamos)\s+(tu|el|su)\s+reclamo|(ayuda|ayudamos)\s+(con|a\s+presentar)\s+(tu|el|su)\s+reclamo|deducible\s+gratis|no\s+pagas?\s+(el|tu)\s+deducible/i;
const URL = /\bhttps?:\/\/|\bwww\.|\b[a-z0-9-]+\.(com|net|org)\b/i;
const PHONE_LIKE = /\(?\b\d{3}\)?[-.\s]\d{3}[-.\s]\d{4}\b/g;
const ALLOWED_PHONES = new Set(["956-217-9989", "800-252-3439"]);
const MONEY_OR_PERCENT = /\$\s?\d|\d+\s?%|\b\d+\s?(por ciento|percent)\b/i;
// George (Dec 9): no post may send people up on a roof. "No need to climb up" is fine.
const ROOF_CLIMB =
  /\b(climb(ing)?|walk(ing)?|get(ting)?|go(ing)?|step(ping)?|stand(ing)?)\s+(up\s+)?(on(to)?\s+|up\s+(on(to)?\s+)?|across\s+)(the\s+|your\s+|a\s+)?(roof|rooftop)\b|\bwalk\s+(the|your)\s+roof\b|\b(climb|get)\s+up\s+there\b|\b(grab|use|set up|bring)\s+(a|your)\s+ladder\b|\b(s[uú]b(e|ete|ir|irte|ase|anse)|camin(a|ar|e)|par(a|ar)te)\s+(al|en el|sobre el|arriba del|por el)\s+techo\b|\busa\s+una\s+escalera\b/gi;
const CREW_BEFORE = /\b(crew|crews|we|we're|our|roofers?|installers?|team|technicians?|workers?|equipo|nuestro|nuestros|techeros?|trabajadores)\b[^.!?]{0,30}$/i;
const NOT_BEFORE = /\b(no|never|don't|do not|without|instead of|avoid|nunca|sin|no tienes que|no necesitas)\b[^.!?]{0,25}$/i;

/** Sentences that tell someone to go up on a roof (negated ones like "never climb on your roof" don't count). */
export function roofClimbing(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(ROOF_CLIMB)) {
    const before = text.slice(Math.max(0, m.index! - 40), m.index);
    // "Our crew walking on the roof" describes the job; only advice to the reader counts.
    if (!NOT_BEFORE.test(before) && !CREW_BEFORE.test(before)) out.push(m[0]);
  }
  return out;
}

/**
 * The text with every sentence that tells people to go up on a roof taken out.
 * George (Dec 9): such a post must never be created, so AI text is cleaned before it is saved.
 */
export function withoutRoofClimbing(text: string): string {
  if (!roofClimbing(text).length) return text;
  return text
    .split("\n")
    .map((line) => {
      if (!roofClimbing(line).length) return line;
      const kept = line.split(/(?<=[.!?])\s+/).filter((s) => !roofClimbing(s).length).join(" ").trim();
      return kept || null;
    })
    .filter((l): l is string => l !== null)
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

const USTED = /\b(usted|llame|pida|comente|su techo|contáctenos)\b/i;

/** Checks the model-written body (before the app adds sign-off and tags). */
export function checkBody(body: string, language: Language): Violation[] {
  const v: Violation[] = [];
  const text = body.trim();
  if (!text) v.push({ rule: "empty", severity: "block", message: "The post has no text." });
  if (INSURERS.test(text))
    v.push({ rule: "no-insurer-names", severity: "block", message: "Names an insurance company." });
  if (PROMISE.test(text))
    v.push({ rule: "no-coverage-promise", severity: "block", message: "Promises that insurance will pay." });
  if (CLAIMS.test(text))
    v.push({
      rule: "texas-claims-law",
      severity: "block",
      message: "Says Marva handles claims or deductibles, which Texas law forbids.",
    });
  if (URL.test(text))
    v.push({ rule: "no-links-in-body", severity: "block", message: "Contains a link; the app adds the only allowed link." });
  for (const m of text.matchAll(PHONE_LIKE)) {
    const normalized = m[0].replace(/[^\d]/g, "").replace(/(\d{3})(\d{3})(\d{4})/, "$1-$2-$3");
    if (!ALLOWED_PHONES.has(normalized))
      v.push({ rule: "unknown-phone", severity: "block", message: `Contains an unknown phone number (${m[0]}).` });
  }
  const climb = roofClimbing(text);
  if (climb.length)
    v.push({ rule: "no-roof-climbing", severity: "block", message: `Tells people to go up on a roof ("${climb[0]}"). Point them to what they can see from the ground or inside, then to a free inspection.` });
  if (MONEY_OR_PERCENT.test(text))
    v.push({ rule: "verify-numbers", severity: "warn", message: "Contains a price or percentage. Make sure it is real." });
  if (language === "es") {
    const miss = glossaryMisses(text);
    if (miss.length)
      v.push({ rule: "spanish-glossary", severity: "warn", message: `Say "papel sintético" for synthetic underlayment (found "${miss.join('", "')}").` });
  }
  if (language === "es" && USTED.test(text))
    v.push({ rule: "spanish-tu", severity: "warn", message: 'Spanish should use "tú", not "usted".' });
  const sentences = text.split(/[.!?]+(\s|$)/).filter((s) => s.trim().length > 2).length;
  if (sentences > 5)
    v.push({ rule: "short-posts", severity: "warn", message: "Longer than 4 sentences." });
  return v;
}

function normalizeTopicTag(tag: string): string {
  // "roof ventilation" -> #RoofVentilation; an existing CamelCase tag is kept.
  const cleaned = tag
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .map((w) => w[0]!.toUpperCase() + w.slice(1))
    .join("");
  return cleaned ? `#${cleaned}` : "";
}

export interface ComposeInput {
  postId?: string;
  platform: Platform;
  language: Language;
  body: string;
  topicTag: string;
  /** Google Business posts end with the matching marvaroofing.com page. */
  sitePath?: string;
}

const SIGNOFF = {
  en: { call: "Call", ytPhone: "📞 Call Marva Roofing: 956-217-9989", ytTagline: "The Valley's Trusted Roofer" },
  es: { call: "Llama al", ytPhone: "📞 Llama a Marva Roofing: 956-217-9989", ytTagline: "El techero de confianza del Valle" },
} as const;

const LINKEDIN_ASK = {
  // George (Dec 16): applications must land in the CRM's hiring app for onboarding, so people apply on the
  // website's Join Our Team form (it feeds the CRM) or by phone (the receptionist logs job inquiries). George interviews.
  hiring: {
    en: "Apply at marvaroofing.com/join-our-team or call 956-217-9989 and ask for George Villegas.",
    es: "Aplica en marvaroofing.com/unete-a-nuestro-equipo o llama al 956-217-9989 y pregunta por George Villegas.",
  },
  care: {
    en: "Questions about your roof? Send us a message. We answer in English or Spanish.",
    es: "¿Preguntas sobre tu techo? Mándanos un mensaje. Te contestamos en inglés o español.",
  },
} as const;

const LINKEDIN_HIRING_BRAND = {
  en: "Marva Roofing | Family- and veteran-owned, Edinburg, TX",
  es: "Marva Roofing | Empresa familiar y de veteranos, Edinburg, TX",
} as const;

const LINKEDIN_BRAND = {
  en: "Marva Roofing | Commercial and residential roofing across the Rio Grande Valley",
  es: "Marva Roofing | Techos comerciales y residenciales en todo el Valle",
} as const;

/**
 * Tracking tags on the Learn more link, so Google Analytics can tell visits (and calls or forms
 * that follow) from Studio's Google Business posts apart from other Google traffic (George, Dec 6).
 */
export function gbpTracking(language: Language): string {
  return `?utm_source=google&utm_medium=organic&utm_campaign=gbp_post&utm_content=studio_${language}`;
}

/** Builds the final post text: body + call to action + sign-off + hashtags, shaped for the platform. */
export function composePost({ postId, platform, language, body, topicTag, sitePath }: ComposeInput): string {
  const rule = PLATFORM_RULES[platform];
  if (rule.maxChars === 0) return ""; // Stories carry no caption.
  // The topic tag fills the last hashtag spot. When the draft has none, or it repeats a tag that's
  // always there (#RGV, #MarvaRoofing...), a general one takes its place so the count stays exact.
  const always = ["#MarvaRoofing", "#RGV", "#McAllen", "#956", "#RioGrandeValley", "#Shorts"].map((t) => t.toLowerCase());
  const given = normalizeTopicTag(topicTag);
  const topic = given && !always.includes(given.toLowerCase()) ? given : language === "es" ? "#Techos" : "#Roofing";
  const parts = [body.trim()];
  if (platform === "linkedin_post") {
    // LinkedIn (George, Dec 9): no links at all (LinkedIn cuts reach for outside links, also in the
    // first comment), the phone instead, and 3 hashtags. Hiring and customer-care posts (topic tag
    // Hiring/Empleo, CustomerService/ServicioAlCliente) get their own ask and tags.
    const pillar = pillarOfTag(topicTag);
    const ask = pillar ? LINKEDIN_ASK[pillar][language] : rule.cta![language];
    parts.push(ask);
    if (pillar === "hiring") {
      parts.push(LINKEDIN_HIRING_BRAND[language]);
      parts.push(language === "es" ? "#CarreraEnVentas #Ventas #RGV" : "#SalesCareers #Sales #RGV");
      return parts.join("\n\n");
    }
    parts.push(`${LINKEDIN_BRAND[language]}\n${SIGNOFF[language].call} ${PHONE}`);
    if (pillar === "care") {
      parts.push(language === "es" ? "#ServicioAlCliente #Techos #RGV" : "#CustomerService #Roofing #RGV");
      return parts.join("\n\n");
    }
    const fixed = language === "es" ? ["#TechosComerciales", "#RGV"] : ["#CommercialRoofing", "#RGV"];
    const pick = fixed.map((t) => t.toLowerCase()).includes(topic.toLowerCase()) ? (language === "es" ? "#Techos" : "#Roofing") : topic;
    parts.push([fixed[0], pick, fixed[1]].join(" "));
    return parts.join("\n\n");
  }
  if (rule.cta) parts.push(rule.cta[language]);
  if (platform === "gbp_post") {
    // The page link must be alone on the last line: Metricool turns it into Google's Learn more button.
    parts.push(BRAND_LINE);
    parts.push(`${SITE}${sitePath && sitePath.startsWith("/") ? sitePath : "/"}${gbpTracking(language)}`);
    return parts.join("\n\n");
  }
  if (platform === "youtube_short") {
    // Matches the approved YouTube Shorts finishing rules (reels/youtube-shorts-finish-rules.md).
    const s = SIGNOFF[language];
    parts.push(`${s.ytPhone}\n${studioLink("youtube", topicFromText(`${topicTag} ${body}`), postId)}\n${s.ytTagline}`);
    parts.push(["#Shorts", FIXED_TAGS[0], topic, FIXED_TAGS[1], "#956", FIXED_TAGS[2]].filter(Boolean).join(" "));
    return parts.join("\n\n");
  }
  // Facebook links are clickable: they carry the platform and roof system so Marva CRM can credit the lead
  // (George, Dec 9). Instagram and TikTok captions keep the plain name (links there aren't clickable).
  const site = platform === "facebook_post" || platform === "facebook_reel"
    ? studioLink("facebook", topicFromText(`${topicTag} ${body}`), platform === "facebook_reel" ? postId : undefined)
    : "marvaroofing.com";
  parts.push(`${BRAND_LINE}\n${SIGNOFF[language].call} ${PHONE} | ${site}`);
  if (platform === "tiktok_video" || platform === "instagram_post" || platform === "instagram_reel")
    // George's TikTok set (Dec 4): the tags on Marva's best TikToks, plus one topic tag. TikTok and
    // Instagram both allow 5; Instagram reads them for search, so the same local set is used there.
    parts.push(["#MarvaRoofing", "#RGV", "#956", "#RioGrandeValley", topic].filter(Boolean).join(" "));
  else if (rule.hashtags.use > 0) parts.push([FIXED_TAGS[0], topic, FIXED_TAGS[1], FIXED_TAGS[2]].filter(Boolean).join(" "));
  const text = parts.join("\n\n");
  // TikTok's API drops line breaks, so the text is written as one line.
  return rule.lineBreaks === false ? text.replace(/\s*\n+\s*/g, " ") : text;
}

/** YouTube title (Marva rule: under 60 characters, search words first, ends with "| Marva Roofing"). */
export function youtubeTitle(body: string, hook = "", title = ""): string {
  const suffix = " | Marva Roofing";
  const source = (title.trim() || hook.trim() || body.split(/(?<=[.!?])\s/)[0] || "").replace(/[<>]/g, "").replace(/\s+/g, " ").trim();
  const room = 59 - suffix.length;
  const short = source.length <= room ? source : source.slice(0, room - 1).replace(/\s+\S*$/, "").trimEnd() + "…";
  return short + suffix;
}

/** Facebook video title: the hook or first sentence, up to 100 characters. */
export function videoTitle(body: string, hook = "", title = ""): string {
  const source = (title.trim() || hook.trim() || body.split(/(?<=[.!?])\s/)[0] || "").replace(/[<>]/g, "").trim();
  return source.length <= 100 ? source : source.slice(0, 99).trimEnd() + "…";
}

/** Checks the composed text that will actually be sent: Marva's rules, then the platform's. */
export function checkPost(input: ComposeInput & { text: string; hook?: string; title?: string }): Violation[] {
  const v = PLATFORM_RULES[input.platform].maxChars === 0 ? [] : checkBody(input.body, input.language);
  const title =
    input.platform === "youtube_short"
      ? youtubeTitle(input.body, input.hook, input.title)
      : input.platform === "facebook_reel"
        ? videoTitle(input.body, input.hook, input.title)
        : "";
  v.push(...checkPlatformText(input.platform, input.text, input.body, title));
  // Sales reps are 1099 contractors (George, Dec 14 and Dec 22): recruiting posts never say "hire".
  if (input.platform === "linkedin_post" && pillarOfTag(input.topicTag) === "hiring" && CONTRACTOR_WORDS.test(input.body))
    v.push({ rule: "contractor-words", severity: "block", message: `Says "${input.body.match(CONTRACTOR_WORDS)![0]}". Sales reps are 1099 contractors: say "join our sales team" or "work with Marva", never hire, employee or job.` });
  return v;
}

const CONTRACTOR_WORDS = /\b(hir(e|es|ed|ing)|employees?|employment|jobs?|contrat(ar|amos|ando|a)|empleados?|empleo)\b/i;

export const isBlocking = (v: Violation[]) => v.some((x) => x.severity === "block");
