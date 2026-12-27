// Stories every 6 hours (George, Dec 14 2026). Pure rules; app/src/stories.ts runs them.
// - Made of job PHOTOS, very animated, with close-ups (renderer job "marva_story").
// - One story every 6 hours, Instagram Story + Facebook Story, one language each, switching every story.
// - Topics: roof systems, the season, the Valley's weather right now, and homeowner tips; never the
//   same topic twice in a row.
// - No story is the same: a photo is used in a story once in 90 days, and a tip's words come back only
//   after TIP_REUSE_DAYS (always with other photos). When there are no new photos left, the oldest ones come
//   back in a new mix, so no story time stays empty (George, Dec 25 2026).
import { checkBody, type Language, type Platform } from "./rules.ts";
import { applySpanishGlossary } from "./glossary.ts";
import { addDays, dayOf, slotTimes, TOPIC_LABEL, type Topic } from "./planner.ts";
import { STORY_CLOSINGS, STORY_TIPS, type Season, type StoryTip, type Weather } from "./storyTips.ts";

export const STORIES_KEY = "stories";
export const STORY_SLOTS_KEY = "story_slots";
/** Every 6 hours, Central time. */
export const STORY_TIMES = ["00:00", "06:00", "12:00", "18:00"];
export const STORY_PLATFORMS: Platform[] = ["instagram_story", "facebook_story"];
export const PHOTO_REUSE_DAYS = 90;
export const TIP_REUSE_DAYS = 21;
export const PHOTOS_PER_STORY = 4;
/** A story is made this far ahead of its time, and never closer than MIN_LEAD_MINUTES. */
export const MAKE_AHEAD_HOURS = 12;
export const MIN_LEAD_MINUTES = 30;
/** Marks the Studio posts that belong to a story, so nothing else tries to make a reel for them. */
export const STORY_ANGLE = "Marva story";
const LINE_MAX = 26;

export interface StorySettings { on: boolean; changedBy: string | null; changedAt: string | null }
/** George asked for this schedule on Dec 14 2026 ("set the schedule"), so it starts on. */
export const readStorySettings = (v: unknown): StorySettings => {
  const o = (v && typeof v === "object" ? v : {}) as Partial<StorySettings>;
  return { on: o.on !== false, changedBy: typeof o.changedBy === "string" ? o.changedBy : null, changedAt: typeof o.changedAt === "string" ? o.changedAt : null };
};

export type StoryState = "making" | "sent" | "partly_sent" | "held" | "skipped";
export interface StorySlot {
  /** Posting time (ISO). */
  at: string;
  lang: Language;
  topic: Topic;
  tipId: string | null;
  /** Why this topic: "weather: rain", "season: spring", "roof system", "homeowner tip". */
  why: string;
  mediaIds: string[];
  jobId: string | null;
  postIds: string[];
  state: StoryState;
  notes: string[];
  startedAt: string;
  /** What was sent to the video server, so a failed video can be made again without paying for a new voice. */
  plan?: MarvaStoryPlan;
  body?: string;
  hook?: string;
  /** Made a second time after the video failed (once only). */
  retried?: boolean;
}

/** A story whose video failed and that is still far enough ahead to be made again (once). */
export const canRetry = (s: StorySlot, now: number) =>
  s.state === "held" && !s.retried && (s.notes[0] ?? "").startsWith("The video failed") && Date.parse(s.at) >= now + RETRY_LEAD_MINUTES * 60e3;
export const RETRY_LEAD_MINUTES = 45;

/** The voice came back paced so the photos would change too fast. Such a story is made again once, with other words. */
export const BAD_TIMING = "The voice over's timing didn't fit the photos, so the story was not made.";
export const needsOtherWords = (s: StorySlot, now: number) =>
  s.state === "held" && !s.retried && s.notes[0] === BAD_TIMING && Date.parse(s.at) >= now + RETRY_LEAD_MINUTES * 60e3;

/** A story the app was stopped in the middle of (a restart or an update): its video was never started. Made again once. */
export const wasInterrupted = (s: StorySlot, now: number) =>
  s.state === "making" && !s.jobId && !s.retried && now - Date.parse(s.startedAt) >= INTERRUPTED_AFTER_MINUTES * 60e3;
export const INTERRUPTED_AFTER_MINUTES = 15;

// ---------------------------------------------------------------- time, language, season

/** The story times between two moments, in order. */
export function storyTimes(from: number, to: number): number[] {
  const out: number[] = [];
  for (let d = addDays(dayOf(from), -1); d <= dayOf(to); d = addDays(d, 1))
    for (const t of slotTimes(d, STORY_TIMES)) if (t >= from && t <= to) out.push(t);
  return out;
}

/** English and Spanish switch every story (George): count of 6-hour steps since a fixed start. */
export function storyLanguage(at: number): Language {
  const day = dayOf(at);
  const days = Math.round((Date.parse(day + "T12:00:00Z") - Date.parse("2026-01-01T12:00:00Z")) / 86400e3);
  const slot = slotTimes(day, STORY_TIMES).findIndex((t) => Math.abs(t - at) < 60e3);
  return (days * STORY_TIMES.length + Math.max(0, slot)) % 2 === 0 ? "en" : "es";
}

/** The Valley's seasons, as a roofer sees them. */
export function seasonOf(day: string): Season {
  const m = Number(day.slice(5, 7));
  if (m === 12 || m <= 2) return "winter";
  if (m <= 5) return "spring";
  if (m <= 7) return "summer";
  return "hurricane";
}

/** NWS forecast period (api.weather.gov) in plain weather words. */
export function weatherFrom(period: { temperature?: number; windSpeed?: string; shortForecast?: string; probabilityOfPrecipitation?: { value?: number | null } } | null | undefined): Weather[] {
  if (!period) return [];
  const out: Weather[] = [];
  const f = (period.shortForecast ?? "").toLowerCase();
  const rain = period.probabilityOfPrecipitation?.value ?? 0;
  const wind = Math.max(0, ...((period.windSpeed ?? "").match(/\d+/g) ?? []).map(Number));
  if (/thunder|storm|hail/.test(f)) out.push("storm");
  if (/rain|shower|drizzle/.test(f) || rain >= 50) out.push("rain");
  if ((period.temperature ?? 0) >= 97) out.push("heat");
  if ((period.temperature ?? 99) <= 50) out.push("cold");
  if (wind >= 20 || /wind|breezy|blustery/.test(f)) out.push("wind");
  return out;
}

// ---------------------------------------------------------------- choosing

export interface StoryPhoto { id: string; topic: Topic; score: number }

export interface StoryChoice { tip: StoryTip; topic: Topic; photos: string[]; why: string; closing: number }

/**
 * Picks the next story: weather first when it's on, else turns between a roof system tip and a
 * homeowner (season) tip. Never the topic of the story before, never a tip used in TIP_REUSE_DAYS
 * (unless every tip that fits was), never a photo used in a story in PHOTO_REUSE_DAYS.
 */
export function chooseStory(input: {
  at: number;
  history: StorySlot[];
  photos: StoryPhoto[];
  weather: Weather[];
  /**
   * When new photos run out (George, Dec 25 2026: the day is always full), photos from earlier stories come back,
   * the ones seen longest ago first, opening on another photo and never the same four together.
   */
  reuse?: boolean;
}): StoryChoice | { skip: string } {
  const { at, history, weather } = input;
  const day = dayOf(at);
  const season = seasonOf(day);
  const past = history.filter((h) => h.state !== "skipped" && h.state !== "held" && Date.parse(h.at) < at).sort((a, b) => a.at.localeCompare(b.at));
  const prev = past.at(-1);
  const since = (days: number) => at - days * 86400e3;
  const usedPhotos = new Set(past.filter((h) => Date.parse(h.at) >= since(PHOTO_REUSE_DAYS)).flatMap((h) => h.mediaIds));
  // Photos made for the slots still being made count too.
  for (const h of history) if (h.state === "making") h.mediaIds.forEach((m) => usedPhotos.add(m));
  const tipLast = new Map<string, number>();
  for (const h of history) if (h.tipId && h.state !== "skipped") tipLast.set(h.tipId, Math.max(tipLast.get(h.tipId) ?? 0, Date.parse(h.at)));
  let fresh = input.photos.filter((p) => !usedPhotos.has(p.id)).sort((a, b) => b.score - a.score);
  const shown = history.filter((h) => h.state !== "skipped" && h.state !== "held" && h.mediaIds.length);
  if (input.reuse) {
    const last = new Map<string, string>();
    for (const h of shown) for (const m of h.mediaIds) if (h.at > (last.get(m) ?? "")) last.set(m, h.at);
    fresh = [...input.photos].sort((a, b) => (last.get(a.id) ?? "").localeCompare(last.get(b.id) ?? "") || b.score - a.score);
  }
  const photosFor = (topic: Topic) => (topic === "tips" ? fresh : fresh.filter((p) => p.topic === topic));
  const fits = (tip: StoryTip) => (!tip.seasons || tip.seasons.includes(season)) && photosFor(tip.topic).length >= PHOTOS_PER_STORY;
  const notRecent = (tip: StoryTip) => (tipLast.get(tip.id) ?? 0) < since(TIP_REUSE_DAYS);
  const lastTopicKey = prev ? `${prev.topic}|${prev.why.split(":")[0]}` : "";
  const keyOf = (tip: StoryTip, why: string) => `${tip.topic}|${why.split(":")[0]}`;
  const oldestFirst = (a: StoryTip, b: StoryTip) => (tipLast.get(a.id) ?? 0) - (tipLast.get(b.id) ?? 0);

  type Cand = { tip: StoryTip; why: string };
  const groups: Cand[][] = [];
  // 1. Weather right now (a storm warning, rain, heat, a cold front), once per weather in 24 h.
  const weatherDone = new Set(past.filter((h) => Date.parse(h.at) >= since(1) && h.why.startsWith("weather")).map((h) => h.why));
  const wx: Cand[] = [];
  for (const w of weather) if (!weatherDone.has(`weather: ${w}`)) for (const tip of STORY_TIPS.filter((x) => x.weather?.includes(w))) wx.push({ tip, why: `weather: ${w}` });
  groups.push(wx);
  // 2. Turns: a roof system after a homeowner tip, a homeowner tip after a roof system.
  const systemTips: Cand[] = STORY_TIPS.filter((x) => x.topic !== "tips" && !x.weather).map((tip) => ({ tip, why: "roof system" }));
  const homeTips: Cand[] = STORY_TIPS.filter((x) => x.topic === "tips" && !x.weather).map((tip) => ({ tip, why: tip.seasons ? `season: ${season}` : "homeowner tip" }));
  // Roof systems used longest ago first, so every system gets its turn.
  const sysLast = new Map<Topic, string>();
  for (const h of past) if (h.why === "roof system") sysLast.set(h.topic, h.at);
  systemTips.sort((a, b) => (sysLast.get(a.tip.topic) ?? "").localeCompare(sysLast.get(b.tip.topic) ?? "") || oldestFirst(a.tip, b.tip));
  homeTips.sort((a, b) => Number(!!b.tip.seasons) - Number(!!a.tip.seasons) || oldestFirst(a.tip, b.tip));
  groups.push(...(prev?.why === "roof system" ? [homeTips, systemTips] : [systemTips, homeTips]));

  const allowed = (x: Cand) => fits(x.tip) && (!input.reuse || repackPhotos(photosFor(x.tip.topic), shown, prev?.mediaIds ?? []).length > 0) && keyOf(x.tip, x.why) !== lastTopicKey && x.tip.topic !== (prev?.why === "roof system" ? prev.topic : undefined);
  const pick = (c: Cand): StoryChoice => ({
    tip: c.tip, topic: c.tip.topic, why: c.why, photos: input.reuse ? repackPhotos(photosFor(c.tip.topic), shown, prev?.mediaIds ?? []) : pickPhotos(photosFor(c.tip.topic), prev?.mediaIds ?? []), closing: past.length % STORY_CLOSINGS.length,
  });
  // A tip not used in TIP_REUSE_DAYS, in the order above.
  for (const g of groups) {
    const c = g.find((x) => allowed(x) && notRecent(x.tip));
    if (c) return pick(c);
  }
  // Every tip that fits was used lately: the one used longest ago comes back (with other photos).
  const again = groups.flat().filter(allowed).sort((a, b) => oldestFirst(a.tip, b.tip))[0];
  if (again) return pick(again);
  return { skip: `Not enough photos left that haven't been in a story in the last ${PHOTO_REUSE_DAYS} days. Add new job photos to the Drive folder.` };
}

/** The best photos, but not all from the top: spread over the list so a story isn't four near-twins. */
function pickPhotos(list: StoryPhoto[], avoid: string[]): string[] {
  const pool = list.filter((p) => !avoid.includes(p.id));
  const src = pool.length >= PHOTOS_PER_STORY ? pool : list;
  const step = Math.max(1, Math.floor(Math.min(src.length, PHOTOS_PER_STORY * 3) / PHOTOS_PER_STORY));
  const out: string[] = [];
  for (let i = 0; out.length < PHOTOS_PER_STORY && i < src.length; i += step) out.push(src[i]!.id);
  for (const p of src) if (out.length < PHOTOS_PER_STORY && !out.includes(p.id)) out.push(p.id);
  return out;
}

/** Photos from earlier stories in a new story: another opening photo, never the same four. Empty when that can't be done. */
export function repackPhotos(list: StoryPhoto[], shown: StorySlot[], avoid: string[]): string[] {
  const opened = new Map<string, string>();
  for (const h of shown) if (h.at > (opened.get(h.mediaIds[0]!) ?? "")) opened.set(h.mediaIds[0]!, h.at);
  const pool = list.filter((p) => !avoid.includes(p.id));
  const src = pool.length >= PHOTOS_PER_STORY ? pool : list;
  const sets = new Set(shown.map((h) => [...h.mediaIds].sort().join()));
  // Opens on a photo no story opened on, or the one that did longest ago.
  for (const first of [...src].sort((a, b) => (opened.get(a.id) ?? "").localeCompare(opened.get(b.id) ?? ""))) {
    const rest = src.filter((p) => p !== first);
    for (let i = 0; i + PHOTOS_PER_STORY - 1 <= rest.length; i++) {
      // Photos that were together before are next to each other in the list, so they are taken apart.
      const step = Math.max(1, Math.floor(Math.min(rest.length - i, 12) / (PHOTOS_PER_STORY - 1)));
      const pick = [first.id, ...Array.from({ length: PHOTOS_PER_STORY - 1 }, (_, k) => rest[i + k * step]!.id)];
      if (!sets.has([...pick].sort().join())) return pick;
    }
  }
  return [];
}

// ---------------------------------------------------------------- words and the render plan

/** The four photos' lines in one language (tip + closing), shaped for the screen. */
export function storyLines(tip: StoryTip, closing: number, lang: Language): string[][] {
  const close = STORY_CLOSINGS[closing % STORY_CLOSINGS.length]![lang];
  return [...tip[lang], close].map((lines) => lines.map((l) => (lang === "es" ? applySpanishGlossary(l) : l).trim().toLocaleUpperCase(lang === "es" ? "es-MX" : "en-US")));
}

/** Every standing rule on the words: length, safety (no climbing), Texas insurance law, Spanish words. Empty = OK. */
export function checkStoryLines(lines: string[][], lang: Language): string[] {
  const out: string[] = [];
  for (const shot of lines) {
    if (!shot.length || shot.length > 3) out.push("Each photo needs 1 to 3 lines.");
    for (const l of shot) if (!l || l.length > LINE_MAX) out.push(`"${l}" is longer than ${LINE_MAX} characters.`);
  }
  const text = lines.map((s) => s.join(" ")).join(". ");
  out.push(...checkBody(text, lang).filter((v) => v.severity === "block" && v.rule !== "empty").map((v) => v.message));
  return out;
}

const MOTIONS = ["punch", "closeup", "drift", "closeup"] as const;

export interface MarvaStoryPlan {
  kind: "marva_story";
  voiceSourceId: string; musicSourceId: string; logoSourceId: string;
  beatPeriod: number; musicPhase: number; musicVolume: number;
  /** On the voice's clock: when photo 2, 3... and the end card start (one per photo). */
  cuts: number[];
  shots: { sourceId: string; fx: number | null; fy: number | null; motion: "closeup" | "punch" | "drift" | "pullback"; lines: string[]; green: number }[];
  label: string;
  endLines: string[];
}

/** Same sentence split as the vidIQ voice (integrations/vidiq.ts splitSentences): one voice line per sentence. */
const splitSentences = (script: string) =>
  (script.replace(/\s+/g, " ").trim().match(/[^.!?]+[.!?]+["')]*|[^.!?]+$/g) ?? []).map((x) => x.trim()).filter(Boolean);

/** The last spoken line, read over the end card. */
export const STORY_CALL: Record<Language, string> = {
  en: "Call Marva for a free inspection.",
  es: "Llama a Marva para una inspección gratis.",
};

/**
 * What the voice says (George, Dec 14 2026: stories need a voice over). The words of each photo, read as
 * sentences, then the call to action over the end card. `shots[k]` = how many sentences photo k has, so
 * the photos can change exactly when the voice starts their words.
 */
export function storyScript(tip: StoryTip, closing: number, lang: Language): { script: string; shots: number[] } {
  const close = STORY_CLOSINGS[closing % STORY_CLOSINGS.length]![lang];
  const said = [...tip[lang], close].map((lines) => {
    const text = lines.map((l) => (lang === "es" ? applySpanishGlossary(l) : l).trim()).join(" ").replace(/\s+/g, " ");
    return /[.!?]["')]*$/.test(text) ? text : `${text}.`;
  });
  return { script: [...said, STORY_CALL[lang]].join(" "), shots: said.map((x) => splitSentences(x).length) };
}

/** Photo cuts from the voice's sentence start times: photo k+1 (or the end card) starts with its first sentence. */
export function storyCuts(shots: number[], lineStarts: number[], seconds: number): number[] | null {
  const cuts: number[] = [];
  let n = 0;
  for (const count of shots) {
    n += count;
    const t = lineStarts[n];
    if (t === undefined || !Number.isFinite(t)) return null;
    cuts.push(Math.round(t * 1000) / 1000);
  }
  const ok = cuts[0]! >= 1.2 && cuts.every((c, i) => i === 0 || c - cuts[i - 1]! >= 1.2) && cuts.at(-1)! <= seconds;
  return ok ? cuts : null;
}

/** What the video server makes. Close-up points are found by the video server (fx/fy null = the most detailed spot). */
export function storyPlan(input: {
  sourceIds: string[]; lines: string[][]; lang: Language; music: { sourceId: string; beatPeriod: number; beatPhase: number };
  logoSourceId: string; voiceSourceId: string; cuts: number[]; n: number;
}): MarvaStoryPlan {
  const { lang } = input;
  return {
    kind: "marva_story",
    voiceSourceId: input.voiceSourceId, musicSourceId: input.music.sourceId, logoSourceId: input.logoSourceId,
    beatPeriod: Math.min(1.5, Math.max(0.25, input.music.beatPeriod || 0.5)), musicPhase: Math.max(0, input.music.beatPhase || 0),
    // The music sits under the voice, as in the sample George approved (Dec 14).
    musicVolume: 0.22,
    cuts: input.cuts,
    shots: input.sourceIds.map((sourceId, i) => ({
      sourceId, fx: null, fy: null,
      // The motions rotate from story to story, so two stories never move the same way.
      motion: MOTIONS[(i + input.n) % MOTIONS.length]!,
      lines: input.lines[i]!,
      green: input.lines[i]!.length - 1,
    })),
    label: lang === "es" ? "CONSEJO PARA TU CASA" : "HOMEOWNER TIP",
    endLines: lang === "es" ? ["INSPECCIÓN GRATIS", "956-217-9989", "MARVAROOFING.COM"] : ["FREE INSPECTION", "956-217-9989", "MARVAROOFING.COM"],
  };
}

export const whyLabel = (s: Pick<StorySlot, "topic" | "why">) =>
  s.why === "roof system" ? TOPIC_LABEL[s.topic] : s.why.startsWith("weather") ? `Weather (${s.why.slice(9)})` : s.why.startsWith("season") ? `Season (${s.why.slice(8)})` : "Homeowner tip";
