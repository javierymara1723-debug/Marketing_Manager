// Pinterest (George, Dec 16 2026): one pin a day, finished-job photos only, picked like the Instagram
// showcase. The goal is leads from search: a keyword title, the matching marvaroofing.com page with
// tracking tags, and a board per roof system. Nothing here talks to Metricool; see integrations/metricool.ts.
import type { Language } from "./rules.ts";
import { STUDIO_UTM_SOURCE } from "./leads.ts";
import type { Topic } from "./planner.ts";

/** A board on Marva's Pinterest account, as Metricool lists it. */
export interface PinBoard {
  id: string;
  name: string;
}

/**
 * Which board each roof system goes on, matched on the board's name. Marva's boards (Dec 16):
 * "Shingles Roof System" and "Standing Seam Metal Roof System"; George was asked to add
 * "Flat & TPO Roof System". A system with no board gets no pin (Autopilot picks another).
 */
const BOARD_MATCH: Partial<Record<Topic, RegExp>> = {
  shingles: /shingle/i,
  metal: /^(?!.*stone).*metal/i,
  stone_coated: /stone/i,
  tile: /\btile/i,
  flat: /\b(flat|tpo|commercial)\b/i,
  tpo: /\b(tpo|flat|commercial)\b/i,
};

/** The board for a roof system, or null when Marva has none for it yet. */
export function boardFor(topic: Topic | null, boards: readonly PinBoard[]): PinBoard | null {
  const re = topic ? BOARD_MATCH[topic] : undefined;
  return re ? boards.find((b) => re.test(b.name)) ?? null : null;
}

/** Roof systems that can be pinned with the boards Marva has. */
export function pinnableTopics(boards: readonly PinBoard[]): Topic[] {
  return (Object.keys(BOARD_MATCH) as Topic[]).filter((t) => boardFor(t, boards));
}

/** The marvaroofing.com page a pin opens, by roof system. */
export const PIN_PAGE: Partial<Record<Topic, string>> = {
  shingles: "/asphalt-shingle-roofing-mcallen/",
  metal: "/metal-roofing-systems-mcallen/",
  stone_coated: "/stone-coated-metal-roofing-mcallen/",
  tile: "/tile-roofing-mcallen/",
  flat: "/commercial-roofing-mcallen/",
  tpo: "/commercial-tpo-roofing-mcallen/",
  gutters: "/gutters-contractor-mcallen/",
};

/** The pin's link: the roof system's page, tagged so Google Analytics and Marva CRM credit Pinterest. */
export function pinLink(topic: Topic | null, language: Language): string {
  const page = (topic && PIN_PAGE[topic]) || "/free-roof-inspection-mcallen/";
  const q = new URLSearchParams({ utm_source: STUDIO_UTM_SOURCE.pinterest!, utm_medium: "social", utm_campaign: `studio_${topic ?? "other"}`, utm_content: `pin_${language}` });
  return `https://marvaroofing.com${page}?${q.toString()}`;
}

const WHAT: Record<Language, Partial<Record<Topic, string>>> = {
  en: {
    shingles: "New Shingle Roof", metal: "New Metal Roof", stone_coated: "New Stone Coated Metal Roof",
    tile: "New Tile Roof", flat: "New Commercial Flat Roof", tpo: "New TPO Commercial Roof",
  },
  es: {
    shingles: "Techo de tejas nuevo", metal: "Techo de metal nuevo", stone_coated: "Techo de metal con piedra nuevo",
    tile: "Techo de teja nuevo", flat: "Techo plano comercial nuevo", tpo: "Techo comercial TPO nuevo",
  },
};

const CITIES = ["McAllen", "Edinburg", "Mission", "Pharr", "Weslaco", "Harlingen", "Brownsville", "San Juan", "Alamo", "Donna", "Mercedes", "San Benito"];

/** The Valley city the pin's text names, if any. */
export function cityIn(text: string): string | null {
  const lower = text.toLowerCase();
  return CITIES.find((c) => lower.includes(c.toLowerCase())) ?? null;
}

/** Pinterest's title field (100 characters): what people search, then the place and the brand. */
export function pinTitle(topic: Topic | null, language: Language, body: string): string {
  const what = (topic && WHAT[language][topic]) || (language === "es" ? "Techo nuevo" : "New Roof");
  const city = cityIn(body);
  const where = city ? `${language === "es" ? "en" : "in"} ${city}, TX` : language === "es" ? "en el Valle, TX" : "in the Rio Grande Valley, TX";
  return `${what} ${where} | Marva Roofing`.slice(0, 100);
}
