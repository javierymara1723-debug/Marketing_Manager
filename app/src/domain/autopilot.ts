// Autopilot (George, Dec 6 2026): every day the Studio makes posts by itself, one piece per roof
// system, in English and Spanish, and sends what passes every check to Metricool without a click.
// Anything a check stops is held back and listed. Pure functions only; app/src/autopilot.ts runs it.
import type { Language, Platform } from "./rules.ts";
import { dayIssues, REVERSE_ORDER, TOPIC_LABEL, type PlanEntry, type Topic } from "./planner.ts";

export const AUTOPILOT_KEY = "autopilot";
export const AUTOPILOT_DAYS_KEY = "autopilot_days";
/** Storm-day posts, kept apart from the daily build so a storm never counts as a day's roof system. */
export const STORM_DAYS_KEY = "storm_days";

/** The roof systems autopilot rotates through, in George's order of importance. "tips" fills gaps. */
export const AUTO_TOPICS: Topic[] = ["shingles", "metal", "stone_coated", "flat", "tpo", "tile", "gutters", "tips"];

/**
 * Ten times a day, 75 minutes apart, so 5 pieces fit in English and Spanish. They clear the other
 * automation's 9:31 AM article posts by more than 30 minutes.
 */
export const AUTOPILOT_SLOTS = ["07:30", "08:45", "10:30", "11:45", "13:00", "14:15", "15:30", "16:45", "18:00", "19:15"];

// Instagram (back Dec 8 2026) is used only while Metricool shows it connected (domain/enabled.ts).
export const REEL_PLATFORMS: Platform[] = ["facebook_reel", "instagram_reel", "tiktok_video", "youtube_short"];
export const PHOTO_PLATFORMS: Platform[] = ["facebook_post", "instagram_post", "gbp_post"];

/**
 * Places that take a photo piece in one language only. English and Spanish go to the same Instagram
 * account, and the same photo twice on its grid looks like a repeat, so each photo piece goes to
 * Instagram once, in the language picked by onlyLanguage().
 */
export const ONE_LANGUAGE_PLATFORMS: Platform[] = ["instagram_post"];

/** Alternates English and Spanish across a day's photo pieces, starting differently on alternate days. */
export function onlyLanguage(day: string, photoIndex: number): Language {
  const odd = Number(day.slice(-2)) % 2 === 1;
  return (photoIndex + (odd ? 1 : 0)) % 2 === 0 ? "en" : "es";
}

/** How many posts a piece puts on a place in one day (both languages, or one). */
export const postsPerPiece = (p: Platform) => (ONE_LANGUAGE_PLATFORMS.includes(p) ? 1 : 2);
export const LANGS: Language[] = ["en", "es"];

/** A reel needs about 28 seconds of fresh footage; a little more leaves room to pick good shots. */
export const REEL_MIN_SECONDS = 30;
/** Photos per photo piece when a system has plenty (Instagram and Facebook post them as a carousel). */
export const CAROUSEL_PHOTOS = 4;
/** A carousel only when the system has at least this many fresh photos, so single-photo days aren't starved. */
export const CAROUSEL_MIN_STOCK = 8;
/** Clips per reel. */
export const REEL_MAX_CLIPS = 4;
/** Fewest different clips an Autopilot reel is made from: a gutters reel was one clip in different zooms (George, Dec 30 2026). */
export const REEL_MIN_CLIPS = 4;
/** Tomorrow's batch is made from this hour (Central) on, so renders finish long before the first slot. */
export const BUILD_FROM_HOUR = 12;
/** A piece still not finished after this many hours is held back. */
export const MAKING_HOURS = 6;
/** A day with fewer systems than wanted is looked at again this often, until this hour (Central). */
export const TOP_UP_EVERY_MINUTES = 60;
export const TOP_UP_UNTIL_HOUR = 20;
/** Today's empty times are filled until this hour (Central), and only times at least this far ahead (a reel takes a while to make). */
export const FILL_TODAY_UNTIL_HOUR = 17;
export const FILL_TODAY_LEAD_MINUTES = 75;
/** Pieces a day may hold back before the Studio stops trying: each reel tried costs vidIQ credits. */
export const MAX_EXTRA_TRIES = 5;
/** Reels over the chosen number that may fill a day when photo posts can't. */
export const MAX_EXTRA_REELS = 2;
/** After this many days of autopilot, the "What's working" numbers start choosing topics. */
export const LEARN_AFTER_DAYS = 7;

export interface AutopilotSettings {
  on: boolean;
  topicsPerDay: number;
  reelsPerDay: number;
  /** One Instagram showcase a day from finished-roof photos (see pickShowcase). */
  showcase: boolean;
  /** One Pinterest pin a day from finished-job photos (George, Dec 16 2026; see pickPin). */
  pinterest: boolean;
  /** When it was last turned on (ISO), for the learning phase. */
  since: string | null;
  changedBy: string | null;
  changedAt: string | null;
}

export const DEFAULT_SETTINGS: AutopilotSettings = { on: false, topicsPerDay: 5, reelsPerDay: 2, showcase: true, pinterest: true, since: null, changedBy: null, changedAt: null };

export function readSettings(v: unknown): AutopilotSettings {
  const o = (v && typeof v === "object" ? v : {}) as Partial<AutopilotSettings>;
  const n = (x: unknown, d: number, max: number) => (typeof x === "number" && Number.isFinite(x) ? Math.max(0, Math.min(max, Math.round(x))) : d);
  const topicsPerDay = n(o.topicsPerDay, DEFAULT_SETTINGS.topicsPerDay, 5) || 1;
  return {
    on: o.on === true,
    topicsPerDay,
    reelsPerDay: Math.min(topicsPerDay, n(o.reelsPerDay, DEFAULT_SETTINGS.reelsPerDay, 5)),
    showcase: o.showcase !== false,
    pinterest: o.pinterest !== false,
    since: typeof o.since === "string" ? o.since : null,
    changedBy: typeof o.changedBy === "string" ? o.changedBy : null,
    changedAt: typeof o.changedAt === "string" ? o.changedAt : null,
  };
}

export type PieceState = "making" | "sent" | "partly_sent" | "held";

export interface AutoPiece {
  topic: Topic;
  kind: "reel" | "photo";
  mediaIds: string[];
  postIds: string[];
  /** Planned times (ISO) per language. */
  at: Partial<Record<Language, string>>;
  state: PieceState;
  /** Photo pieces: the one language Instagram gets (see ONE_LANGUAGE_PLATFORMS). */
  onlyLang?: Language;
  /** The daily Instagram showcase of finished roofs (one language, Instagram only, on top of the systems). */
  showcase?: boolean;
  /** The daily Pinterest pin of a finished job (George, Dec 16 2026): one language, Pinterest only. */
  pin?: boolean;
  /** Made to fill the day with files that were posted before (George, Dec 25 2026), cut and written new. */
  reused?: boolean;
  /** Storm-day post (George, Dec 9): the NWS warning it answers, e.g. "Severe Thunderstorm Warning". */
  storm?: string;
  /** Why something was held back, in plain words. */
  notes: string[];
  startedAt: string;
}

export interface AutoDay {
  day: string;
  builtAt: string;
  /** Last time missing systems were looked for again (new files may have arrived or been sorted). */
  toppedAt?: string;
  pieces: AutoPiece[];
  /** Roof systems left out today, and why. */
  skipped: { topic: Topic; why: string }[];
  /** "picked by rotation" or "picked by results". */
  how: "rotation" | "results";
}

// ---------------------------------------------------------------- what's on hand

export interface Stock {
  /** Fresh (never used) videos and photos, best first. */
  videos: { id: string; seconds: number; score: number }[];
  photos: { id: string; score: number }[];
}

export const videoSeconds = (s: Stock | undefined, start = 0) => (s?.videos ?? []).slice(start, start + REEL_MAX_CLIPS).reduce((n, v) => n + v.seconds, 0);
export const canReel = (s: Stock | undefined) => videoSeconds(s) >= REEL_MIN_SECONDS;
export const canPhoto = (s: Stock | undefined) => (s?.photos.length ?? 0) > 0;

/** Estimate how many reels Autopilot can make as it consumes the highest-ranked fresh clips in order. */
export function freshReelBatches(stock: Stock): number {
  let batches = 0;
  for (let start = 0; start < stock.videos.length; start += REEL_MAX_CLIPS) {
    if (videoSeconds(stock, start) < REEL_MIN_SECONDS) break;
    batches++;
  }
  return batches;
}

/** Files grouped by roof system; "tips" gets photos with no system (or "other"). */
export function stockBySystem(media: { id: string; kind: "photo" | "video"; roofSystem: string | null; duration: number | null; score: number | null; footage?: { state: "ok" | "waiting" | "no"; standingSeam: boolean } }[]): Map<Topic, Stock> {
  const out = new Map<Topic, Stock>();
  for (const t of AUTO_TOPICS) out.set(t, { videos: [], photos: [] });
  for (const m of media) {
    const t = (AUTO_TOPICS as string[]).includes(m.roofSystem ?? "") ? (m.roofSystem as Topic) : "tips";
    const s = out.get(t)!;
    if (m.kind === "video") {
      // A video with no system only makes sense in a reel about that system: leave it out of tips.
      if (t === "tips") continue;
      // Only clips the Studio has looked at and that show this roof. Metal posts talk about standing seam, so metal clips must be standing seam.
      if (m.footage && (m.footage.state !== "ok" || (t === "metal" && !m.footage.standingSeam))) continue;
      s.videos.push({ id: m.id, seconds: m.duration ?? 0, score: m.score ?? 0 });
    } else s.photos.push({ id: m.id, score: m.score ?? 0 });
  }
  for (const s of out.values()) {
    s.videos.sort((a, b) => b.score - a.score);
    s.photos.sort((a, b) => b.score - a.score);
  }
  return out;
}

// ---------------------------------------------------------------- choosing the day's topics

export interface Choice {
  topic: Topic;
  kind: "reel" | "photo";
}

/**
 * Picks the day's roof systems. Rotation first: the system posted longest ago goes first.
 * With results (phase 2), the systems that do best go first, but one slot always goes to the
 * system posted longest ago, so nothing is judged on too few posts.
 * Reels go to the chosen systems that have enough fresh video (results or rotation decide which).
 */
export function chooseTopics(input: {
  stock: Map<Topic, Stock>;
  /** Last day (YYYY-MM-DD) autopilot posted each system, and last day as a reel. */
  lastUsed: Partial<Record<Topic, string>>;
  lastReel: Partial<Record<Topic, string>>;
  topicsPerDay: number;
  reelsPerDay: number;
  /** Results score per system (1 = a typical post); null = not enough numbers yet. */
  scores: Partial<Record<Topic, number>> | null;
  /** Systems already made that day (a top-up adds only the others). */
  exclude?: Topic[];
  /** Every clip each system has, new or posted before. A system with fewer than REEL_MIN_CLIPS gets no reel. */
  clips?: Partial<Record<Topic, number>>;
}): { picked: Choice[]; skipped: { topic: Topic; why: string }[] } {
  const { stock, lastUsed, lastReel, scores } = input;
  const skipped: { topic: Topic; why: string }[] = [];
  const usable = AUTO_TOPICS.filter((t) => !input.exclude?.includes(t)).filter((t) => {
    const s = stock.get(t);
    if (canReel(s) || canPhoto(s)) return true;
    skipped.push({ topic: t, why: `No fresh ${TOPIC_LABEL[t]} photos or video left. Add new ones to the Drive folder.` });
    return false;
  });
  const age = (t: Topic) => lastUsed[t] ?? "";
  const order = (a: Topic, b: Topic) => age(a).localeCompare(age(b)) || AUTO_TOPICS.indexOf(a) - AUTO_TOPICS.indexOf(b);
  // "tips" only fills in when the roof systems run out.
  const systems = usable.filter((t) => t !== "tips");
  let ranked: Topic[];
  if (scores && Object.keys(scores).length) {
    const oldest = [...systems].sort(order)[0];
    const best = [...systems].sort((a, b) => (scores[b] ?? 1) - (scores[a] ?? 1) || order(a, b));
    ranked = oldest ? [oldest, ...best.filter((t) => t !== oldest)] : best;
  } else ranked = [...systems].sort(order);
  if (usable.includes("tips")) ranked.push("tips");
  const chosen = ranked.slice(0, input.topicsPerDay);
  for (const t of ranked.slice(input.topicsPerDay)) skipped.push({ topic: t, why: "Not its turn today." });

  // Reels: systems with enough video, the one made into a reel longest ago (or scoring best) first.
  const reelAge = (t: Topic) => lastReel[t] ?? "";
  const reelOrder = [...chosen].filter((t) => canReel(stock.get(t)) && (!input.clips || (input.clips[t] ?? 0) >= REEL_MIN_CLIPS)).sort((a, b) =>
    scores ? (scores[b] ?? 1) - (scores[a] ?? 1) || reelAge(a).localeCompare(reelAge(b)) : reelAge(a).localeCompare(reelAge(b)) || videoSeconds(stock.get(b)) - videoSeconds(stock.get(a)));
  const reels = new Set(reelOrder.slice(0, input.reelsPerDay));
  const picked: Choice[] = [];
  for (const t of chosen) {
    if (reels.has(t)) picked.push({ topic: t, kind: "reel" });
    else if (canPhoto(stock.get(t))) picked.push({ topic: t, kind: "photo" });
    else if (canReel(stock.get(t)) && input.clips && (input.clips[t] ?? 0) < REEL_MIN_CLIPS)
      skipped.push({ topic: t, why: `Only ${input.clips[t] ?? 0} different ${TOPIC_LABEL[t]} clips, and a reel needs ${REEL_MIN_CLIPS}. Add more to the Drive folder.` });
    else skipped.push({ topic: t, why: `Only video is left for ${TOPIC_LABEL[t]}, and today's reels went to other systems.` });
  }
  return { picked, skipped };
}

// ---------------------------------------------------------------- the day is always full

/**
 * George, Dec 25 2026: "no matter what, the day has to be full every day. If we have to reuse and repackage
 * videos, then we can. Just they cannot have the same opening screen and be the exact same as before."
 * When new files run out, files posted before come back, the ones seen longest ago first.
 */
export interface ReusableFile {
  id: string; kind: "photo" | "video"; roofSystem: string | null; duration: number | null; score: number | null;
  footage?: { state: "ok" | "waiting" | "no"; standingSeam: boolean };
  usedAt: string | null;
  covers: { at: string; mediaIds: string[] }[];
}
export interface Fill extends Choice { media: string[]; reused: boolean }

/** A repackaged reel gets more clips than it needs, so its opening and its mix can be new. */
export const REUSE_REEL_SECONDS = 60;
export const REUSE_REEL_CLIPS = 6;
/** Short clips: up to this many, until there are REUSE_REEL_SECONDS of footage. */
export const REUSE_REEL_MOST_CLIPS = 10;

const oldestFirst = (a: ReusableFile, b: ReusableFile) => (a.usedAt ?? "").localeCompare(b.usedAt ?? "") || (b.score ?? 0) - (a.score ?? 0);

/** New clips first, then clips posted before (seen longest ago first), so a reel has enough different clips. */
export function topUpClips(fresh: string[], topic: Topic, files: ReusableFile[], taken: Set<string>): string[] {
  if (fresh.length >= REEL_MIN_CLIPS) return fresh;
  const old = new Set(stockBySystem(files.filter((f) => !taken.has(f.id) && !fresh.includes(f.id))).get(topic)!.videos.map((v) => v.id));
  return [...fresh, ...files.filter((f) => old.has(f.id)).sort(oldestFirst).slice(0, REUSE_REEL_CLIPS - fresh.length).map((f) => f.id)];
}

/**
 * Photos for a repackaged photo post, or none. It opens on a photo no earlier post opened on; when every photo
 * did, on the one that opened a post longest ago, with other photos behind it. Never the same post again.
 */
export function reusePhotos(photos: ReusableFile[]): string[] {
  const coverAt = (p: ReusableFile) => p.covers.map((c) => c.at).sort().at(-1) ?? "";
  const same = (a: string[], b: string[]) => a.length === b.length && a.every((x) => b.includes(x));
  for (const cover of [...photos].sort((a, b) => coverAt(a).localeCompare(coverAt(b)))) {
    const rest = photos.filter((p) => p !== cover).map((p) => p.id);
    if (!cover.covers.length) return [cover.id, ...rest.slice(0, CAROUSEL_PHOTOS - 1)];
    for (let i = 0; i < rest.length; i++) {
      const set = [cover.id, ...rest.slice(i, i + CAROUSEL_PHOTOS - 1)];
      if (!cover.covers.some((c) => same(c.mediaIds, set))) return set;
    }
  }
  return [];
}

/**
 * The next piece for a day that isn't full: a roof system with the fewest pieces that day, then the one posted
 * longest ago; a reel while the day has fewer reels than wanted, else a photo post, else one more reel.
 * A reel needs REEL_MIN_CLIPS different clips, so a system with fewer gets a photo post instead.
 */
export function nextFill(input: {
  files: ReusableFile[];
  /** Systems already on the day, one entry per piece. */
  onDay: Topic[];
  /** Files already on the day. */
  taken: Set<string>;
  lastUsed: Partial<Record<Topic, string>>;
  reelsLeft: number;
  extraReelsLeft: number;
  photoOk: boolean;
}): Fill | null {
  const byId = new Map(input.files.map((f) => [f.id, f]));
  const stock = stockBySystem(input.files.filter((f) => !input.taken.has(f.id)));
  const files = (list: { id: string }[]) => list.map((x) => byId.get(x.id)!).sort(oldestFirst);
  const reel = (t: Topic, min: number): string[] => {
    const out: ReusableFile[] = [];
    let seconds = 0;
    for (const v of files(stock.get(t)!.videos)) {
      if (out.length >= (seconds >= REUSE_REEL_SECONDS ? REUSE_REEL_CLIPS : REUSE_REEL_MOST_CLIPS)) break;
      out.push(v);
      seconds += v.duration ?? 0;
    }
    return seconds >= REEL_MIN_SECONDS && out.length >= min ? out.map((v) => v.id) : [];
  };
  const count = (t: Topic) => input.onDay.filter((x) => x === t).length;
  const topics = [...AUTO_TOPICS].sort((a, b) => count(a) - count(b) || Number(a === "tips") - Number(b === "tips")
    || (input.lastUsed[a] ?? "").localeCompare(input.lastUsed[b] ?? "") || AUTO_TOPICS.indexOf(a) - AUTO_TOPICS.indexOf(b));
  const make = (topic: Topic, kind: "reel" | "photo", media: string[]): Fill => ({ topic, kind, media, reused: media.some((id) => !!byId.get(id)!.usedAt) });
  const find = (kind: "reel" | "photo") => {
    for (const t of topics) {
      const media = kind === "reel" ? reel(t, REEL_MIN_CLIPS) : reusePhotos(files(stock.get(t)!.photos));
      if (media.length) return make(t, kind, media);
    }
    return null;
  };
  // The day has to be full: when nothing else fits, a reel from the system with the most clips, even if it's under the minimum.
  const lastResort = () => {
    const best = topics.map((t) => ({ t, media: reel(t, 1) })).filter((x) => x.media.length).sort((a, b) => b.media.length - a.media.length)[0];
    return best ? make(best.t, "reel", best.media) : null;
  };
  const reelOk = input.reelsLeft > 0 || input.extraReelsLeft > 0;
  return (input.reelsLeft > 0 ? find("reel") : null) ?? (input.photoOk ? find("photo") : null)
    ?? (input.reelsLeft <= 0 && input.extraReelsLeft > 0 ? find("reel") : null) ?? (reelOk ? lastResort() : null);
}

/** Results score per roof system from the "What's working" topic groups (labels -> topics). */
export function scoresFromGroups(groups: { label: string; posts: number; score: number; leads?: number }[], minPosts = 3): Partial<Record<Topic, number>> | null {
  const byLabel = new Map(Object.entries(TOPIC_LABEL).map(([t, l]) => [l, t as Topic]));
  const out: Partial<Record<Topic, number>> = {};
  let hasExactLead = false;
  for (const g of groups) {
    const t = byLabel.get(g.label);
    const converted = (g.leads ?? 0) > 0;
    if (t && (g.posts >= minPosts || converted)) {
      out[t] = g.score;
      hasExactLead ||= converted;
    }
  }
  return hasExactLead || Object.keys(out).length >= 2 ? out : null;
}

// ---------------------------------------------------------------- times

/**
 * Gives each piece an English and a Spanish time from the free slots so the day keeps every
 * posting rule (Spanish in reverse order of English, never back to back, never the same topic twice
 * in a row), counting what's already on the day. Returns null when it can't be done.
 * `anyOrder` lets go of the reverse order only: a piece added to a day already started often can't keep it.
 */
export function assignTimes(pieces: { id: string; topic: Topic | null; media: string[]; platforms: Platform[] }[], free: number[], existing: PlanEntry[], anyOrder = false): Map<string, Record<Language, number>> | null {
  const n = pieces.length;
  if (!n) return new Map();
  const slots = [...free].sort((a, b) => a - b);
  if (slots.length < 2 * n) return null;
  const entry = (p: (typeof pieces)[number], lang: Language, at: number): PlanEntry => ({
    id: `${p.id}:${lang}`, piece: p.id, lang, topic: p.topic, media: p.media, platforms: p.platforms, at, fixed: false,
  });
  const before = new Set(dayIssues(existing).map((i) => `${i.message}|${[...i.ids].sort().join()}`));
  const ok = (placed: PlanEntry[]) => dayIssues([...existing, ...placed]).every((i) => before.has(`${i.message}|${[...i.ids].sort().join()}`));
  // Walk the slots in time order: each slot is left empty, takes the next English, or the next Spanish
  // (Spanish runs through the pieces backwards).
  let tries = 0;
  const walk = (k: number, e: number, s: number, acc: PlanEntry[]): PlanEntry[] | null => {
    if (++tries > 200_000) return null;
    if (e === n && s === n) return ok(acc) ? acc : null;
    if (k === slots.length) return null;
    const left = slots.length - k;
    if (left < 2 * n - e - s) return null;
    const t = slots[k];
    if (e < n) {
      const r = walk(k + 1, e + 1, s, [...acc, entry(pieces[e], "en", t)]);
      if (r) return r;
    }
    const nextEs = pieces[n - 1 - s];
    if (s < n) {
      const r = walk(k + 1, e, s + 1, [...acc, entry(nextEs, "es", t)]);
      if (r) return r;
    }
    return walk(k + 1, e, s, acc);
  };
  // Any order: every slot takes any version still missing (English before its Spanish), or stays empty.
  const issuesOf = (list: PlanEntry[]) => dayIssues(list).filter((i) => i.message !== REVERSE_ORDER);
  const loose = (k: number, acc: PlanEntry[]): PlanEntry[] | null => {
    if (++tries > 20_000) return null;
    if (acc.length === 2 * n) return issuesOf([...existing, ...acc]).every((i) => before.has(`${i.message}|${[...i.ids].sort().join()}`)) ? acc : null;
    if (slots.length - k < 2 * n - acc.length) return null;
    const t = slots[k]!;
    const has = (p: (typeof pieces)[number], lang: Language) => acc.some((x) => x.piece === p.id && x.lang === lang);
    const next = [...pieces.filter((p) => !has(p, "en")).slice(0, 1).map((p) => entry(p, "en", t)), ...pieces.filter((p) => has(p, "en") && !has(p, "es")).map((p) => entry(p, "es", t))];
    for (const e of next) {
      const line = [...existing.filter((x) => x.at !== null && x.at <= t), ...acc, e];
      if (issuesOf(line).some((i) => i.ids.includes(e.id))) continue;
      const r = loose(k + 1, [...acc, e]);
      if (r) return r;
    }
    return loose(k + 1, acc);
  };
  const found = anyOrder ? loose(0, []) : walk(0, 0, 0, []);
  if (!found) return null;
  const out = new Map<string, Record<Language, number>>();
  for (const x of found) out.set(x.piece, { ...(out.get(x.piece) ?? ({} as Record<Language, number>)), [x.lang]: x.at! });
  return out;
}

/** Platforms a piece can still use that day without going over the safe daily number. */
export function platformsWithin(wanted: Platform[], used: Map<Platform, number>, caps: Partial<Record<Platform, number>>, perPiece: number | ((p: Platform) => number) = 2): Platform[] {
  const n = (p: Platform) => (typeof perPiece === "number" ? perPiece : perPiece(p));
  return wanted.filter((p) => caps[p] === undefined || (used.get(p) ?? 0) + n(p) <= caps[p]!);
}

/**
 * Talking points per roof system, used in turn so back-to-back pieces on one system don't all
 * teach the same thing (George, Dec 8: "they all say underlayment goes first, then the metal").
 * Each one still has to match what the footage shows; Claude picks another point if it doesn't.
 */
export const ANGLES: Record<Topic, string[]> = {
  metal: [
    "how metal holds up to Valley hail and high wind",
    "why metal keeps a house cooler in South Texas heat (reflective finishes, energy use)",
    "how long a metal roof lasts compared with shingles",
    "standing seam vs exposed-fastener panels: what the difference means for the owner",
    "the trim, flashing and ridge details that keep a metal roof from leaking",
    "colors and curb appeal: how a metal roof changes the look of a home",
    "the myth that metal roofs are loud in the rain",
    "what to check on a metal roof once a year (fasteners, sealant, debris)",
  ],
  shingles: [
    "signs a shingle roof is due for replacement",
    "what Valley sun and heat do to shingles over the years",
    "ridge vents and attic ventilation",
    "starter strips and drip edge at the roof edges",
    "how a crew protects the yard and cleans up nails",
    "choosing a shingle color for a Valley home",
    "what wind does to loose or lifted shingles",
    "how long a shingle replacement takes, day by day",
  ],
  stone_coated: [
    "the tile look without the weight of tile",
    "how stone coated steel handles hail and wind",
    "battens and why the panels sit on them",
    "colors and profiles to choose from",
    "how long stone coated steel lasts",
    "walking on and maintaining a stone coated roof",
  ],
  flat: [
    "why flat roofs hold water and where ponding starts",
    "parapet walls and edges, where leaks often begin",
    "roof coatings and what they add",
    "what a commercial roof inspection looks at",
    "drains and scuppers kept clear",
    "repair or replace: how to tell on a flat roof",
  ],
  tpo: [
    "why TPO is white and what that does in Valley heat",
    "how TPO seams are welded with hot air",
    "TPO around rooftop units, pipes and curbs",
    "how long a TPO roof lasts and what wears it out",
    "TPO over an old roof vs tearing off",
  ],
  tile: [
    "cracked or slipped tiles and what they let in",
    "what lies under the tiles and wears out first",
    "walking on tile roofs the right way",
    "matching replacement tiles",
  ],
  gutters: [
    "where water goes when gutters overflow (fascia, foundation, landscaping)",
    "seamless gutters vs sectional",
    "downspout placement and splash blocks",
    "gutter guards: when they help",
    "cleaning gutters before the rainy season",
  ],
  tips: [
    "what to look for after a storm",
    "how to read a roofing estimate",
    "questions to ask before hiring a roofer",
    "attic signs of a roof problem",
    "why a free inspection is worth it",
  ],
  other: ["one useful thing about this roofing job"],
};

/** One sentence that steers Claude's writing for a roof system; n rotates through its talking points. */
/**
 * Valley cities served, in turn, so captions rank in more than one city's searches (George, Dec 9:
 * "connect this to work in the Rio Grande Valley ... more work, more leads").
 */
export const VALLEY_CITIES = ["McAllen", "Edinburg", "Mission", "Pharr", "Weslaco", "Harlingen", "Brownsville", "San Juan", "Mercedes", "Rio Grande City"];

/** A day's n-th piece gets the next city, and the next day starts one further on. */
export function cityFor(day: string, n: number): string {
  const d = Math.round(Date.parse(`${day}T12:00:00Z`) / 86400e3);
  return VALLEY_CITIES[(((d + n) % VALLEY_CITIES.length) + VALLEY_CITIES.length) % VALLEY_CITIES.length]!;
}

const cityLine = (city: string | undefined) =>
  city ? ` Name ${city} (a Valley city we serve) in the first line, with words a homeowner there would search; don't say this job was in ${city} unless the facts say so.` : "";

export function angleFor(topic: Topic, kind: "reel" | "photo", n = 0, city?: string): string {
  const what: Record<Topic, string> = {
    shingles: "asphalt shingle roofs",
    metal: "metal roofs",
    stone_coated: "stone coated steel roofs",
    flat: "flat and commercial roofs",
    tpo: "TPO roofs (single-ply membrane on flat and low-slope roofs)",
    tile: "tile roofs",
    gutters: "gutters and downspouts",
    tips: "roof care and inspections",
    other: "roofing",
  };
  const lead = kind === "reel" ? "A short reel" : "A photo post";
  const list = ANGLES[topic];
  const point = list[((n % list.length) + list.length) % list.length];
  return `${lead} about ${what[topic]}. Main point: ${point}. Tie it to what the photos or video show; if they don't fit, pick another point (not install order).${cityLine(city)}`.slice(0, 450);
}

// ---------------------------------------------------------------- Instagram showcase

/*
 * Instagram showcase (George, Dec 9 2026): "regular posts on Instagram with some of the more finished
 * roofs images ... the best polished ones, either shingles, metal, commercial. Create posts that are
 * only the image ... We can still do voiceover and music."
 * One extra Instagram piece a day, in one language: a photo post (carousel when there are enough
 * finished photos) or a photo reel (the photos with slow zooms and pans, voice and music). It's on top of the roof-system pieces, at its own time, so it takes no one's slot.
 */
export const SHOWCASE_TOPICS: Topic[] = ["shingles", "metal", "flat", "tpo"];
/** Tried in order; the first that keeps the posting rules is used. */
export const SHOWCASE_SLOTS = ["12:25", "20:15", "09:40"];
/** A photo is shown again only after this many days. */
export const SHOWCASE_REUSE_DAYS = 60;
/** Quality bar from the selection step (0-100). */
export const SHOWCASE_MIN_SCORE = 70;
/** Photos in a showcase reel: fewer looks like a slideshow of one picture. */
export const SHOWCASE_REEL_MIN = 3;
export const SHOWCASE_REEL_MAX = 6;

const FINISHED = /\b(finished|complete[d]?|completed|new(ly)?[ -]?(installed|install|roof|replaced)|brand[- ]new|clean|final|polished|after\b)/i;
const NOT_FINISHED = /\b(damage[d]?|torn|tear[- ]?off|tearing|missing|rot(ted|ten)?|leak|leaking|underlayment|felt|decking|plywood|osb|in progress|partially|removing|removal|old roof|debris|dumpster|tarp|crew|worker|workers|installer|ladder|harness|hail hits?|stain|before\b|nails? on)/i;

/** True when the AI's description says the roof is finished, with nothing that spoils the picture. */
export function looksFinished(description: string | null): boolean {
  if (!description) return false;
  return FINISHED.test(description) && !NOT_FINISHED.test(description);
}

export type ShowcaseKind = "photo" | "reel";
/**
 * A four-day turn: photo EN, reel ES, reel EN, photo ES. A reel's language is never that day's
 * Trial Reel language (metricool.trialLanguage: English on odd dates), so showcases reach followers.
 */
export const showcaseKind = (day: string): ShowcaseKind => ([1, 2].includes(Number(day.slice(-2)) % 4) ? "reel" : "photo");
export const showcaseLanguage = (day: string): Language => (Number(day.slice(-2)) % 2 === 0 ? "en" : "es");

/**
 * Picks the day's showcase: the roof system with the most finished photos (not the one shown last
 * time, when another has enough), and its best photos. Null when nothing is good enough.
 */
export function pickShowcase(input: {
  day: string;
  photos: { id: string; kind: "photo" | "video"; roofSystem: string | null; score: number | null; description: string | null; sourceId: string | null }[];
  /** Photo ids shown in a showcase within SHOWCASE_REUSE_DAYS. */
  shown: Set<string>;
  lastTopic: Topic | null;
}): { topic: Topic; kind: ShowcaseKind; mediaIds: string[] } | null {
  const want = showcaseKind(input.day);
  const by = new Map<Topic, { id: string; score: number }[]>();
  for (const m of input.photos) {
    const t = m.roofSystem as Topic;
    if (m.kind !== "photo" || !m.sourceId || !SHOWCASE_TOPICS.includes(t) || input.shown.has(m.id)) continue;
    if ((m.score ?? 0) < SHOWCASE_MIN_SCORE || !looksFinished(m.description)) continue;
    by.set(t, [...(by.get(t) ?? []), { id: m.id, score: m.score ?? 0 }]);
  }
  for (const l of by.values()) l.sort((a, b) => b.score - a.score);
  const need = (k: ShowcaseKind) => (k === "reel" ? SHOWCASE_REEL_MIN : 1);
  const choose = (k: ShowcaseKind) => {
    const ok = [...by.entries()].filter(([, l]) => l.length >= need(k));
    ok.sort(([a, x], [b, y]) => Number(a === input.lastTopic) - Number(b === input.lastTopic) || y.length - x.length || SHOWCASE_TOPICS.indexOf(a) - SHOWCASE_TOPICS.indexOf(b));
    return ok[0];
  };
  // A reel day without 3 finished photos of one system falls back to a photo post.
  const kind: ShowcaseKind = choose(want) ? want : "photo";
  const best = choose(kind);
  if (!best) return null;
  const [topic, list] = best;
  const n = kind === "reel" ? Math.min(SHOWCASE_REEL_MAX, list.length) : list.length >= CAROUSEL_PHOTOS + 1 ? CAROUSEL_PHOTOS : 1;
  return { topic, kind, mediaIds: list.slice(0, n).map((p) => p.id) };
}

/** Writing steer for a showcase: show off the finished roof, no how-to lesson. */
export function showcaseAngle(topic: Topic, kind: ShowcaseKind, city?: string): string {
  const what: Partial<Record<Topic, string>> = { shingles: "shingle roof", metal: "metal roof", flat: "commercial flat roof", tpo: "commercial TPO roof" };
  const lead = kind === "reel" ? "A short showcase reel made from photos" : "An Instagram showcase photo post";
  return `${lead} of a finished ${what[topic] ?? "roof"} by Marva Roofing. Show off the finished work: how it looks, the material and color, the clean lines. No how-to steps. Invite a DM for a free inspection.${cityLine(city)}`.slice(0, 450);
}

// ---------------------------------------------------------------- Pinterest pin

/*
 * Pinterest (George, Dec 16 2026): "just add finished photos, daily". One pin a day of a finished job,
 * picked like the Instagram showcase (finished, score 70+), on the board for its roof system, in the
 * evening when Pinterest is busiest. English and Spanish take turns by day (the other way round from the
 * showcase, so the two don't say the same thing in the same language on the same day).
 */
export const PIN_SLOTS = ["20:05", "19:35", "21:05", "13:05"];
/** A photo is pinned again only after this many days. */
export const PIN_REUSE_DAYS = 90;
export const pinLanguage = (day: string): Language => (showcaseLanguage(day) === "en" ? "es" : "en");

/**
 * The day's pin: one finished photo of a roof system that has a board, not pinned in the last
 * PIN_REUSE_DAYS, from a different system than last time when another has one. Null when none fits.
 */
export function pickPin(input: {
  photos: { id: string; kind: "photo" | "video"; roofSystem: string | null; score: number | null; description: string | null; sourceId: string | null }[];
  /** Roof systems Marva has a board for. */
  topics: Topic[];
  pinned: Set<string>;
  lastTopic: Topic | null;
  /** Photos other pieces of the day use (pinned anyway only if nothing else is left). */
  taken?: Set<string>;
}): { topic: Topic; mediaId: string } | null {
  const ok = input.photos.filter((m) => m.kind === "photo" && !!m.sourceId && input.topics.includes(m.roofSystem as Topic) && !input.pinned.has(m.id)
    && (m.score ?? 0) >= SHOWCASE_MIN_SCORE && looksFinished(m.description));
  if (!ok.length) return null;
  const free = ok.filter((m) => !input.taken?.has(m.id));
  const pool = free.length ? free : ok;
  pool.sort((a, b) => Number(a.roofSystem === input.lastTopic) - Number(b.roofSystem === input.lastTopic) || (b.score ?? 0) - (a.score ?? 0));
  return { topic: pool[0]!.roofSystem as Topic, mediaId: pool[0]!.id };
}

/** Writing steer for a pin: show off the finished roof, in search words. */
export function pinAngle(topic: Topic, city?: string): string {
  const what: Partial<Record<Topic, string>> = { shingles: "shingle roof", metal: "metal roof", stone_coated: "stone coated metal roof", tile: "tile roof", flat: "commercial flat roof", tpo: "commercial TPO roof" };
  return `A Pinterest pin of a finished ${what[topic] ?? "roof"} by Marva Roofing. Show off the finished work in the words people search: the roof type, the material and color, the Valley city. No how-to steps.${cityLine(city)}`.slice(0, 450);
}
