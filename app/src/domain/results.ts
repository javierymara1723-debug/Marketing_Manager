// "What's working": per-post numbers turned into decisions (George, Dec 6 2026: "record post/reel
// performance ... to make educated decisions"). Pure functions; app/src/performance.ts reads and saves.
//
// Platforms count differently (a Facebook reel play is not a TikTok view), so every item is scored
// against the typical (median) item of its own platform and kind: 1.0 = typical, 2.0 = twice the views.
// Groups (topic, language, time of day...) are compared on the median of those scores.
import type { MediaItem, Post } from "./types.ts";
import type { Language, Platform } from "./rules.ts";
import { youtubeTitle } from "./rules.ts";
import { dayOf, langFromText, topicFromSystems, topicFromText, TOPIC_LABEL, TIMEZONE, type Topic } from "./planner.ts";
import type { StatKind, StatNetwork, StatRow } from "../integrations/metricoolStats.ts";

/** The posting-volume test George approved Dec 6: 2 English + 2 Spanish a day for 4 weeks. */
export const VOLUME_TEST = { start: "2026-12-07", end: "2027-01-03", label: "2 + 2 a day" } as const;
/** Items younger than this are still collecting views, so they don't count toward findings. */
export const MATURE_DAYS = 3;
/** A group needs at least this many items before it's compared. */
export const MIN_GROUP = 3;

const WHERE: Partial<Record<Platform, { network: StatNetwork; kind: StatKind }>> = {
  facebook_reel: { network: "facebook", kind: "reel" },
  facebook_post: { network: "facebook", kind: "post" },
  tiktok_video: { network: "tiktok", kind: "video" },
  youtube_short: { network: "youtube", kind: "video" },
};

const NETWORK_LABEL: Record<string, string> = {
  "facebook:reel": "Facebook reels",
  "facebook:post": "Facebook posts",
  "tiktok:video": "TikTok",
  "youtube:video": "YouTube Shorts",
};

const norm = (s: string) => s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, " ").trim();
const head = (s: string, n = 40) => norm(s).slice(0, n);

/** When a Studio post went (or goes) out. */
const postTime = (p: Post) => Date.parse(p.scheduledFor ?? p.approvedAt ?? p.updatedAt);

/** True when the published words are the Studio post's words. */
function sameWords(row: StatRow, p: Post): boolean {
  const text = norm(row.text);
  if (!text) return false;
  const keys = [head(p.body), head(p.text), head(p.title), head(p.hook), head(youtubeTitle(p.body, p.hook, p.title))].filter((k) => k.length >= 12);
  return keys.some((k) => text.includes(k) || k.includes(text.slice(0, 40)));
}

/**
 * Links each published item to the Studio post it came from: same platform, the words match, and it
 * went out within 3 hours of the post's time. Items with no match were made elsewhere.
 */
export function matchStats(rows: StatRow[], posts: Post[]): StatRow[] {
  const taken = new Set(rows.map((r) => r.postId).filter(Boolean));
  const candidates = posts.filter((p) => ["scheduled", "published", "sending"].includes(p.status) && WHERE[p.platform]);
  return rows.map((row) => {
    if (row.postId) return row;
    const at = row.publishedAt ? Date.parse(row.publishedAt) : NaN;
    let best: { post: Post; gap: number } | null = null;
    for (const p of candidates) {
      const w = WHERE[p.platform]!;
      if (w.network !== row.network || (row.network === "facebook" && w.kind !== row.kind) || taken.has(p.id)) continue;
      if (!sameWords(row, p)) continue;
      const gap = Number.isFinite(at) ? Math.abs(at - postTime(p)) : 0;
      if (gap > 3 * 3600e3) continue;
      if (!best || gap < best.gap) best = { post: p, gap };
    }
    if (!best) return row;
    taken.add(best.post.id);
    return { ...row, postId: best.post.id };
  });
}

// ---------------------------------------------------------------- summary

export interface Scored {
  row: StatRow;
  where: string;
  /** Views compared with the typical item on the same platform (1 = typical). */
  score: number;
  topic: Topic | null;
  language: Language;
  timeOfDay: string;
  fromStudio: boolean;
  hook: string;
}

export interface Group { label: string; posts: number; score: number; views: number }
export interface Finding { kind: "more" | "less" | "info"; text: string }

export interface Results {
  from: string;
  to: string;
  items: number;
  matured: number;
  networks: { label: string; posts: number; views: number; typicalViews: number; avgWatchSeconds: number | null; clicks: number | null }[];
  findings: Finding[];
  groups: Record<"topic" | "language" | "timeOfDay" | "platform" | "source", Group[]>;
  top: Shown[];
  bottom: Shown[];
  volumeTest: { label: string; start: string; end: string; before: Period; during: Period } | null;
}
export interface Shown { where: string; when: string | null; text: string; views: number | null; score: number; url: string | null; fromStudio: boolean }
export interface Period { days: number; posts: number; postsPerDay: number; views: number; viewsPerDay: number; typicalViewsPerPost: number }

export const median = (xs: number[]): number => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};
const round = (n: number, d = 1) => Math.round(n * 10 ** d) / 10 ** d;

function hourCT(iso: string): number {
  return Number(new Intl.DateTimeFormat("en-US", { timeZone: TIMEZONE, hour: "numeric", hourCycle: "h23" }).format(new Date(iso)));
}
export function timeOfDay(iso: string | null): string {
  if (!iso) return "Unknown";
  const h = hourCT(iso);
  return h < 12 ? "Morning (before noon)" : h < 15 ? "Midday (12-3 PM)" : h < 18 ? "Afternoon (3-6 PM)" : "Evening (after 6 PM)";
}

/** Scores every item against the typical item of its own platform. */
export function scoreAll(rows: StatRow[], posts: Map<string, Post>, media: Map<string, MediaItem>): Scored[] {
  const withViews = rows.filter((r) => r.views !== null);
  const typical = new Map<string, number>();
  for (const key of new Set(withViews.map((r) => `${r.network}:${r.kind}`)))
    typical.set(key, median(withViews.filter((r) => `${r.network}:${r.kind}` === key).map((r) => r.views!)));
  return withViews.map((row) => {
    const key = `${row.network}:${row.kind}`;
    const post = row.postId ? posts.get(row.postId) : undefined;
    const topic = post ? topicFromSystems(post.mediaIds.map((id) => media.get(id)?.roofSystem ?? null)) ?? topicFromText(post.body) : topicFromText(row.text);
    return {
      row,
      where: NETWORK_LABEL[key] ?? key,
      score: (row.views ?? 0) / Math.max(1, typical.get(key) ?? 1),
      topic,
      language: post?.language ?? langFromText(row.text),
      timeOfDay: timeOfDay(row.publishedAt),
      fromStudio: Boolean(post),
      hook: post?.hook || post?.title || row.text.split("\n")[0]!.slice(0, 120),
    };
  });
}

function groupBy(items: Scored[], key: (s: Scored) => string | null): Group[] {
  const m = new Map<string, Scored[]>();
  for (const s of items) {
    const k = key(s);
    if (k) m.set(k, [...(m.get(k) ?? []), s]);
  }
  return [...m].map(([label, xs]) => ({ label, posts: xs.length, score: round(median(xs.map((x) => x.score)), 2), views: xs.reduce((n, x) => n + (x.row.views ?? 0), 0) }))
    .sort((a, b) => b.score - a.score);
}

const times = (score: number) => (score >= 1 ? `${round(score)}×` : `${Math.round(score * 100)}%`);

/** Plain-language calls: what to make more of and less of, only where there's enough to go on. */
function decide(name: string, groups: Group[]): Finding[] {
  const enough = groups.filter((g) => g.posts >= MIN_GROUP);
  if (enough.length < 2) return [];
  const best = enough[0]!;
  const worst = enough[enough.length - 1]!;
  const out: Finding[] = [];
  if (best.score >= 1.2) out.push({ kind: "more", text: `${name}: ${best.label} gets ${times(best.score)} the views of a typical post (${best.posts} posts). Make more of it.` });
  if (worst.score <= 0.8 && worst !== best) out.push({ kind: "less", text: `${name}: ${worst.label} gets ${times(worst.score)} of a typical post's views (${worst.posts} posts). Make less of it, or change how it's done.` });
  return out;
}

function period(items: StatRow[], fromDay: string, toDay: string): Period {
  const inRange = items.filter((r) => r.publishedAt && dayOf(Date.parse(r.publishedAt)) >= fromDay && dayOf(Date.parse(r.publishedAt)) <= toDay);
  const days = Math.max(1, Math.round((Date.parse(toDay) - Date.parse(fromDay)) / 86400e3) + 1);
  const views = inRange.reduce((n, r) => n + (r.views ?? 0), 0);
  return {
    days, posts: inRange.length, postsPerDay: round(inRange.length / days), views, viewsPerDay: Math.round(views / days),
    typicalViewsPerPost: Math.round(median(inRange.map((r) => r.views ?? 0))),
  };
}

export function summarize(input: { rows: StatRow[]; posts: Post[]; media: MediaItem[]; now: number; days: number }): Results {
  const { now, days } = input;
  const to = dayOf(now);
  const fromIso = new Date(now - days * 86400e3).toISOString();
  const rows = input.rows.filter((r) => (r.publishedAt ?? "") >= fromIso);
  const posts = new Map(input.posts.map((p) => [p.id, p]));
  const media = new Map(input.media.map((m) => [m.id, m]));
  const scored = scoreAll(rows, posts, media);
  const mature = scored.filter((s) => s.row.publishedAt && now - Date.parse(s.row.publishedAt) >= MATURE_DAYS * 86400e3);

  const groups = {
    topic: groupBy(mature, (s) => (s.topic ? TOPIC_LABEL[s.topic] : null)),
    language: groupBy(mature, (s) => (s.language === "es" ? "Spanish" : "English")),
    timeOfDay: groupBy(mature, (s) => s.timeOfDay),
    platform: groupBy(mature, (s) => s.where),
    source: groupBy(mature, (s) => (s.fromStudio ? "Made in the Studio" : "Made elsewhere")),
  };

  const networks = [...new Set(scored.map((s) => s.where))].map((label) => {
    const xs = scored.filter((s) => s.where === label);
    const watch = xs.map((s) => s.row.avgWatchSeconds).filter((v): v is number => v !== null && v > 0);
    const clicks = xs.map((s) => s.row.clicks).filter((v): v is number => v !== null);
    return {
      label, posts: xs.length, views: xs.reduce((n, s) => n + (s.row.views ?? 0), 0),
      typicalViews: Math.round(median(xs.map((s) => s.row.views ?? 0))),
      avgWatchSeconds: watch.length ? round(watch.reduce((a, b) => a + b, 0) / watch.length) : null,
      clicks: clicks.length ? clicks.reduce((a, b) => a + b, 0) : null,
    };
  }).sort((a, b) => b.views - a.views);

  const findings: Finding[] = [
    ...decide("Topic", groups.topic),
    ...decide("Language", groups.language),
    ...decide("Time of day", groups.timeOfDay),
    ...decide("Platform", groups.platform),
  ];
  if (!findings.length)
    findings.push({ kind: "info", text: `Not enough posts yet for a fair comparison. A group needs ${MIN_GROUP} posts that are at least ${MATURE_DAYS} days old.` });

  const show = (s: Scored): Shown => ({ where: s.where, when: s.row.publishedAt, text: s.hook, views: s.row.views, score: round(s.score, 2), url: s.row.url, fromStudio: s.fromStudio });
  const ranked = [...mature].sort((a, b) => b.score - a.score);

  // The volume test: the same number of days before it started, against the days since.
  let volumeTest: Results["volumeTest"] = null;
  if (to >= VOLUME_TEST.start) {
    const end = to < VOLUME_TEST.end ? to : VOLUME_TEST.end;
    const length = Math.round((Date.parse(end) - Date.parse(VOLUME_TEST.start)) / 86400e3) + 1;
    const beforeEnd = new Date(Date.parse(VOLUME_TEST.start) - 86400e3).toISOString().slice(0, 10);
    const beforeStart = new Date(Date.parse(VOLUME_TEST.start) - length * 86400e3).toISOString().slice(0, 10);
    const all = input.rows;
    volumeTest = { label: VOLUME_TEST.label, start: VOLUME_TEST.start, end: VOLUME_TEST.end, before: period(all, beforeStart, beforeEnd), during: period(all, VOLUME_TEST.start, end) };
  }

  return {
    from: dayOf(Date.parse(fromIso)), to, items: scored.length, matured: mature.length, networks, findings, groups,
    top: ranked.slice(0, 5).map(show), bottom: ranked.slice(-5).reverse().map(show), volumeTest,
  };
}
