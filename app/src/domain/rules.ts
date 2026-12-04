// Marva's single rulebook. Claude gets RULES_FOR_PROMPT when it drafts, and
// checkPost() runs on every draft. A blocking violation means the post cannot
// be approved. Rules come from Marva Post Studio's posting rules.

export const PLATFORMS = [
  "facebook_post",
  "facebook_reel",
  "facebook_story",
  "instagram_reel",
  "tiktok_video",
  "youtube_short",
  "gbp_post",
] as const;
export type Platform = (typeof PLATFORMS)[number];

export const LANGUAGES = ["en", "es"] as const;
export type Language = (typeof LANGUAGES)[number];

export const PHONE = "956-217-9989";
export const SITE = "https://marvaroofing.com";
export const BRAND_LINE = "Marva Roofing — The Valley's Trusted Roofer";

const FIXED_TAGS = ["#MarvaRoofing", "#RGV", "#McAllen"] as const;

export const PLATFORM_INFO: Record<Platform, { label: string; maxChars: number; video: boolean; hashtags: boolean }> = {
  facebook_post: { label: "Facebook post", maxChars: 2000, video: false, hashtags: true },
  facebook_reel: { label: "Facebook Reel", maxChars: 2200, video: true, hashtags: true },
  facebook_story: { label: "Facebook Story", maxChars: 0, video: true, hashtags: false },
  instagram_reel: { label: "Instagram Reel", maxChars: 2200, video: true, hashtags: true },
  tiktok_video: { label: "TikTok video", maxChars: 2200, video: true, hashtags: true },
  youtube_short: { label: "YouTube Short", maxChars: 5000, video: true, hashtags: true },
  gbp_post: { label: "Google Business post", maxChars: 1500, video: false, hashtags: false },
};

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
10. Do not write the phone number, website, links, the sign-off or the fixed hashtags; the app adds them. Provide exactly one topic hashtag (in the post's language) separately.`;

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
  if (MONEY_OR_PERCENT.test(text))
    v.push({ rule: "verify-numbers", severity: "warn", message: "Contains a price or percentage. Make sure it is real." });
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
  platform: Platform;
  language: Language;
  body: string;
  topicTag: string;
  /** Google Business posts end with the matching marvaroofing.com page. */
  sitePath?: string;
}

/** Builds the final post text: body + call to action + sign-off + hashtags. */
export function composePost({ platform, language, body, topicTag, sitePath }: ComposeInput): string {
  const info = PLATFORM_INFO[platform];
  if (info.maxChars === 0) return ""; // Stories carry no caption.
  const parts = [body.trim()];
  if (info.video)
    parts.push(language === "es" ? "Comenta TECHO para una inspección gratis." : "Comment ROOF for a free inspection.");
  if (platform === "gbp_post") {
    parts.push(BRAND_LINE);
    parts.push(`${SITE}${sitePath && sitePath.startsWith("/") ? sitePath : "/"}`);
    return parts.join("\n\n");
  }
  parts.push(
    `${BRAND_LINE}\n${language === "es" ? "Llama al" : "Call"} ${PHONE} | marvaroofing.com`,
  );
  if (info.hashtags) {
    const tags = [FIXED_TAGS[0], normalizeTopicTag(topicTag), FIXED_TAGS[1], FIXED_TAGS[2]].filter(Boolean);
    parts.push(tags.join(" "));
  }
  return parts.join("\n\n");
}

/** Checks the composed text that will actually be sent. */
export function checkPost(input: ComposeInput & { text: string }): Violation[] {
  const v = checkBody(input.body, input.language);
  const info = PLATFORM_INFO[input.platform];
  if (info.maxChars > 0 && input.text.length > info.maxChars)
    v.push({
      rule: "length",
      severity: "block",
      message: `Too long for ${info.label}: ${input.text.length} of ${info.maxChars} characters.`,
    });
  if (info.hashtags) {
    const tags = input.text.match(/#[\p{L}\p{N}_]+/gu) ?? [];
    if (tags.length !== 4)
      v.push({ rule: "four-hashtags", severity: "block", message: `Needs exactly 4 hashtags, has ${tags.length}.` });
  }
  return v;
}

export const isBlocking = (v: Violation[]) => v.some((x) => x.severity === "block");
