// Leads from Marva CRM. The CRM sends a signed `lead.created` event for every new contact that has a
// lead source (website booking, chat, AI receptionist, Facebook / Google lead sync, office intake). The
// event carries no names, phones or emails: only the source, the intake channel and, for website
// bookings, the tracking tags of the link the visitor clicked. Studio links carry
// utm_source=<platform>&utm_campaign=studio_<roof system>, so a lead can be credited to a platform and a topic.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { TOPICS, TOPIC_LABEL, type Topic } from "./planner.ts";
import { CHANNEL_LABEL, channelOfCampaign } from "./neighbors.ts";

export interface Lead {
  /** CRM event id (dedupes retries). */
  id: string;
  at: string;
  customerId: string;
  /** CRM lead source code, e.g. instagram, tiktok, website, ai_receptionist. */
  source: string;
  sourceLabel: string;
  /** CRM intake channel: website, chat, phone, office, other, or "". */
  channel: string;
  utmSource: string;
  utmMedium: string;
  utmCampaign: string;
  /** Studio post confirmed from the tracking campaign. Older leads may have only a topic. */
  postId?: string | null;
}

/** Same signature as the CRM's lib/events.mjs signEvent. */
export function signCrmEvent(secret: string, id: string, type: string, time: string, nonce: string, body: string | Buffer): string {
  const sha = createHash("sha256").update(body).digest("hex");
  return createHmac("sha256", secret).update([id, type, time, nonce, sha].join("\n")).digest("hex");
}

export class CrmEventError extends Error {}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const str = (v: unknown, n = 120) => (typeof v === "string" ? v.replace(/[\u0000-\u001f]/g, " ").trim().slice(0, n) : "");

/** Checks headers and signature like the CRM's verifyEvent (5 minutes clock skew). Returns the parsed event. */
export function verifyCrmEvent(headers: Record<string, unknown>, body: string, secret: string, now = Date.now()): { id: string; type: string; occurredAt: string; data: Record<string, unknown> } {
  const h = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), Array.isArray(v) ? String(v[0]) : String(v ?? "")]));
  const id = h["x-marva-event-id"], type = h["x-marva-event-type"], time = h["x-marva-event-time"], nonce = h["x-marva-event-nonce"], mac = h["x-marva-event-signature"];
  if (!UUID.test(id ?? "") || !/^[a-z]+\.[a-z_]+$/.test(type ?? "") || !/^\d{13}$/.test(time ?? "") || Math.abs(now - Number(time)) > 300_000 ||
    !/^[a-f0-9]{48}$/.test(nonce ?? "") || !/^[a-f0-9]{64}$/.test(mac ?? ""))
    throw new CrmEventError("Event signature headers are invalid or expired.");
  const expected = signCrmEvent(secret, id!, type!, time!, nonce!, body);
  if (!timingSafeEqual(Buffer.from(mac!, "hex"), Buffer.from(expected, "hex"))) throw new CrmEventError("Event signature does not match.");
  let event: any;
  try { event = JSON.parse(body); } catch { throw new CrmEventError("Event body is not JSON."); }
  if (event?.id !== id || event?.type !== type) throw new CrmEventError("Event body does not match its headers.");
  return { id: id!, type: type!, occurredAt: str(event.occurredAt, 40) || new Date(now).toISOString(), data: event.data && typeof event.data === "object" ? event.data : {} };
}

export function leadFromEvent(e: { id: string; occurredAt: string; data: Record<string, unknown> }): Lead | null {
  const d = e.data;
  const source = str(d.leadSource, 60).toLowerCase();
  if (!source) return null;
  return {
    id: e.id, at: e.occurredAt, customerId: str(d.customerId, 40), source, sourceLabel: str(d.leadSourceLabel) || source,
    channel: str(d.channel, 40), utmSource: str(d.utmSource, 60).toLowerCase(), utmMedium: str(d.utmMedium, 60).toLowerCase(), utmCampaign: str(d.utmCampaign, 120).toLowerCase(),
  };
}

/** The social platforms the Studio posts to, by CRM lead source code. */
export const SOCIAL_SOURCES: Record<string, string> = {
  instagram: "Instagram", facebook: "Facebook", tiktok: "TikTok", youtube: "YouTube", linkedin: "LinkedIn", google_business_profile: "Google Business",
};

// The CRM already relays utmCampaign. A new reel campaign carries its post id in that same field.
function studioCampaign(value: string): { topic: Topic | null; postId: string | null } {
  const match = /^studio_([a-z_]+?)(?:_reel_([0-9a-f-]{36}))?$/.exec(value);
  const name = match?.[1];
  const topic = (TOPICS as readonly string[]).includes(name ?? "") ? name as Topic : null;
  const id = match?.[2];
  return {
    topic,
    postId: (topic || name === "other") && id && UUID.test(id) ? id.toLowerCase() : null,
  };
}

export function topicOfLead(l: Lead): Topic | null {
  return studioCampaign(l.utmCampaign).topic;
}

export const reelPostOfCampaign = (campaign: string) => studioCampaign(campaign).postId;

export interface LeadSummary {
  days: number;
  total: number;
  /** Leads from the platforms the Studio posts to. */
  social: number;
  bySource: { label: string; leads: number; social: boolean }[];
  byTopic: { label: string; leads: number }[];
  recent: { at: string; source: string; topic: string | null; channel: string }[];
  connected: boolean;
  lastAt: string | null;
}

export function summarizeLeads(leads: Lead[], now: number, days: number, connected: boolean): LeadSummary {
  const from = new Date(now - days * 86400e3).toISOString();
  const xs = leads.filter((l) => l.at >= from).sort((a, b) => b.at.localeCompare(a.at));
  const count = (key: (l: Lead) => string | null) => {
    const m = new Map<string, number>();
    for (const l of xs) { const k = key(l); if (k) m.set(k, (m.get(k) ?? 0) + 1); }
    return [...m.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  };
  // A reply link from the Neighbors page (utm_campaign=neighbors_<channel>) is credited to that community channel.
  const labelOf = (l: Lead) => { const c = channelOfCampaign(l.utmCampaign); return c ? `${CHANNEL_LABEL[c]} (Neighbors)` : SOCIAL_SOURCES[l.source] ?? l.sourceLabel; };
  const socialLabels = new Set(Object.values(SOCIAL_SOURCES));
  return {
    days, total: xs.length, social: xs.filter((l) => l.source in SOCIAL_SOURCES).length,
    bySource: count(labelOf).map(([label, leads]) => ({ label, leads, social: socialLabels.has(label) })),
    byTopic: count((l) => { const t = topicOfLead(l); return t ? TOPIC_LABEL[t] : null; }).map(([label, leads]) => ({ label, leads })),
    recent: xs.slice(0, 10).map((l) => { const t = topicOfLead(l); return { at: l.at, source: labelOf(l), topic: t ? TOPIC_LABEL[t] : null, channel: l.channel }; }),
    connected, lastAt: leads.length ? leads.map((l) => l.at).sort().at(-1)! : null,
  };
}

/** One lead counts as much as this many "typical posts" of views when Autopilot ranks roof systems. */
export const LEAD_WEIGHT = 1;

/**
 * Autopilot ranks roof systems by results score (1 = a typical post's views). Leads matter more than views:
 * each lead credited to a system adds LEAD_WEIGHT. A system with leads but too few posts for a views score
 * still enters, starting from a typical score of 1.
 */
export function withLeads(scores: Partial<Record<Topic, number>> | null, leadsByTopic: Partial<Record<Topic, number>>): Partial<Record<Topic, number>> | null {
  const topics = new Set<Topic>([...Object.keys(scores ?? {}), ...Object.keys(leadsByTopic)] as Topic[]);
  const out: Partial<Record<Topic, number>> = {};
  for (const t of topics) out[t] = (scores?.[t] ?? 1) + LEAD_WEIGHT * (leadsByTopic[t] ?? 0);
  return Object.keys(out).length >= 2 ? out : scores;
}

export function leadsByTopic(leads: Lead[], now: number, days: number): Partial<Record<Topic, number>> {
  const from = new Date(now - days * 86400e3).toISOString();
  const out: Partial<Record<Topic, number>> = {};
  for (const l of leads) {
    const t = l.at >= from ? topicOfLead(l) : null;
    if (t) out[t] = (out[t] ?? 0) + 1;
  }
  return out;
}

/** Tracking tags for a Studio link: the platform, roof system, and, where possible, the reel. */
export const STUDIO_UTM_SOURCE: Record<string, string> = {
  facebook: "facebook", instagram: "instagram", tiktok: "tiktok", youtube: "youtube", linkedin: "linkedin", gbp: "google", pinterest: "pinterest",
};
export function studioUtm(network: keyof typeof STUDIO_UTM_SOURCE, topic: Topic | null, postId?: string | null): string {
  const medium = network === "gbp" ? "organic" : "social";
  const reel = postId && UUID.test(postId) ? `_reel_${postId.toLowerCase()}` : "";
  const q = new URLSearchParams({ utm_source: STUDIO_UTM_SOURCE[network]!, utm_medium: medium, utm_campaign: `studio_${topic ?? "other"}${reel}` });
  return `?${q.toString()}`;
}

/** A marvaroofing.com link that tells Marva CRM which platform and roof system sent the visitor (George, Dec 9). */
export function studioLink(network: keyof typeof STUDIO_UTM_SOURCE, topic: Topic | null, postId?: string | null): string {
  return `https://marvaroofing.com/${studioUtm(network, topic, postId)}`;
}
