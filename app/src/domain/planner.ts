// The posting plan: which piece goes in which time slot, day by day.
// Pure functions only; app/src/plan.ts reads and writes the posts.
//
// Marva's posting order rules (George, Dec 3-4 2026; reels/marva-reel-edit-rules.md):
//  1. The English and Spanish versions of one piece may share a day, never back to back
//     (two posts in a row less than 2 hours apart).
//  2. Spanish runs in the reverse order of English.
//  3. Two pieces that share photos or clips never run on the same day.
//  4. Never the same topic (roof system) twice in a row, counting every post that day,
//     including posts scheduled in Metricool by other tools.
//  5. Prefer one piece per topic per day; only double up when no day in the window allows it.
// A new piece goes into open slots without moving anything already planned; only when that
// can't work is the day's unsent plan re-ordered. Sent posts and Metricool's own posts never move.
import type { Language, Platform } from "./rules.ts";

export const TIMEZONE = "America/Chicago";
/**
 * 2 English + 2 Spanish a day (George, Dec 6 2026: a 4-week test against the earlier 4 + 4).
 * Times sit on Metricool's best hours for Marva's Facebook audience (peaks 10 AM-12 PM and 5-6 PM)
 * and clear the other automation's 9:31 AM article posts by more than 30 minutes.
 */
export const DEFAULT_SLOTS = ["10:30", "13:00", "16:00", "18:30"];
/** The earlier 8-a-day lineup, kept for comparison after the test. */
export const EIGHT_A_DAY_SLOTS = ["07:00", "08:30", "10:00", "11:30", "13:00", "14:30", "16:00", "17:30"];
/** How far ahead the plan looks for room. */
export const PLAN_DAYS = 21;
/** A slot this close to now is not offered (time to look at it and send it). */
export const LEAD_MINUTES = 20;
/** Another post this close to a slot takes the slot. */
const NEAR_MINUTES = 30;
/** Two posts in a row less than this apart are "back to back". */
export const BACK_TO_BACK_MINUTES = 120;

export const TOPICS = ["shingles", "metal", "stone_coated", "tile", "flat", "tpo", "gutters", "tips", "other"] as const;
export type Topic = (typeof TOPICS)[number];
export const TOPIC_LABEL: Record<Topic, string> = {
  shingles: "Shingles",
  metal: "Metal",
  stone_coated: "Stone coated steel",
  flat: "Flat / commercial",
  tpo: "TPO",
  tile: "Tile",
  gutters: "Gutters",
  tips: "Tips & inspections",
  other: "Other",
};

/** One language version of one piece: all its platforms go out in the same slot. */
export interface PlanEntry {
  /** piece + language, e.g. "p1:en". */
  id: string;
  piece: string;
  lang: Language;
  /** null = no topic (text-only or unknown); it doesn't count for topic rules. */
  topic: Topic | null;
  media: string[];
  platforms: Platform[];
  /** Epoch ms; null = not placed yet. */
  at: number | null;
  /** Sent to Metricool, or made outside the Studio: never moved. */
  fixed: boolean;
}

export interface PlanOptions {
  now: number;
  slots?: string[];
  days?: number;
  /** Safe posts per platform per day (PLATFORM_RULES maxPerDay). */
  caps?: Partial<Record<Platform, number>>;
  /** First day to look at (YYYY-MM-DD); never earlier than today. */
  fromDay?: string;
}

export type Placement = Map<string, number>;

// ---------------------------------------------------------------- time in Central

/** YYYY-MM-DD of a moment in Central time. */
export function dayOf(t: number, timeZone = TIMEZONE): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(t));
}

/** Epoch ms of a Central wall-clock time ("2026-12-05", "07:00"), daylight saving included. */
export function zonedTime(day: string, hhmm: string, timeZone = TIMEZONE): number {
  const [y, mo, d] = day.split("-").map(Number);
  const [h, mi] = hhmm.split(":").map(Number);
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  const offset = (t: number) => {
    const p = Object.fromEntries(
      new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric" })
        .formatToParts(new Date(t)).map((x) => [x.type, Number(x.value)]),
    );
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) - t;
  };
  const first = guess - offset(guess);
  return guess - offset(first);
}

export function addDays(day: string, n: number): string {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

/**
 * A time on `day` for a post a person dropped on that day: a planned slot first, then any half hour
 * from 8:00 AM to 8:00 PM, at least an hour from every other post. Null when the day is full.
 */
export function freeTimeOn(day: string, taken: number[], earliest: number): number | null {
  const half: string[] = [];
  for (let m = 8 * 60; m <= 20 * 60; m += 30) half.push(`${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`);
  const candidates = [...slotTimes(day), ...slotTimes(day, half)];
  return candidates.find((t) => t >= earliest && taken.every((x) => Math.abs(x - t) >= 60 * 60e3)) ?? null;
}

export function slotTimes(day: string, slots = DEFAULT_SLOTS): number[] {
  return slots.map((s) => zonedTime(day, s)).sort((a, b) => a - b);
}

// ---------------------------------------------------------------- topics

const TOPIC_WORDS: [Topic, RegExp][] = [
  ["gutters", /\bgutters?\b|downspouts?|canaletas?|canal[oó]n|canalones|bajantes?/i],
  ["stone_coated", /stone[- ]coated|acero recubierto|recubierto de piedra|revestido de piedra/i],
  ["tpo", /\btpo\b/i],
  ["metal", /\bmetal\b|standing seam|met[aá]lico/i],
  ["flat", /\bflat\b|plano|commercial|comercial|parapet|coping|modified|modbit|membrane|membrana/i],
  ["tile", /\btiles?\b|\bteja de barro\b|\bclay\b/i],
  ["shingles", /shingle|asfalt|underlayment|tejas?\b/i],
  // General advice with no roof system: inspections, costs, storms, insurance questions.
  ["tips", /inspect|inspecci|maintenan|mantenimiento|\bcosts?\b|costó|costo|precio|reparaci|repair|storm|tormenta|hurricane|hurac|insurance|seguro|leak|gotera|estimate|presupuesto/i],
];

/** A guess from the words, for posts made outside the Studio. */
export function topicFromText(text: string): Topic | null {
  for (const [topic, re] of TOPIC_WORDS) if (re.test(text)) return topic;
  return null;
}

/** The topic most of a piece's photos show (from Claude's look at each file). */
export function topicFromSystems(systems: (string | null)[]): Topic | null {
  const count = new Map<Topic, number>();
  for (const s of systems) {
    const t = (TOPICS as readonly string[]).includes(s ?? "") ? (s as Topic) : null;
    if (t && t !== "other") count.set(t, (count.get(t) ?? 0) + 1);
  }
  return [...count].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
}

export function langFromText(text: string): Language {
  const es = (text.match(/\b(el|la|los|las|del|de|que|para|por|una?|techos?|techero|llama|pregúntale|comenta|año|deben|cada|tu|su|más)\b|¿|ción\b/gi) ?? []).length;
  const en = (text.match(/\b(the|and|of|to|your|for|is|are|roofs?|ask|call|every|with|this)\b/gi) ?? []).length;
  return es > en ? "es" : "en";
}

// ---------------------------------------------------------------- rules

export interface Issue {
  /** The posts involved, in time order. */
  ids: string[];
  message: string;
}

/** Everything wrong with one day's lineup. */
export const REVERSE_ORDER = "Spanish isn't in the reverse order of English.";
export function dayIssues(entries: PlanEntry[]): Issue[] {
  const line = entries.filter((e) => e.at !== null).sort((a, b) => a.at! - b.at!);
  const out: Issue[] = [];
  for (let i = 1; i < line.length; i++) {
    const a = line[i - 1], b = line[i];
    const gap = b.at! - a.at!;
    if (gap < NEAR_MINUTES * 60e3) out.push({ ids: [a.id, b.id], message: "Two posts go out at almost the same time." });
    else if (gap >= BACK_TO_BACK_MINUTES * 60e3) continue;
    else if (a.piece === b.piece) out.push({ ids: [a.id, b.id], message: "The English and Spanish versions of one piece are back to back." });
    else if (a.topic && a.topic === b.topic) out.push({ ids: [a.id, b.id], message: `Two ${TOPIC_LABEL[a.topic]} posts are back to back.` });
  }
  // Spanish in reverse order of English, for pieces with both versions that day.
  const both = [...new Set(line.map((e) => e.piece))].filter((p) => line.some((e) => e.piece === p && e.lang === "en") && line.some((e) => e.piece === p && e.lang === "es"));
  const order = (lang: Language) => line.filter((e) => e.lang === lang && both.includes(e.piece));
  const en = order("en"), es = order("es");
  if (en.map((e) => e.piece).join() !== es.map((e) => e.piece).reverse().join())
    out.push({ ids: [...en, ...es].map((e) => e.id), message: REVERSE_ORDER });
  return out;
}

/** Problems with one day's lineup, in plain words. Empty = it passes. */
export function dayProblems(entries: PlanEntry[]): string[] {
  return [...new Set(dayIssues(entries).map((i) => i.message))];
}

/** For each issue, the one post to move: the later one that can move, else the earlier. */
export function postsToMove(entries: PlanEntry[], canMove: (e: PlanEntry) => boolean): Map<string, string> {
  const byId = new Map(entries.map((e) => [e.id, e]));
  const out = new Map<string, string>();
  for (const issue of dayIssues(entries)) {
    const pick = [...issue.ids].reverse().find((id) => canMove(byId.get(id)!));
    if (pick && !out.has(pick)) out.set(pick, issue.message);
  }
  return out;
}

const issueKey = (i: Issue) => `${i.message}|${[...i.ids].sort().join()}`;

function sharesMedia(a: PlanEntry, b: PlanEntry) {
  return a.piece !== b.piece && a.media.some((m) => b.media.includes(m));
}

function overCap(entries: PlanEntry[], caps: PlanOptions["caps"]) {
  if (!caps) return false;
  const n = new Map<Platform, number>();
  for (const e of entries) for (const p of e.platforms) n.set(p, (n.get(p) ?? 0) + 1);
  return [...n].some(([p, c]) => caps[p] !== undefined && c > caps[p]!);
}

// ---------------------------------------------------------------- placing

/**
 * Finds slots for the new piece's entries (one or both languages).
 * Returns every entry whose time is new or changed, or null when the window is full.
 */
export function placePiece(piece: PlanEntry[], others: PlanEntry[], opt: PlanOptions): Placement | null {
  const days = opt.days ?? PLAN_DAYS;
  const today = dayOf(opt.now);
  const first = opt.fromDay && opt.fromDay > today ? opt.fromDay : today;
  const pieceIds = new Set(piece.map((e) => e.piece));
  const rest = others.filter((e) => !pieceIds.has(e.piece) && e.at !== null);
  for (const strict of [true, false])
    for (let i = 0; i < days; i++) {
      const found = placeInDay(piece, rest, addDays(first, i), opt, strict);
      if (found) return found;
    }
  return null;
}

function placeInDay(piece: PlanEntry[], all: PlanEntry[], day: string, opt: PlanOptions, strict: boolean, keepOthers = false): Placement | null {
  const today = all.filter((e) => dayOf(e.at!) === day);
  if (today.some((e) => piece.some((p) => sharesMedia(p, e)))) return null;
  const topic = piece.find((e) => e.topic)?.topic ?? null;
  if (strict && topic && today.some((e) => e.topic === topic)) return null;
  if (overCap([...today, ...piece], opt.caps)) return null;

  const earliest = opt.now + LEAD_MINUTES * 60e3;
  const near = (t: number, e: PlanEntry) => Math.abs(e.at! - t) < NEAR_MINUTES * 60e3;
  const slots = slotTimes(day, opt.slots).filter((t) => t >= earliest);
  const free = slots.filter((t) => !today.some((e) => near(t, e)));
  // Problems already on the day (e.g. two Metricool posts made elsewhere at the same time) don't block
  // a new piece; the new lineup just can't add any.
  const before = new Set(dayIssues(today).map(issueKey));
  const ok = (placed: PlanEntry[]) => dayIssues(placed).every((i) => before.has(issueKey(i)));

  // 1. Keep everything where it is; English as early as possible, Spanish as late as possible.
  const en = [...piece].sort((a, b) => (a.lang === "en" ? -1 : 1) - (b.lang === "en" ? -1 : 1));
  const tryKeep = (k: number, used: number[], acc: Placement): Placement | null => {
    if (k === en.length) return ok([...today, ...en.map((e) => ({ ...e, at: acc.get(e.id)! }))]) ? acc : null;
    const order = k === 0 ? free : [...free].reverse();
    for (const t of order) {
      if (used.includes(t)) continue;
      const r = tryKeep(k + 1, [...used, t], new Map(acc).set(en[k].id, t));
      if (r) return r;
    }
    return null;
  };
  const kept = tryKeep(0, [], new Map());
  if (kept || keepOthers) return kept;

  // 2. Re-order the day's unsent Studio posts (sent ones and Metricool's own stay put).
  const movable = today.filter((e) => !e.fixed && e.at! >= earliest);
  if (!movable.length) return null;
  const fixed = today.filter((e) => !movable.includes(e));
  const open = slots.filter((t) => !fixed.some((e) => near(t, e)));
  // English first (in today's order, the new piece last), then Spanish: the search tries early
  // slots first, so English tends to lead the day and Spanish follows in reverse.
  const byTime = (a: PlanEntry, b: PlanEntry) => (a.at ?? Infinity) - (b.at ?? Infinity);
  const items = [...movable, ...en].filter((e) => e.lang === "en").sort(byTime)
    .concat([...movable, ...en].filter((e) => e.lang !== "en").sort(byTime));
  if (items.length > open.length) return null;
  let tries = 0;
  const assign = (k: number, used: Set<number>, acc: PlanEntry[]): PlanEntry[] | null => {
    if (++tries > 200_000) return null;
    if (k === items.length) return ok([...fixed, ...acc]) ? acc : null;
    for (const t of open) {
      if (used.has(t)) continue;
      const next = [...acc, { ...items[k], at: t }];
      used.add(t);
      const r = assign(k + 1, used, next);
      used.delete(t);
      if (r) return r;
    }
    return null;
  };
  const solved = assign(0, new Set(), []);
  if (!solved) return null;
  const out: Placement = new Map();
  for (const e of solved) {
    const before = items.find((x) => x.id === e.id)!.at;
    if (before !== e.at) out.set(e.id, e.at!);
  }
  for (const e of en) out.set(e.id, solved.find((x) => x.id === e.id)!.at!);
  return out;
}

/** Moves one post to a better time: the same day if it fits, otherwise the first day that does. */
export function moveOne(entry: PlanEntry, others: PlanEntry[], opt: PlanOptions): number | null {
  const rest = others.filter((e) => e.id !== entry.id && e.at !== null);
  const moving = { ...entry, at: null };
  const day = entry.at !== null && entry.at >= opt.now ? dayOf(entry.at) : null;
  const sameDay = day ? placeInDay([moving], rest, day, { ...opt }, false, true) : null;
  // Never earlier than its own day: a post moves later, not sooner.
  const found = sameDay ?? placePiece([moving], rest, { ...opt, fromDay: day ?? undefined });
  return found?.get(entry.id) ?? null;
}
