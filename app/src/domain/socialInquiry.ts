// Comments on Marva's own posts that ask for a quote, an inspection or a call become Marva CRM leads
// (George, Dec 9 2026: "let add it"). Pure helpers: the cheap first filter, the Claude prompt, the payload
// the CRM accepts (POST /api/integrations/social/inquiry) and the subscriber signature it checks.
import { createHash, createHmac } from "node:crypto";
import { z } from "zod";
import { topicFromText, type Topic } from "./planner.ts";

export const CRM_INQUIRY_URL = "https://crm.marvaroofing.com/api/integrations/social/inquiry";

export interface SocialComment {
  id: string;
  platform: "youtube";
  author: string;
  authorUrl: string;
  authorChannelId: string;
  text: string;
  postId: string;
  postUrl: string;
  postTitle: string;
  publishedAt: string;
}

/**
 * Cheap first pass so Claude only sees comments that might be asking for work. Errs on the side of letting
 * comments through: Claude makes the real call.
 */
const WORK_WORDS = [
  /\bhow much\b/, /\bprice|pricing|cost|quote|estimate|bid\b/, /\binspect/, /\bcome (out|look|by|see)/, /\bcall me|text me|dm me|contact me|reach me/,
  /\b(phone|number)\b/, /\bdo you (do|work|service|install|go)/, /\bneed (a|my|new|help)/, /\bleak/, /\breplace|repair|fix\b/, /\bfinanc|insurance|claim\b/,
  /cu[aá]nto|precio|cuesta|cotiza|presupuesto|estimado|inspecci|ll[aá]m(e|eme|enme)|n[uú]mero|tel[eé]fono|necesito|goter|repar|arregl|cambiar (el|mi) techo|seguro|aseguranza|trabajan en|vienen a/,
];
export function mightAskForWork(text: string): boolean {
  const t = text.toLowerCase();
  return t.length >= 6 && WORK_WORDS.some((w) => w.test(t));
}

export const INQUIRY_SYSTEM = `You sort comments left on Marva Roofing's own social posts (a roofing company in the Rio Grande Valley, Texas).
Decide whether the commenter is asking Marva for work: a price or quote, an inspection, an estimate, a call back, whether Marva serves their town, help with a leak or storm damage on their own property, or financing/insurance help for their own roof.
Answer no for: praise, jokes, questions about the video itself, general roofing trivia, other contractors or suppliers advertising, job seekers, spam, and complaints that are not about getting work done.
Comments may be in English or Spanish. Keep "reason" to one short plain sentence. language is "es" if the comment is in Spanish, otherwise "en".`;

export const InquiryVerdict = z.object({
  asksForWork: z.boolean(),
  reason: z.string(),
  language: z.enum(["en", "es"]),
});
export type InquiryVerdict = z.infer<typeof InquiryVerdict>;

export function inquiryPrompt(c: SocialComment): string {
  return `Post title: ${c.postTitle.slice(0, 200)}\nComment by ${c.author.slice(0, 80)}:\n"""${c.text.slice(0, 1500)}"""`;
}

export interface InquiryPayload {
  requestId: string; platform: string; kind: "comment"; name: string; handle: string; profileUrl: string; text: string;
  postUrl: string; postTitle: string; topic: string; language: "en" | "es"; reason: string; commentedAt: string;
}
export function inquiryPayload(c: SocialComment, v: InquiryVerdict): InquiryPayload {
  const topic: Topic | null = topicFromText(c.postTitle);
  const handle = /\/(@[^/?#]+)/.exec(c.authorUrl)?.[1] ?? "";
  const at = new Date(c.publishedAt);
  return {
    requestId: `${c.platform === "youtube" ? "yt" : c.platform}:${c.id}`.slice(0, 160),
    platform: c.platform, kind: "comment",
    name: c.author.replace(/^@/, "").slice(0, 120) || handle.slice(0, 120),
    handle: handle.slice(0, 120),
    profileUrl: /^https:\/\/(www\.)?youtube\.com\//.test(c.authorUrl) ? c.authorUrl.slice(0, 500) : "",
    text: c.text.slice(0, 3000), postUrl: c.postUrl.slice(0, 500), postTitle: c.postTitle.slice(0, 200),
    topic: topic ?? "", language: v.language, reason: v.reason.slice(0, 300),
    commentedAt: Number.isNaN(at.getTime()) ? "" : at.toISOString(),
  };
}

/** Headers for a request the CRM checks with verifySubscriberRequest: HMAC over [id, time, nonce, sha256(body)]. */
export function signCrmRequest(subscriberId: string, secret: string, body: string, time: string, nonce: string): Record<string, string> {
  const sha = createHash("sha256").update(body).digest("hex");
  return {
    "content-type": "application/json",
    "x-marva-subscriber": subscriberId,
    "x-marva-time": time,
    "x-marva-nonce": nonce,
    "x-marva-signature": createHmac("sha256", secret).update([subscriberId, time, nonce, sha].join("\n")).digest("hex"),
  };
}
