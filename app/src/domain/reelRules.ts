// Reel settings and the saved brand guide. The Studio checks every new post
// against the built-in posting rules in rules.ts.
import { z } from "zod";

export const ReelRulesSchema = z.object({
  /** Longest reel, in seconds. */
  maxSeconds: z.number().int().min(10).max(90),
  /** Longest piece taken from each video, in seconds. */
  clipSeconds: z.number().min(2).max(20),
  /** How long each photo stays on screen, in seconds. */
  photoSeconds: z.number().min(1).max(8),
  /** How long the opening hook caption stays up, in seconds. */
  hookSeconds: z.number().min(1).max(8),
  /** Show the closing call to action on the video. */
  showCta: z.boolean(),
  ctaEn: z.string().trim().min(3).max(60),
  ctaEs: z.string().trim().min(3).max(60),
  /** The saved brand guide for caption review. */
  writingGuide: z.string().max(8000),
});
export type ReelRules = z.infer<typeof ReelRulesSchema>;

export const DEFAULT_REEL_RULES: ReelRules = {
  maxSeconds: 45,
  clipSeconds: 8,
  photoSeconds: 3,
  hookSeconds: 4,
  showCta: true,
  ctaEn: "Call us for a free inspection",
  ctaEs: "Llámanos para una inspección gratis",
  // Marva Post Studio's posting rules, copied as they were (Dec 2026). One rule per line.
  writingGuide: "Every post goes out as a pair: English first, then Spanish 30 minutes later on the same day. Spanish is its own post, never mixed into the English one.\nSpanish posts use \"tú\" (Llama, Pide, Comenta).\nKeep it short and educational: 2 to 4 sentences that teach one thing and end with what the homeowner should ask or check. No hard sell, no scare tactics.\nSign off with: Marva Roofing — The Valley's Trusted Roofer (straight apostrophe), then \"Call 956-217-9989 | marvaroofing.com\" or \"Llama al 956-217-9989 | marvaroofing.com\".\nUse exactly 4 hashtags: #MarvaRoofing, one topic tag (English or Spanish), #RGV, #McAllen.\nGoogle Business posts end with the link to the marvaroofing.com page that matches the post, on its own last line. Google hides it and shows a Learn more button. No other links in the text.\nEvery Google Business post needs two things before it can go out: (1) a real job photo that matches the post, picked from the Google Drive job photos (or the website as a backup), checked to confirm it's related to the post and shows no faces, house numbers, addresses, license plates or documents; and (2) a link to the marvaroofing.com page that supports the post, which becomes the Learn more button.\nVideos have one call to action, always the same words: \"Call us for a free inspection\" / \"Llámanos para una inspección gratis\". Never ask viewers to comment a word in the video. Answer every ROOF or TECHO comment within a few hours.\nOpen on a strong first image. Use the recorded brand intro and a short on-screen hook.\nNever name insurance companies, and never promise insurance will pay. The insurer decides coverage.\nTexas law (Insurance Code 4102.163; Business & Commerce Code 27.02): never say we file, handle or negotiate a claim, speak for the homeowner with the insurer, or waive, cover or absorb a deductible. Say instead that we document damage with photos the homeowner can share with their insurance company.\nWhen sharing insurance tips, quote the Texas Department of Insurance (\"TDI says…\") and point people to the TDI Help Line, 800-252-3439. Don't give legal or coverage advice of our own.\nNever show a customer's face, house number or address without their written permission.\nNever use made-up numbers. Use only readings you actually measured, or facts from the day's researched topic with its source.\nMention we're family- and veteran-owned, based in Edinburg and serving the Valley, when it fits. We show homeowners photos of what we find before they decide.\nStart from the day's researched topics when you can: industry trends, Valley competitors (never named), Valley weather and TDI guidance.\nFacebook post: 2 to 4 short sentences, helpful and educational. End with what a homeowner should ask or check.\nGoogle Business post: 2 to 3 plain sentences, search-friendly, may name Valley cities. No links, no emoji.\nReel caption: 1 to 2 punchy sentences for a short video caption.\nSpanish is written fresh in natural Valley Spanish, not a word-for-word translation.",
};

export const REEL_RULES_KEY = "reel_rules";

const OLD_CTA = {
  en: "Comment ROOF for a free inspection",
  es: "Comenta TECHO para una inspección gratis",
  guide: 'Videos have one call to action, always the same words: "Comment ROOF" / "Comenta TECHO".',
};
const NEW_CTA_GUIDE =
  'Videos have one call to action, always the same words: "Call us for a free inspection" / "Llámanos para una inspección gratis". Never ask viewers to comment a word in the video.';

/** Stored rules, with anything missing or invalid falling back to the defaults. */
export function readReelRules(stored: unknown): ReelRules {
  const parsed = ReelRulesSchema.partial().safeParse(stored ?? {});
  const rules = { ...DEFAULT_REEL_RULES, ...(parsed.success ? parsed.data : {}) };
  // Saved before the video's call to action changed: the old built-in words become the new ones.
  if (rules.ctaEn === OLD_CTA.en) rules.ctaEn = DEFAULT_REEL_RULES.ctaEn;
  if (rules.ctaEs === OLD_CTA.es) rules.ctaEs = DEFAULT_REEL_RULES.ctaEs;
  rules.writingGuide = rules.writingGuide.replace(OLD_CTA.guide, NEW_CTA_GUIDE);
  return rules;
}
