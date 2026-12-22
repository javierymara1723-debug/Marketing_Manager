// LinkedIn company page plan (George approved Dec 9 2026; plan doc
// https://claude.ai/artifact/9xzCRXJN9K9Y3os2nr5GAX). Four posts a week at 11 AM Central, sent to
// Metricool automatically like Autopilot ("Automatic, like Autopilot", George's card, Dec 9):
//   Tuesday   commercial job proof   (English)  -> facility and property managers
//   Wednesday commercial roof tip    (English)
//   Thursday  sales hiring           (English one week, Spanish the next)
//   Friday    customer care          (English)
//   Monday    sales hiring, extra, during the recruiting campaign (until HIRING_CAMPAIGN_END)
// Outreach to people (invites, messages, comments) is NOT automated: LinkedIn bans tools for that.
// Pure functions only; app/src/linkedin.ts runs it.
import type { Language } from "./rules.ts";
import type { Topic } from "./planner.ts";

export const LINKEDIN_KEY = "linkedin";
export const LINKEDIN_DAYS_KEY = "linkedin_days";
/** Metricool's best time for Marva's LinkedIn page (peak at 11 AM Central, Tue to Fri). */
export const LINKEDIN_SLOT = "11:00";

export type Pillar = "proof" | "tip" | "hiring" | "care";

export const PILLAR_LABEL: Record<Pillar, string> = {
  proof: "Commercial job",
  tip: "Facility manager tip",
  hiring: "Hiring sales reps",
  care: "Customer care",
};

/** Day of week (0 = Sunday) -> what that day's post is about. Other days have no LinkedIn post. */
const BY_WEEKDAY: Partial<Record<number, Pillar>> = { 2: "proof", 3: "tip", 4: "hiring", 5: "care" };

export function weekday(day: string): number {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

/**
 * Sales recruiting campaign (George, Dec 16 2026: "we hire/train/support ... for a successful sales
 * career"): an extra hiring post every Monday until this day.
 */
export const HIRING_CAMPAIGN_END = "2027-01-15";

export function pillarFor(day: string): Pillar | null {
  if (weekday(day) === 1 && day <= HIRING_CAMPAIGN_END) return "hiring";
  return BY_WEEKDAY[weekday(day)] ?? null;
}

/** ISO week number, so hiring posts switch language every week. */
export function isoWeek(day: string): number {
  const [y, m, d] = day.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d));
  const dow = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - dow);
  const start = Date.UTC(t.getUTCFullYear(), 0, 1);
  return Math.ceil(((t.getTime() - start) / 86400e3 + 1) / 7);
}

/** Business readers on LinkedIn read in English; hiring posts alternate so Spanish speakers see them too. */
export function languageFor(day: string, pillar: Pillar): Language {
  if (pillar !== "hiring") return "en";
  // Monday campaign posts take the other language than that week's Thursday, so both go out each week.
  const es = isoWeek(day) % 2 === 0;
  return (weekday(day) === 1 ? !es : es) ? "es" : "en";
}

/**
 * The topic tag that tells composePost which ask and hashtags a LinkedIn post gets. The writer's own
 * tag is kept for the two commercial days.
 */
export const PILLAR_TAG: Record<"hiring" | "care", Record<Language, string>> = {
  hiring: { en: "Hiring", es: "Empleo" },
  care: { en: "CustomerService", es: "ServicioAlCliente" },
};

export function pillarOfTag(topicTag: string): "hiring" | "care" | null {
  const t = topicTag.replace(/^#/, "").toLowerCase();
  if (t === "hiring" || t === "empleo") return "hiring";
  if (t === "customerservice" || t === "servicioalcliente") return "care";
  return null;
}

/** What the writer is told to do, on top of the LinkedIn platform rules. */
export function angleFor(pillar: Pillar): string {
  switch (pillar) {
    case "proof":
      return "LinkedIn, commercial job proof for property managers, facility managers and building owners: say plainly what commercial roof work the photo shows and why it matters to someone who runs a building (leaks, downtime, budget). Only what the photo shows; no customer names, addresses, prices or made-up results.";
    case "tip":
      return "LinkedIn, one practical tip for facility managers about the kind of commercial roof in the photo (drains and scuppers, ponding water, seams, penetrations, coatings, maintenance before storm season). Teach one thing they can notice from the ground or from inside the building (never on the roof), and say a roofer should check the rest.";
    case "hiring":
      return "LinkedIn, recruiting roofing sales reps in the Rio Grande Valley. The main message (George's words, Dec 22): Marva brings you on, trains and supports you for a successful sales career (Spanish: te sumamos al equipo, te entrenamos y te apoyamos para una carrera exitosa en ventas); say it in the first two lines. Sales reps are independent 1099 contractors: never say hire, hiring, employee, employment or job (Spanish: contratar, contratando, empleado, empleo); say join our sales team or work with Marva (únete a nuestro equipo de ventas, trabaja con Marva). Use the photo as the setting (the crew, a job, a roof). Say who fits: honest, shows up, likes helping people make a big decision; no roofing experience needed, Marva trains on roof systems, inspections and photo reports; bilingual is a plus. The job pays commission (George, Dec 16) and covers the whole Rio Grande Valley; you may say it is commission-based, but never give amounts, ranges, benefits or any other numbers. Don't say how to apply; the app adds it.";
    case "care":
      return "LinkedIn, how Marva takes care of customers, using what the photo shows (a clean finished job, the crew at work, a detail done right). Mention that every customer gets photos of what Marva found and fixed. Don't claim any practice the photo doesn't show, and no customer names or addresses.";
  }
}

/** Planner topic, so the posting plan treats the post like the rest. */
export function topicFor(pillar: Pillar, roofSystem: string | null): Topic {
  if (pillar === "proof" || pillar === "tip") return roofSystem === "tpo" ? "tpo" : roofSystem === "metal" ? "metal" : "flat";
  return "tips";
}

const COMMERCIAL = /\b(commercial|warehouse|parapet|tpo|modified bitumen|mod[- ]?bit|flat roof|low[- ]slope|membrane|scupper|rooftop unit|ponding|plaza|retail|church|school)\b/i;
/** Homeowner roofs: a shingle house is never a commercial-day photo, whatever else the description says. */
const RESIDENTIAL = /\b(shingles?|house|home|homes|residential|drip edge|tiles?|driveway|garage)\b/i;
const PEOPLE = /\b(crew|worker|workers|roofer|roofers|installer|installers|team|technician|person|people|man|men)\b/i;

export interface LinkedInMedia {
  id: string;
  kind: "photo" | "video";
  roofSystem: string | null;
  description: string | null;
  score: number | null;
}

export function isCommercial(m: LinkedInMedia): boolean {
  if (m.roofSystem === "flat" || m.roofSystem === "tpo") return true;
  if (m.roofSystem === "shingles" || m.roofSystem === "tile" || RESIDENTIAL.test(m.description ?? "")) return false;
  return COMMERCIAL.test(m.description ?? "");
}

/**
 * The photo for a day's post. `fresh` are photos not used anywhere yet (picked first), `all` every
 * good photo; `usedOnLinkedIn` never repeat. Commercial days need a commercial roof; hiring prefers
 * people at work; customer care takes any good roof photo.
 */
export function pickMedia(pillar: Pillar, fresh: LinkedInMedia[], all: LinkedInMedia[], usedOnLinkedIn: Set<string>): LinkedInMedia | null {
  const fits = (m: LinkedInMedia) => {
    if (m.kind !== "photo" || usedOnLinkedIn.has(m.id) || !m.description) return false;
    if (pillar === "proof" || pillar === "tip") return isCommercial(m);
    return true;
  };
  const best = (list: LinkedInMedia[]) => {
    const ok = list.filter(fits);
    if (pillar === "hiring") ok.sort((a, b) => Number(PEOPLE.test(b.description ?? "")) - Number(PEOPLE.test(a.description ?? "")) || (b.score ?? 0) - (a.score ?? 0));
    else ok.sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
    return ok[0] ?? null;
  };
  const freshIds = new Set(fresh.map((m) => m.id));
  return best(fresh) ?? best(all.filter((m) => !freshIds.has(m.id)));
}

export interface LinkedInSettings {
  on: boolean;
  changedBy: string | null;
  changedAt: string | null;
}

/** On by default: George chose automatic LinkedIn posts on Dec 9 2026. */
export function readLinkedInSettings(v: unknown): LinkedInSettings {
  const o = (v && typeof v === "object" ? v : {}) as Partial<LinkedInSettings>;
  return {
    on: o.on !== false,
    changedBy: typeof o.changedBy === "string" ? o.changedBy : null,
    changedAt: typeof o.changedAt === "string" ? o.changedAt : null,
  };
}

export interface LinkedInDay {
  day: string;
  pillar: Pillar;
  language: Language;
  mediaId: string | null;
  postId: string | null;
  at: string;
  state: "making" | "sent" | "held";
  notes: string[];
  startedAt: string;
}
