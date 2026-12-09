// Storm days (George, Dec 9 2026: "Also auto-post on our pages"). When the National Weather Service warns
// of hail or high wind in the Valley's four counties, Autopilot posts a calm "free storm check" on our own
// pages after the storm has passed, and the Neighbors page offers a post for local groups.
// Pure: reading the alerts and the clock happens in the services.
import { addDays, dayOf, zonedTime } from "./planner.ts";

/** NWS county zones: Hidalgo, Cameron, Willacy, Starr (Texas). */
export const STORM_ZONES = { TXC215: "Hidalgo", TXC061: "Cameron", TXC489: "Willacy", TXC427: "Starr" } as const;
export const NWS_ALERTS_URL = `https://api.weather.gov/alerts/active?zone=${Object.keys(STORM_ZONES).join(",")}`;
export const STORM_KEY = "storm_alerts";
/** One storm post per this many hours, however many warnings come in. */
export const STORM_GAP_HOURS = 72;
/** Posting waits this long after the warning ends. */
export const AFTER_STORM_HOURS = 2;
/** Storm posts go out between these hours, Central. */
export const STORM_FIRST = "08:30";
export const STORM_LAST = "18:30";
/** Hail this big (inches) or gusts this strong (mph) on a severe thunderstorm warning count. */
export const MIN_HAIL_INCHES = 1;
export const MIN_WIND_MPH = 60;

export interface Storm {
  id: string;
  event: string;
  counties: string[];
  hailInches: number | null;
  windMph: number | null;
  onset: string;
  ends: string;
  headline: string;
}

const ALWAYS = new Set(["Tornado Warning", "Hurricane Warning", "Tropical Storm Warning", "High Wind Warning", "Extreme Wind Warning"]);

const num = (v: unknown): number | null => {
  const s = Array.isArray(v) ? String(v[0] ?? "") : typeof v === "string" || typeof v === "number" ? String(v) : "";
  const m = /(\d+(?:\.\d+)?)/.exec(s);
  return m ? Number(m[1]) : null;
};

/** The warnings in an NWS /alerts GeoJSON answer that can damage roofs. */
export function stormsFrom(geojson: unknown): Storm[] {
  const features = (geojson as { features?: unknown[] } | null)?.features;
  if (!Array.isArray(features)) return [];
  const out: Storm[] = [];
  for (const f of features) {
    const p = (f as { properties?: Record<string, unknown> }).properties ?? {};
    const event = String(p.event ?? "");
    if (String(p.status ?? "Actual") !== "Actual" || String(p.messageType ?? "Alert") === "Cancel") continue;
    const params = (p.parameters ?? {}) as Record<string, unknown>;
    const hail = num(params.maxHailSize);
    const wind = num(params.maxWindGust);
    const counts = ALWAYS.has(event) || (event === "Severe Thunderstorm Warning" && ((hail ?? 0) >= MIN_HAIL_INCHES || (wind ?? 0) >= MIN_WIND_MPH));
    if (!counts) continue;
    const zones = ((p.geocode as { UGC?: string[] } | undefined)?.UGC ?? []).concat(Array.isArray(p.affectedZones) ? (p.affectedZones as string[]).map((z) => z.split("/").pop() ?? "") : []);
    const counties = [...new Set(zones.map((z) => STORM_ZONES[z as keyof typeof STORM_ZONES]).filter(Boolean))];
    if (!counties.length) continue;
    const onset = String(p.onset ?? p.effective ?? p.sent ?? "");
    const ends = String(p.ends ?? p.expires ?? "");
    if (!Date.parse(onset) || !Date.parse(ends)) continue;
    out.push({ id: String(p.id ?? (f as { id?: string }).id ?? `${event}-${onset}`), event, counties, hailInches: hail, windMph: wind, onset, ends, headline: String(p.headline ?? event).slice(0, 300) });
  }
  return out;
}

/** "hail up to 1.75 inches and winds up to 70 mph" etc., for the writer. */
export function stormWhat(s: Storm): string {
  const bits = [s.hailInches ? `hail up to ${s.hailInches} inch${s.hailInches === 1 ? "" : "es"}` : "", s.windMph ? `winds up to ${s.windMph} mph` : ""].filter(Boolean);
  return bits.length ? bits.join(" and ") : s.event.replace(/ Warning$/, "").toLowerCase();
}

/**
 * When the storm post goes out: a couple of hours after the warning ends, inside posting hours,
 * and never before `earliest`. Past the day's last time it moves to the next morning.
 */
export function stormPostTime(s: Storm, earliest: number): number {
  let t = Math.max(Date.parse(s.ends) + AFTER_STORM_HOURS * 3600e3, earliest);
  for (let i = 0; i < 3; i++) {
    const day = dayOf(t);
    const first = zonedTime(day, STORM_FIRST), last = zonedTime(day, STORM_LAST);
    if (t < first) return first;
    if (t <= last) return Math.ceil(t / (15 * 60e3)) * 15 * 60e3;
    t = zonedTime(addDays(day, 1), STORM_FIRST);
  }
  return t;
}

/** Photos that suit a storm-check post: damage, inspections, hail, repairs. */
export const STORM_PHOTO = /\b(hail|storm|damage|damaged|dent|dents|granule|inspect|inspection|inspector|missing shingle|lifted|torn|leak|tarp|repair)/i;

/** What the writer is asked to say. Calm, useful, no scare tactics, nothing about insurance paying. */
export function stormAngle(s: Storm, city: string): string {
  const when = new Date(s.onset).toLocaleDateString("en-US", { timeZone: "America/Chicago", weekday: "long", month: "long", day: "numeric" });
  return [
    `Storm check after the weather: the National Weather Service issued a ${s.event} for ${s.counties.join(", ")} ${s.counties.length > 1 ? "counties" : "County"} on ${when}, with ${stormWhat(s)}.`,
    `Name ${city} and the Valley. Calm and neighborly, not alarming, never "storm chaser" language.`,
    "Tell homeowners what they can safely check from the ground: dents on gutters, vents and AC units, shingle granules in downspouts, missing or lifted shingles, new ceiling stains. Don't climb on the roof.",
    "Suggest taking dated photos for their own records, and offer Marva's free inspection with photos of what we find (say \"free inspection\", never \"free roof\").",
    "Don't promise that insurance will pay and don't mention deductibles.",
  ].join(" ");
}

/** For the Neighbors page: a short post for local groups (their rules permitting). */
export function stormGroupPrompt(s: Storm, city: string): string {
  return [
    `Write a short post for local Rio Grande Valley Facebook groups and Nextdoor after a storm. The National Weather Service issued a ${s.event} for ${s.counties.join(", ")} with ${stormWhat(s)}.`,
    `Mention ${city} or the Valley. 3 to 4 sentences, helpful first: what to check from the ground, don't climb on the roof, take dated photos.`,
    "Then say who you are once (Marva Roofing, Edinburg, family- and veteran-owned) and offer a free inspection (never the words \"free roof\"), phone 956-217-9989.",
    "Write the English post. Set worthReplying to true.",
  ].join("\n");
}

export interface StormState {
  /** Warnings already seen (ids), so one storm is acted on once. */
  seen: string[];
  /** The newest storm that counted, for the Neighbors page. */
  latest: Storm | null;
  lastPostAt: string | null;
  lastCheckAt: string | null;
  lastNote: string | null;
}

export function readStormState(v: unknown): StormState {
  const s = (v ?? {}) as Partial<StormState>;
  return { seen: s.seen ?? [], latest: s.latest ?? null, lastPostAt: s.lastPostAt ?? null, lastCheckAt: s.lastCheckAt ?? null, lastNote: s.lastNote ?? null };
}
