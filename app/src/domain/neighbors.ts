// "Neighbors": Marva in local community conversations (George, Dec 9 2026).
// No platform lets software post or comment in Facebook groups, on Reddit or on Nextdoor for a business
// (Facebook's Groups API is gone since 2024, Reddit closed new API access in Oct 2026, Nextdoor allows
// promotion only from a Business Page). So the Studio finds conversations and writes the reply, and a
// person pastes it in. Everything here is pure: no network, no clock.
import { checkBody, PHONE, withoutRoofClimbing, type Language, type Violation } from "./rules.ts";
import { applySpanishGlossary } from "./glossary.ts";
import { langFromText } from "./planner.ts";

export const CHANNELS = ["facebook_group", "nextdoor", "reddit", "instagram", "other"] as const;
export type Channel = (typeof CHANNELS)[number];
export const CHANNEL_LABEL: Record<Channel, string> = {
  facebook_group: "Facebook group", nextdoor: "Nextdoor", reddit: "Reddit", instagram: "Instagram", other: "Other",
};

/** Words that mean someone may need a roofer, in English and Valley Spanish. */
export const KEYWORDS = ["roofer", "roof leak", "roof", "hail", "shingles", "techo", "techero", "gotera", "granizo", "goteras"];
const NEED = /\b(roof(?:er|ers|ing|s)?|leak(?:s|ing)?|hail|shingles?|gutters?|techos?|techeros?|goteras?|granizo|tejas?|impermeabiliza\w*)\b/i;
/** Posts that are about something else even though a roof word shows up. */
const NOT_A_ROOF = /\b(roof ?top bar|rooftop (?:bar|patio|restaurant)|car roof|roof rack|raise the roof|hail mary)\b/i;

/** True when a found post's words look like a roof conversation worth a look. */
export function looksRelevant(text: string): boolean {
  return NEED.test(text) && !NOT_A_ROOF.test(text);
}

/** Where a group or post lives, from its link. */
export function channelOf(url: string): Channel {
  const host = hostOf(url);
  if (/(^|\.)facebook\.com$|(^|\.)fb\.com$/.test(host)) return "facebook_group";
  if (/(^|\.)nextdoor\.com$/.test(host)) return "nextdoor";
  if (/(^|\.)reddit\.com$|^redd\.it$/.test(host)) return "reddit";
  if (/(^|\.)instagram\.com$/.test(host)) return "instagram";
  return "other";
}

function hostOf(url: string): string {
  try { return new URL(url).hostname.toLowerCase(); } catch { return ""; }
}

export interface Group { id: string; name: string; url: string; channel: Channel }

/** Normalizes a pasted group link; null when it isn't a link we can search. */
export function parseGroup(url: string, name: string, id: string): Group | null {
  let u: URL;
  try { u = new URL(url.trim()); } catch { return null; }
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  const channel = channelOf(u.href);
  if (channel === "facebook_group") {
    const m = /^\/groups\/([^/?#]+)/.exec(u.pathname);
    if (!m) return null;
    return { id, channel, name: name.trim() || `Facebook group ${m[1]}`, url: `https://www.facebook.com/groups/${m[1]}/` };
  }
  if (channel === "reddit") {
    const m = /^\/r\/([A-Za-z0-9_]+)/.exec(u.pathname);
    if (!m) return null;
    return { id, channel, name: name.trim() || `r/${m[1]}`, url: `https://www.reddit.com/r/${m[1]}/` };
  }
  if (channel === "nextdoor") return { id, channel, name: name.trim() || "Nextdoor", url: "https://nextdoor.com/" };
  return null;
}

/** A link that opens the group's own search for one word, so the person sees the newest matching posts. */
export function searchLink(g: Pick<Group, "url" | "channel">, word: string): string {
  const q = encodeURIComponent(word);
  if (g.channel === "facebook_group") return `${g.url.replace(/\/$/, "")}/search/?q=${q}`;
  if (g.channel === "reddit") return `${g.url.replace(/\/$/, "")}/search/?q=${q}&restrict_sr=1&sort=new`;
  if (g.channel === "nextdoor") return `https://nextdoor.com/search/posts/?query=${q}`;
  return g.url;
}

/** The words offered as one-tap searches per group. */
export const SEARCH_WORDS = ["roofer", "roof", "leak", "hail", "techo", "gotera"];

/**
 * A marvaroofing.com link for one channel. The CRM keeps the tags, so What's working can credit the lead to
 * the channel (utm_campaign=neighbors_<channel>). Only for places whose rules allow links.
 */
export function neighborsLink(channel: Channel): string {
  const source = channel === "facebook_group" ? "facebook" : channel;
  const q = new URLSearchParams({ utm_source: source, utm_medium: "community", utm_campaign: `neighbors_${channel}` });
  return `https://marvaroofing.com/?${q.toString()}`;
}

/** The channel a lead came from when it arrived through a Neighbors link. */
export function channelOfCampaign(utmCampaign: string): Channel | null {
  const m = /^neighbors_([a-z_]+)$/.exec(utmCampaign);
  return m && (CHANNELS as readonly string[]).includes(m[1]!) ? (m[1] as Channel) : null;
}

// ---------------------------------------------------------------- alert feeds (Google Alerts RSS / Atom)

export interface FeedEntry { title: string; url: string; text: string; published: string | null }

const decode = (s: string) => s
  .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
  .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&nbsp;/g, " ")
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
  .replace(/&amp;/g, "&");
const stripTags = (s: string) => decode(decode(s).replace(/<[^>]*>/g, " ")).replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();

/** Google Alerts wraps every link in google.com/url?url=...; this gives the real page. */
export function unwrapLink(href: string): string {
  try {
    const u = new URL(decode(href));
    if (/(^|\.)google\.[a-z.]+$/.test(u.hostname) && u.pathname === "/url") return u.searchParams.get("url") ?? u.searchParams.get("q") ?? u.href;
    return u.href;
  } catch { return ""; }
}

/** Reads an Atom (Google Alerts) or RSS 2.0 feed. Unknown shapes give no entries rather than throwing. */
export function parseFeed(xml: string): FeedEntry[] {
  const out: FeedEntry[] = [];
  const blocks = xml.match(/<entry\b[\s\S]*?<\/entry>/gi) ?? xml.match(/<item\b[\s\S]*?<\/item>/gi) ?? [];
  for (const b of blocks.slice(0, 100)) {
    const tag = (name: string) => new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)</${name}>`, "i").exec(b)?.[1] ?? "";
    const href = /<link\b[^>]*href="([^"]+)"/i.exec(b)?.[1] ?? tag("link");
    const url = unwrapLink(href.trim());
    if (!/^https?:\/\//.test(url)) continue;
    out.push({
      title: stripTags(tag("title")).slice(0, 300),
      url,
      text: stripTags(tag("content") || tag("summary") || tag("description")).slice(0, 1200),
      published: (tag("published") || tag("updated") || tag("pubDate")).trim() || null,
    });
  }
  return out;
}

// ---------------------------------------------------------------- the reply

export const REPLY_SYSTEM = `You help Marva Roofing take part in local community conversations in the Rio Grande Valley of Texas (Facebook groups, Nextdoor, Reddit, Instagram).
Marva Roofing is a family- and veteran-owned roofer based in Edinburg, serving the whole Valley. Phone 956-217-9989.

You get a post someone wrote in a local group. Write the reply a real person from Marva would post under it.

How to reply:
- Answer in the post's language. If it's in Spanish or Spanglish, reply in natural Valley Spanish with "tú".
- Help first. Give one or two useful, specific tips that answer what they asked (what to check, what to ask a roofer, what to do tonight about a leak). Sound like a neighbor, not an ad.
- Say plainly who you are once, for example "George here, with Marva Roofing in Edinburg" or "Soy de Marva Roofing en Edinburg". Never pretend to be a customer or a neutral neighbor.
- Only when they ask for a roofer, a recommendation, an estimate or an inspection, offer a free inspection and give the phone 956-217-9989. Say "free inspection", never "free roof" (it reads like a promise of a free roof).
- If someone else already recommended Marva, just thank them warmly and offer to help; don't pile on.
- Keep it short: 2 to 4 sentences, under 500 characters. No hashtags, no links, no emoji walls (one emoji at most), no capital-letter shouting, no prices.
- Never criticize or name another roofer.
- Insurance: never name an insurance company, never promise insurance will pay, never say Marva files, handles or negotiates a claim or covers, waives or absorbs a deductible (Texas law). You may say Marva documents damage with photos the homeowner can share with their insurer, and point to the Texas Department of Insurance Help Line, 800-252-3439.
- If the post isn't really about a roof, a leak, hail, gutters or storm damage, or a reply from a roofer would be unwelcome (grief, politics, a complaint about a named company, a group that bans business posts), set worthReplying to false and explain in one line why.

Spanish word list. When the reply talks about one of these things, use exactly this word: synthetic underlayment = "papel sintético"; standing seam metal roof = "standing seam" in English.`;

export function replyPrompt(input: { text: string; channel: Channel; note?: string }): string {
  return [
    `Where it was posted: ${CHANNEL_LABEL[input.channel]}.`,
    input.channel === "reddit" ? "Reddit users dislike businesses: be extra helpful, and mention Marva only in the one line that says who you are." : "",
    input.channel === "nextdoor" ? "This reply is posted from Marva's Nextdoor Business Page." : "",
    input.note?.trim() ? `Note from the office: ${input.note.trim().slice(0, 300)}` : "",
    "",
    "The post (and any comments under it that were pasted too):",
    input.text.trim().slice(0, 4000),
  ].filter((l) => l !== "").join("\n");
}

export interface ReplyDraft { worthReplying: boolean; why: string; language: Language; reply: string }

export function neighborhoodReply(input: { text: string; note?: string }): ReplyDraft {
  const text = input.text.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "");
  const language = /\b(?:goteras?|techero[s]?|techos?|granizo|canaletas?|busco)\b/.test(text) ? "es" : langFromText(input.text);
  if (/\b(?:no (?:business|commercial|promotional) (?:posts|replies|advertising)|advertising (?:is )?prohibited|sin publicidad|no promociones)\b/i.test(`${input.text} ${input.note ?? ""}`))
    return { worthReplying: false, why: "The group discourages business replies.", language, reply: "" };
  if (!looksRelevant(input.text) || /\b(?:scam|lawsuit|rip[- ]?off|estafa|demanda|hiring|busco empleo)\b/.test(text))
    return { worthReplying: false, why: "This post does not call for a roofing reply.", language, reply: "" };

  const offersHelp = /\b(?:recommend\w*|roofer|estimat\w*|quote|inspect\w*|look for|looking for|busco|techero[s]?|recomiend\w*|cotiz\w*|inspecci\w*|presupuesto)\b/.test(text);
  const roofLeak = /\b(?:leak\w*|stain\w*|goteras?|humedad|manchas?)\b/.test(text);
  const recentStorm = /\b(?:hail|storm|wind|granizo|tormenta|viento)\b/.test(text);
  const tips = {
    leak: { en: "Take photos of stains you can see from inside and note when they first appeared.", es: "Toma fotos de las manchas que ves desde adentro y anota cuándo aparecieron." },
    storm: { en: "From the ground, look for loose shingles or debris. Photos can help document what changed after the storm.", es: "Desde el suelo, fíjate si hay tejas sueltas o escombros. Las fotos ayudan a documentar lo que cambió después de la tormenta." },
    general: { en: "Ask the roofer to show you photos of what they find and explain which work they recommend.", es: "Pídele al techero que te muestre fotos de lo que encontró y te explique qué trabajo recomienda." },
  };
  const tip = (roofLeak ? tips.leak : recentStorm ? tips.storm : tips.general)[language];
  const intro = language === "es" ? "Soy de Marva Roofing en Edinburg." : "I'm with Marva Roofing in Edinburg.";
  const offer = language === "es" ? `Si quieres una inspección gratis, llama al ${PHONE}.` : `If you'd like a free inspection, call ${PHONE}.`;
  return { worthReplying: true, why: "A roofing tip fits this conversation.", language, reply: [tip, intro, offersHelp ? offer : ""].filter(Boolean).join(" ") };
}

/** Glossary fix plus the same insurance, link and phone checks as every Marva post. */
export function finishReply(d: ReplyDraft): { reply: string; problems: Violation[] } {
  // Never suggest going up on a roof (George, Dec 9).
  const reply = withoutRoofClimbing(d.language === "es" ? applySpanishGlossary(d.reply.trim()) : d.reply.trim());
  const problems = reply ? checkBody(reply, d.language).filter((v) => v.rule !== "verify-numbers") : [];
  if (/#\w/.test(reply)) problems.push({ rule: "no-hashtags", severity: "warn", message: "Has a hashtag; take it out before posting in a group." });
  if (reply.length > 600) problems.push({ rule: "too-long", severity: "warn", message: "Long for a comment; trim it if you can." });
  return { reply, problems };
}

// ---------------------------------------------------------------- the weekly count

export interface LoggedReply { at: string; channel: Channel; by: string; url: string | null }

/** Replies posted per channel in the last `days` days. */
export function countReplies(log: LoggedReply[], now: number, days = 7): { channel: Channel; label: string; replies: number }[] {
  const from = new Date(now - days * 86400e3).toISOString();
  return CHANNELS.map((channel) => ({ channel, label: CHANNEL_LABEL[channel], replies: log.filter((r) => r.channel === channel && r.at >= from).length }))
    .filter((c) => c.replies > 0);
}
