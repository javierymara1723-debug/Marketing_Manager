// Each platform's own posting rules, researched Dec 4 2026 from the platforms' official docs
// and Metricool's API. Marva's business rules (Texas insurance law, tone, sign-off) live in
// rules.ts; this file is about what each platform allows, what gets posts demoted or removed,
// and what Metricool needs to publish correctly. docs/PLATFORM-RULES.md has the plain-language
// version with sources. Change a number here and every check, prompt and payload follows it.
import type { Platform } from "./rules.ts";

export interface PlatformRule {
  label: string;
  /** Metricool provider network. */
  network: "facebook" | "instagram" | "tiktok" | "youtube" | "gmb" | "linkedin" | "pinterest";
  /** Hard limit on the text sent (caption / description / post text). 0 = no text is sent. */
  maxChars: number;
  /** Marva's target for the written body, well under the hard limit. */
  bodyTarget: { minSentences: number; maxSentences: number; maxChars: number };
  /** Separate title field (YouTube, Facebook video), and its hard limit. 0 = none. */
  titleMax: number;
  /** Exact hashtag count Marva uses, and the most the platform tolerates before it hurts. */
  hashtags: { use: number; max: number };
  /**
   * How links may appear. "none": no link at all. "plain-site": only marvaroofing.com in the
   * sign-off. "cta-last-line": exactly one marvaroofing.com page URL alone on the last line;
   * Metricool turns it into Google's "Learn more" button and removes it from the text.
   */
  links: "none" | "plain-site" | "cta-last-line";
  /** May the text include Marva's phone number? */
  phoneInText: boolean;
  /** Emoji allowed in the text. */
  emoji: boolean;
  /** Media the post must carry. */
  media: "photo" | "video" | "photo-or-video";
  /** Video length the platform accepts through the API, in seconds. */
  videoSeconds: { min: number; max: number } | null;
  /** Shape the video must be. */
  aspect: "9:16" | null;
  /** The most posts of this kind we let go out per day (platform cap with a safety margin). */
  maxPerDay: number;
  /** Minimum time between two posts of this kind. */
  minGapMinutes?: number;
  /** False when the API collapses line breaks (TikTok): the text is joined on one line. */
  lineBreaks?: boolean;
  /** The words the Studio adds to ask for action (none = no CTA line in the text). */
  cta: { en: string; es: string } | null;
  /** Plain-language rules handed to Claude when it writes for this platform. */
  writing: string;
}

// LinkedIn readers are business owners and facility managers: the ask is a commercial roof assessment.
const LINKEDIN_CTA = {
  en: "Send us a message to set up a free commercial roof assessment with a photo report.",
  es: "Mándanos un mensaje para una evaluación gratis de tu techo comercial con reporte de fotos.",
};

const COMMENT_CTA = { en: "Comment ROOF for a free inspection.", es: "Comenta TECHO para una inspección gratis." };
// Meta demotes posts that ask people to comment a specific word ("comment baiting"), so Facebook
// captions ask for a message instead. The on-screen CTA in the video is set on the Reel rules page.
const MESSAGE_CTA = {
  en: "Send us a message for a free inspection.",
  es: "Mándanos un mensaje para una inspección gratis.",
};

// Instagram: the same Meta comment-bait rule, and nothing answers comments automatically, so the
// caption asks for a direct message (Instagram's "Message" button and DMs reach the office).
const DM_CTA = {
  en: "Send us a DM for a free inspection.",
  es: "Mándanos un DM para una inspección gratis.",
};

// Pinterest has no messages to answer: the pin itself links to the roof page, and the ask is a free inspection.
const PIN_CTA = {
  en: "Ask for a free roof inspection.",
  es: "Pide tu inspección de techo gratis.",
};

export const PLATFORM_RULES: Record<Platform, PlatformRule> = {
  facebook_post: {
    label: "Facebook post",
    network: "facebook",
    maxChars: 2000, // Facebook allows ~63,000; long captions with many hashtags are flagged as spam (Meta, Apr 2025).
    bodyTarget: { minSentences: 2, maxSentences: 4, maxChars: 500 },
    titleMax: 0,
    hashtags: { use: 4, max: 5 },
    links: "plain-site",
    phoneInText: true,
    emoji: true,
    media: "photo-or-video",
    videoSeconds: null,
    aspect: null,
    maxPerDay: 6,
    cta: null,
    writing:
      "Facebook post: 2 to 4 short sentences that teach one thing. Open with the words a Valley homeowner would search (for example roof leak, hail damage, McAllen) because Facebook search reads captions. A useful tip people want to save or send to a family member beats a sales pitch. You may end with one real question about their own roof that invites a full answer (for example \"How old is your roof?\"), but never ask people to like, share, tag, vote or comment a word (Meta demotes engagement bait). The caption must match the photo.",
  },
  facebook_reel: {
    label: "Facebook Reel",
    network: "facebook",
    maxChars: 2000,
    bodyTarget: { minSentences: 1, maxSentences: 2, maxChars: 220 },
    titleMax: 100,
    hashtags: { use: 4, max: 5 },
    links: "plain-site",
    phoneInText: true,
    emoji: true,
    media: "video",
    videoSeconds: { min: 3, max: 90 }, // Meta Reels Publishing API.
    aspect: "9:16",
    maxPerDay: 25, // Meta: 30 API-published reels per Page per 24 h.
    cta: MESSAGE_CTA,
    writing:
      "Facebook Reel caption: 1 to 2 punchy sentences about what the video shows, starting with the words a homeowner would search (roof leak, hail damage, roof replacement, the Valley city). Never ask people to like, share, tag or comment a word (Meta demotes engagement bait).",
  },
  facebook_story: {
    label: "Facebook Story",
    network: "facebook",
    maxChars: 0, // Stories carry no caption.
    bodyTarget: { minSentences: 0, maxSentences: 0, maxChars: 0 },
    titleMax: 0,
    hashtags: { use: 0, max: 0 },
    links: "none",
    phoneInText: false,
    emoji: false,
    media: "photo-or-video",
    videoSeconds: { min: 3, max: 60 }, // Meta Page Stories API: a reel shared as a story can't pass 60 s.
    aspect: "9:16",
    maxPerDay: 10,
    cta: null,
    writing: "Facebook Story: no caption. Anything to say goes on the video itself.",
  },
  instagram_story: {
    label: "Instagram Story",
    network: "instagram",
    maxChars: 0, // Stories carry no caption.
    bodyTarget: { minSentences: 0, maxSentences: 0, maxChars: 0 },
    titleMax: 0,
    hashtags: { use: 0, max: 0 },
    links: "none",
    phoneInText: false,
    emoji: false,
    media: "photo-or-video",
    videoSeconds: { min: 3, max: 60 }, // Instagram Graph API stories: video up to 60 s.
    aspect: "9:16",
    maxPerDay: 10, // Instagram allows 100 API-published items a day; stories are 4 a day (George, Dec 14 2026).
    cta: null,
    writing: "Instagram Story: no caption. Anything to say goes on the video itself.",
  },
  instagram_post: {
    label: "Instagram post",
    network: "instagram",
    maxChars: 2200, // Instagram caption limit.
    bodyTarget: { minSentences: 2, maxSentences: 4, maxChars: 500 },
    titleMax: 0,
    hashtags: { use: 5, max: 5 }, // Instagram caps posts at 5 hashtags since Dec 2025.
    links: "plain-site", // Links in Instagram captions aren't clickable.
    phoneInText: true,
    emoji: true,
    media: "photo",
    videoSeconds: null,
    aspect: null,
    // One account for English and Spanish: at most 2 photo posts a day so the grid doesn't fill with look-alikes.
    maxPerDay: 2,
    cta: DM_CTA,
    writing:
      "Instagram post caption: 2 to 4 short sentences. The first line carries the words a Valley homeowner would search (roof leak, hail damage, roof replacement, the city), because Instagram search reads captions and only the first line shows before \"more\". Never ask people to like, share, tag or comment a word. At most 5 hashtags in total (Instagram's limit).",
  },
  instagram_reel: {
    label: "Instagram Reel",
    network: "instagram",
    maxChars: 2200,
    bodyTarget: { minSentences: 1, maxSentences: 2, maxChars: 220 },
    titleMax: 0,
    hashtags: { use: 5, max: 5 }, // Instagram caps posts at 5 hashtags since Dec 2025.
    links: "plain-site", // Links in Instagram captions aren't clickable.
    phoneInText: true,
    emoji: true,
    media: "video",
    videoSeconds: { min: 3, max: 900 }, // Metricool: Instagram Reels 3 s to 15 min.
    aspect: "9:16",
    // Instagram allows 50 API posts a day; 4 = two reels, each in English and Spanish.
    maxPerDay: 4,
    cta: DM_CTA,
    writing:
      "Instagram Reel caption: 1 to 2 punchy sentences, starting with the words a homeowner would search (roof leak, hail damage, roof replacement, the Valley city). Never ask people to like, share, tag or comment a word. At most 5 hashtags in total (Instagram's limit).",
  },
  tiktok_video: {
    label: "TikTok video",
    network: "tiktok",
    maxChars: 2000, // TikTok API allows 2,200 UTF-16 characters; Metricool's auto-publish limit is 2,000.
    bodyTarget: { minSentences: 1, maxSentences: 2, maxChars: 220 },
    titleMax: 0,
    hashtags: { use: 5, max: 5 }, // TikTok allows 5 hashtags per post.
    links: "plain-site", // TikTok links aren't clickable; pushing people off TikTok hurts reach.
    phoneInText: true,
    emoji: true,
    media: "video",
    videoSeconds: { min: 3, max: 600 },
    aspect: "9:16",
    maxPerDay: 12, // TikTok: ~15 API posts per creator per day, shared by every app that posts.
    minGapMinutes: 5, // Metricool: TikTok errors when videos are scheduled closer than 5 minutes.
    lineBreaks: false, // Metricool: TikTok's API drops line breaks between paragraphs.
    cta: COMMENT_CTA,
    writing:
      "TikTok caption: 1 to 2 punchy sentences, talk like a person, no sales pitch. Don't tell people to leave TikTok or visit a link.",
  },
  youtube_short: {
    label: "YouTube Short",
    network: "youtube",
    maxChars: 5000, // YouTube description limit.
    bodyTarget: { minSentences: 1, maxSentences: 2, maxChars: 300 },
    titleMax: 100, // YouTube's hard limit; Marva's own rule is under 60 with "| Marva Roofing".
    hashtags: { use: 6, max: 15 }, // Over 60 and YouTube ignores all of them; 3 show above the title.
    links: "plain-site",
    phoneInText: true,
    emoji: true,
    media: "video",
    videoSeconds: { min: 3, max: 180 }, // Shorts: square or vertical, up to 3 minutes.
    aspect: "9:16",
    maxPerDay: 8, // Metricool: 20 YouTube uploads a day on paid plans (quota based).
    cta: COMMENT_CTA,
    writing:
      "YouTube Short description: line 1 a one-sentence hook about what the clip shows, line 2 one practical tip. No clickbait; every hashtag must relate to the video.",
  },
  gbp_post: {
    label: "Google Business post",
    network: "gmb",
    maxChars: 1500, // Google / Metricool limit for a Business Profile update.
    bodyTarget: { minSentences: 2, maxSentences: 3, maxChars: 600 },
    titleMax: 0,
    hashtags: { use: 0, max: 0 },
    links: "cta-last-line",
    // Google: posts with phone numbers in the text may be rejected; the profile's own Call button covers it.
    phoneInText: false,
    emoji: false,
    media: "photo", // JPG/PNG up to 5 MB. Metricool can only add a video to the gallery, not to a post.
    videoSeconds: null,
    aspect: null,
    maxPerDay: 2,
    cta: null,
    writing:
      "Google Business post: 2 to 3 plain sentences, search-friendly, may name Valley cities. No links, no phone numbers, no emoji, no hashtags, no ALL CAPS, no gimmicks. The app adds the matching marvaroofing.com page as the Learn more button.",
  },
  // Researched Dec 9 2026 (docs/PLATFORM-RULES.md): LinkedIn rewards time spent reading and real
  // comments, cuts reach for outside links (also in the first comment) and bans automated comments,
  // invites and engagement pods. The company page posts through Metricool's official connection.
  linkedin_post: {
    label: "LinkedIn post",
    network: "linkedin",
    maxChars: 3000, // LinkedIn's limit for a company page post.
    bodyTarget: { minSentences: 3, maxSentences: 8, maxChars: 1000 },
    titleMax: 0,
    hashtags: { use: 3, max: 3 }, // Hashtags barely help reach on LinkedIn now; 3 relevant ones.
    links: "none",
    phoneInText: true,
    emoji: true,
    media: "photo", // Reels carry a "Comment ROOF" call on screen that doesn't fit LinkedIn.
    videoSeconds: null,
    aspect: null,
    maxPerDay: 1, // The plan is 4 a week, one a day, Tuesday to Friday.
    cta: LINKEDIN_CTA,
    writing:
      "LinkedIn post (Marva's company page): written for property managers, facility managers, building owners and general contractors in the Rio Grande Valley, in a plain professional voice. First line is a short, specific statement a facility manager would stop for (it shows before \"see more\"). Tie it to work here: name the Rio Grande Valley or a Valley city (McAllen, Edinburg, Mission, Pharr, Harlingen, Brownsville, Weslaco) in the first two lines. Then 3 to 6 short lines that teach one practical thing about commercial roofs (drains, ponding water, membranes, penetrations, maintenance, budgeting) or show the job in the photo, with short paragraphs and blank lines between them. At most 2 emoji. No links, no hype, no \"agree?\" or \"comment below\", no asking people to like or share. If the owner's idea is about hiring or customer service, write that instead, still only from what the photo shows.",
  },
  // Researched Dec 16 2026: Pinterest is a search engine. Pins rank on the title, the description's first
  // words and the board; hashtags no longer help. Description limit 500 characters, title 100. The link
  // goes in Metricool's pinLink field (pinterest.ts), not in the text. George (Dec 16): finished-job photos only, daily.
  pinterest_pin: {
    label: "Pinterest pin",
    network: "pinterest",
    maxChars: 500, // Pinterest's description limit.
    bodyTarget: { minSentences: 1, maxSentences: 3, maxChars: 300 },
    titleMax: 100,
    hashtags: { use: 0, max: 0 },
    links: "plain-site",
    phoneInText: true,
    emoji: false,
    media: "photo",
    videoSeconds: null,
    aspect: null,
    maxPerDay: 1, // One pin a day (George, Dec 16 2026).
    cta: PIN_CTA,
    writing:
      "Pinterest pin description: 1 to 3 plain sentences about the finished roof in the photo. Start with the words a homeowner would search (new metal roof, shingle roof replacement, commercial roof, the Valley city). No hashtags, no emoji, no links.",
  },
};

export const SITE_HOST = "marvaroofing.com";

export function ruleFor(p: Platform): PlatformRule {
  return PLATFORM_RULES[p];
}

/** Rules every platform shares, for Claude's system prompt. */
export const SHARED_PLATFORM_RULES = `Platform rules that apply everywhere (breaking them gets posts hidden, removed or the account restricted):
- The text must describe the photo or video it goes with. No unrelated captions or hashtags.
- Never ask people to like, share, tag, vote, or "comment YES" to spread a post (engagement bait). The app adds the only call to action.
- No fake urgency, fake reviews, fake testimonials or made-up results.
- No ALL-CAPS sentences, no strings of emoji, no repeated hashtags.
- Every post must be new writing. Never reuse an earlier caption word for word.`;

const VALLEY =
  /\b(rio grande valley|r[ií]o grande|rgv|the valley|el valle|mcallen|edinburg|mission|pharr|san juan|alamo|weslaco|mercedes|harlingen|brownsville|san benito|donna|hidalgo|cameron county|starr county|edcouch|elsa|la joya|palmview|penitas|peñitas|alton|south padre|port isabel|raymondville|los fresnos|956)\b/i;
const EMOJI = /\p{Extended_Pictographic}/u;
const HASHTAG = /#[\p{L}\p{N}_]+/gu;
const ANY_URL = /\bhttps?:\/\/\S+|\bwww\.\S+/gi;
const PHONE = /\(?\b\d{3}\)?[-.\s]\d{3}[-.\s]\d{4}\b/;
const BAIT =
  /\b(like|share|tag|comment|vote)\b[^.!?\n]{0,25}\b(if you|if this|a friend|someone who|for (a )?chance|to win)\b|\b(dale like|comparte si|etiqueta a|comenta si)\b/i;

export interface PlatformViolation {
  rule: string;
  severity: "block" | "warn";
  message: string;
}

/**
 * Checks the final text (what Metricool will publish) against the platform's own rules.
 * `body` is the AI-written part, so bait or emoji in the app-added lines don't count twice.
 */
export function checkPlatformText(platform: Platform, text: string, body: string, title = ""): PlatformViolation[] {
  const r = PLATFORM_RULES[platform];
  const v: PlatformViolation[] = [];
  const block = (rule: string, message: string) => v.push({ rule, severity: "block", message });
  const warn = (rule: string, message: string) => v.push({ rule, severity: "warn", message });

  if (r.maxChars === 0) {
    if (text.trim()) block("no-caption", `${r.label} can't carry a caption.`);
    return v;
  }
  if (!text.trim()) block("empty", "The post has no text.");
  // TikTok counts UTF-16 units; String.length is UTF-16 too.
  if (text.length > r.maxChars)
    block("length", `Too long for ${r.label}: ${text.length} of ${r.maxChars} characters.`);
  if (body.length > r.bodyTarget.maxChars)
    warn("body-length", `Longer than Marva's target for ${r.label} (${body.length} of ${r.bodyTarget.maxChars} characters).`);

  const tags = text.match(HASHTAG) ?? [];
  if (tags.length > r.hashtags.max)
    block("hashtag-limit", `${r.label} allows at most ${r.hashtags.max} hashtags; this has ${tags.length}.`);
  else if (r.hashtags.use > 0 && tags.length !== r.hashtags.use)
    block("hashtag-count", `${r.label} needs exactly ${r.hashtags.use} hashtags, has ${tags.length}.`);
  const lower = tags.map((t) => t.toLowerCase());
  if (new Set(lower).size !== lower.length) block("hashtag-repeat", "The same hashtag appears twice.");

  const urls = text.match(ANY_URL) ?? [];
  if (r.links === "none" && urls.length) block("no-links", `${r.label} can't have links.`);
  if (r.links === "cta-last-line") {
    const lines = text.trimEnd().split("\n");
    const last = lines[lines.length - 1]!.trim();
    const lastIsSitePage = /^https:\/\/marvaroofing\.com\/[\w\-/]*(\?[\w\-=&]*)?$/.test(last);
    if (urls.length !== 1 || !lastIsSitePage)
      block(
        "gbp-learn-more",
        "Google Business posts need exactly one marvaroofing.com page link, alone on the last line (it becomes the Learn more button).",
      );
  }
  if (r.links === "plain-site")
    for (const u of urls)
      if (!/^(https?:\/\/)?(www\.)?marvaroofing\.com(\/|$)/i.test(u))
        block("outside-link", `Only marvaroofing.com links are allowed (found ${u}).`);

  if (!r.phoneInText && PHONE.test(text))
    block("no-phone", `${r.label} rejects phone numbers in the text. Customers use the profile's Call button.`);
  if (!r.emoji && EMOJI.test(text)) block("no-emoji", `${r.label} should have no emoji.`);

  // George (Dec 9): LinkedIn is for more work in the Rio Grande Valley, so every post names it.
  if (platform === "linkedin_post" && !VALLEY.test(body))
    block("valley-place", "LinkedIn posts must name the Rio Grande Valley or a Valley city (McAllen, Edinburg, Pharr, Harlingen, Brownsville...).");
  if (BAIT.test(body)) block("engagement-bait", "Asks people to like, share, tag or comment to spread the post (engagement bait).");
  const capsWords = body.match(/\b[A-ZÁÉÍÓÚÑ]{4,}\b/g) ?? [];
  if (capsWords.length >= 3) warn("all-caps", "Several words in ALL CAPS read as spam.");
  if (/(.)\1{4,}/u.test(body) || /[!?]{3,}/.test(body)) warn("gimmicky", "Repeated letters or punctuation read as spam.");

  if (r.titleMax > 0 && title) {
    if (title.length > r.titleMax) block("title-length", `Title is over ${r.titleMax} characters.`);
    if (/[<>]/.test(title)) block("title-characters", "Titles can't contain < or >.");
  }
  return v;
}

/** Media checks: kind, and video length once it is known. */
export function checkPlatformMedia(
  platform: Platform,
  media: { kind: "photo" | "video" | null; seconds?: number | null },
): PlatformViolation[] {
  const r = PLATFORM_RULES[platform];
  const v: PlatformViolation[] = [];
  if (media.kind === null) return v;
  if (r.media === "photo" && media.kind !== "photo")
    v.push({ rule: "needs-photo", severity: "block", message: `${r.label} needs a photo; videos can't be attached to it.` });
  if (r.media === "video" && media.kind !== "video")
    v.push({ rule: "needs-video", severity: "block", message: `${r.label} needs a video.` });
  if (media.kind === "video" && r.videoSeconds && media.seconds != null && media.seconds > 0) {
    const { min, max } = r.videoSeconds;
    if (media.seconds < min || media.seconds > max)
      v.push({
        rule: "video-length",
        severity: "block",
        message: `${r.label} takes videos from ${min} to ${max} seconds; this one is ${Math.round(media.seconds)}.`,
      });
  }
  return v;
}

/** Text used to spot reused captions: lower case, no hashtags, links or punctuation. */
export function captionFingerprint(text: string): string {
  return text
    .toLowerCase()
    .replace(ANY_URL, "")
    .replace(HASHTAG, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}
