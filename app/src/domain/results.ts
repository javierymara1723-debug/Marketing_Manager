// "What's working": per-post numbers turned into decisions (George, Dec 6 2026: "record post/reel
// performance ... to make educated decisions"). Pure functions; app/src/performance.ts reads and saves.
//
// Compare each item with the typical performance of its platform and format. Watch time and actions
// carry more weight than views. Leads use verified, exact Studio post attribution.
import type { MediaItem, Post } from "./types.ts";
import type { Language, Platform } from "./rules.ts";
import { youtubeTitle } from "./rules.ts";
import { dayOf, langFromText, topicFromSystems, topicFromText, TOPIC_LABEL, TIMEZONE, type Topic } from "./planner.ts";
import { watchRatio, type StatKind, type StatNetwork, type StatRow } from "../integrations/metricoolStats.ts";
import { reelPostOfCampaign, type Lead } from "./leads.ts";

/** The posting-volume test George approved Dec 6: 2 English + 2 Spanish a day for 4 weeks. */
export const VOLUME_TEST = { start: "2026-12-07", end: "2027-01-03", label: "2 + 2 a day" } as const;
/** Items younger than this are still collecting views, so they don't count toward findings. */
export const MATURE_DAYS = 3;
/** A group needs at least this many items before it's compared. */
export const MIN_GROUP = 3;
export const REEL_LEAD_POINTS = 20;
const MAX_SIGNAL_POINTS = 4;

const WHERE: Partial<Record<Platform, { network: StatNetwork; kind: StatKind }>> = {
  facebook_reel: { network: "facebook", kind: "reel" },
  facebook_post: { network: "facebook", kind: "post" },
  instagram_reel: { network: "instagram", kind: "reel" },
  instagram_post: { network: "instagram", kind: "post" },
  tiktok_video: { network: "tiktok", kind: "video" },
  youtube_short: { network: "youtube", kind: "video" },
};

const NETWORK_LABEL: Record<string, string> = {
  "facebook:reel": "Facebook reels",
  "facebook:post": "Facebook posts",
  "instagram:reel": "Instagram reels",
  "instagram:post": "Instagram posts",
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
  if (text.length < 12) return false;
  const keys = [head(p.body), head(p.text), head(p.title), head(p.hook), head(youtubeTitle(p.body, p.hook, p.title))].filter((k) => k.length >= 12);
  return keys.some((k) => text.includes(k) || k.includes(text.slice(0, 40)));
}

/** Extracts the Studio post id from a Marva Roofing tracking link in the published copy. */
function taggedPostId(row: StatRow): string | null {
  for (const match of row.text.matchAll(/https:\/\/marvaroofing\.com\/[^\s<>"']+/gi)) {
    const link = new URL(match[0].replace(/&amp;/g, "&").replace(/[.,;!?\])]+$/, ""));
    if (link.searchParams.get("utm_source") !== row.network || link.searchParams.get("utm_medium") !== "social") continue;
    const id = reelPostOfCampaign(link.searchParams.get("utm_campaign") ?? "");
    if (id) return id;
  }
  return null;
}

/** Links published items by a verified caption tag, a stored match, or matching words and time. */
export function matchStats(rows: StatRow[], posts: Post[]): StatRow[] {
  const candidates = posts.filter((p) => ["scheduled", "published", "sending"].includes(p.status) && WHERE[p.platform]);
  const byId = new Map(candidates.map((post) => [post.id, post]));
  const taken = new Set<string>();
  const linked = new Map<StatRow, string>();
  const reserve = (row: StatRow, id: string | null) => {
    if (id && !taken.has(id) && !linked.has(row)) {
      taken.add(id);
      linked.set(row, id);
    }
  };
  for (const row of rows) {
    const tag = taggedPostId(row);
    const post = tag && byId.get(tag);
    const platform = post ? WHERE[post.platform] : null;
    if (platform?.network === row.network && platform.kind === row.kind && row.kind !== "post") reserve(row, tag);
  }
  for (const row of rows) reserve(row, row.postId);

  return rows.map((row) => {
    const id = linked.get(row);
    if (id) return { ...row, postId: id };
    const at = row.publishedAt ? Date.parse(row.publishedAt) : NaN;
    let best: { post: Post; gap: number } | null = null;
    for (const p of candidates) {
      const w = WHERE[p.platform]!;
      if (w.network !== row.network || w.kind !== row.kind || taken.has(p.id)) continue;
      if (!sameWords(row, p)) continue;
      const gap = Number.isFinite(at) ? Math.abs(at - postTime(p)) : 0;
      if (gap > 3 * 3600e3) continue;
      if (!best || gap < best.gap) best = { post: p, gap };
    }
    if (!best) return { ...row, postId: null };
    taken.add(best.post.id);
    return { ...row, postId: best.post.id };
  });
}

// ---------------------------------------------------------------- summary

export interface Scored {
  row: StatRow;
  where: string;
  /** Performance points from available platform metrics and exact leads. */
  score: number;
  baseScore: number | null;
  watchRatio: number | null;
  leads: number;
  topic: Topic | null;
  language: Language;
  timeOfDay: string;
  fromStudio: boolean;
  hook: string;
}

export interface Group { label: string; posts: number; score: number; views: number; leads: number }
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
  leadReels: Shown[];
  volumeTest: { label: string; start: string; end: string; before: Period; during: Period } | null;
}
export interface Shown {
  where: string;
  when: string | null;
  text: string;
  views: number | null;
  score: number;
  watchRatio: number | null;
  leads: number;
  url: string | null;
  fromStudio: boolean;
}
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

const platformKey = (row: StatRow): string => `${row.network}:${row.kind}`;
const known = (n: number | null): n is number => n !== null && Number.isFinite(n) && n >= 0;
const hasValues = (rows: number[]) => rows.some((n) => n > 0);

function actionsPerView(row: StatRow): number | null {
  const actions = row.socialActions ?? (row.comments === null && row.shares === null ? null : (row.comments ?? 0) + (row.shares ?? 0));
  const exposure = row.views ?? row.reach;
  // A single interaction on a tiny sample should not look like a large audience response.
  return actions !== null && exposure !== null ? actions / Math.max(20, exposure) : null;
}

/** Views carry one part of the score, average watch share three, and comments and shares two. */
export function scoreAll(
  rows: StatRow[],
  posts: Map<string, Post>,
  media: Map<string, MediaItem>,
  leadCounts: ReadonlyMap<string, number> = new Map(),
  matureBefore = Infinity,
): Scored[] {
  const signals = rows.map((row) => {
    const post = row.postId ? posts.get(row.postId) : undefined;
    const retention = row.watchRatio ?? watchRatio(row.avgWatchSeconds, post?.reelRecipe?.durationSeconds ?? null);
    return { row, post, retention, actions: actionsPerView(row) };
  });
  const baselines = new Map<string, { views: number; watch: number | null; actions: number | null }>();
  for (const key of new Set(rows.map(platformKey))) {
    const peers = signals.filter(({ row }) => platformKey(row) === key);
    const mature = peers.filter(({ row }) => row.publishedAt !== null && Date.parse(row.publishedAt) <= matureBefore);
    const typical = (metric: (entry: (typeof signals)[number]) => number | null): number[] => {
      const established = mature.map(metric).filter(known);
      return established.length ? established : peers.map(metric).filter(known);
    };
    const watch = typical((entry) => entry.retention);
    const actions = typical((entry) => entry.actions);
    baselines.set(key, {
      views: Math.max(1, median(typical(({ row }) => row.views))),
      watch: hasValues(watch) ? Math.max(0.05, median(watch)) : null,
      actions: hasValues(actions) ? Math.max(0.01, median(actions)) : null,
    });
  }

  const credited = new Set<string>();
  return signals.flatMap(({ row, post, retention, actions }): Scored[] => {
    const key = platformKey(row);
    const typical = baselines.get(key)!;
    const components = [
      { value: row.views, typical: typical.views, weight: 1 },
      { value: retention, typical: typical.watch, weight: 3 },
      { value: actions, typical: typical.actions, weight: 2 },
    ].filter((c) => known(c.value) && known(c.typical));
    const weight = components.reduce((sum, c) => sum + c.weight, 0);
    const baseScore = weight ? components.reduce((sum, c) => sum + c.weight * Math.min(MAX_SIGNAL_POINTS, c.value! / c.typical!), 0) / weight : null;
    const leads = post && !credited.has(post.id) ? leadCounts.get(post.id) ?? 0 : 0;
    if (leads && post) credited.add(post.id);
    if (baseScore === null && !leads) return [];
    const topic = post
      ? topicFromSystems([post.reelRecipe?.roofSystem ?? null]) ?? topicFromSystems(post.mediaIds.map((id) => media.get(id)?.roofSystem ?? null)) ?? topicFromText(post.body)
      : topicFromText(row.text);
    return [{
      row, baseScore, leads, watchRatio: retention,
      where: NETWORK_LABEL[key] ?? key,
      score: (baseScore ?? 0) + REEL_LEAD_POINTS * leads,
      topic,
      language: post?.language ?? langFromText(row.text),
      timeOfDay: timeOfDay(row.publishedAt),
      fromStudio: Boolean(post),
      hook: post?.hook || post?.title || row.text.split("\n")[0]!.slice(0, 120),
    }];
  });
}

function groupBy(items: Scored[], key: (s: Scored) => string | null): Group[] {
  const groups = new Map<string, Scored[]>();
  for (const item of items) {
    const label = key(item);
    if (label) groups.set(label, [...(groups.get(label) ?? []), item]);
  }
  // The median filters out platform outliers, while a rare lead still counts in full.
  return [...groups].map(([label, members]) => {
    const leads = members.reduce((sum, item) => sum + item.leads, 0);
    const views = members.reduce((sum, item) => sum + (item.row.views ?? 0), 0);
    const scores = members.map((item) => item.baseScore).filter(known);
    return { label, posts: members.length, score: round(median(scores) + REEL_LEAD_POINTS * leads, 2), views, leads };
  }).sort((a, b) => b.score - a.score);
}

/** Plain-language calls: what to make more of and less of, only where there's enough to go on. */
function decide(name: string, groups: Group[]): Finding[] {
  const enough = groups.filter((g) => g.posts >= MIN_GROUP);
  if (enough.length < 2) return [];
  const best = enough[0]!;
  const worst = enough[enough.length - 1]!;
  const out: Finding[] = [];
  if (best.score >= 1.2) out.push({ kind: "more", text: `${name} — ${best.label} scored ${best.score} points across ${best.posts} posts. Make more of it.` });
  if (worst.score <= 0.8 && worst !== best) out.push({ kind: "less", text: `${name} — ${worst.label} scored ${worst.score} points across ${worst.posts} posts. Change how it's made or post it less often.` });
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

export function summarize(input: {
  rows: StatRow[];
  posts: Post[];
  media: MediaItem[];
  now: number;
  days: number;
  leads?: readonly Pick<Lead, "at" | "postId">[];
}): Results {
  const { now, days } = input;
  const to = dayOf(now);
  const fromIso = new Date(now - days * 86400e3).toISOString();
  const rows = input.rows.filter((r) => (r.publishedAt ?? "") >= fromIso);
  const posts = new Map(input.posts.map((p) => [p.id, p]));
  const media = new Map(input.media.map((m) => [m.id, m]));
  const leadCounts = new Map<string, number>();
  for (const lead of input.leads ?? []) {
    const post = lead.postId ? posts.get(lead.postId) : undefined;
    const leadTime = Date.parse(lead.at);
    const postedAt = post ? postTime(post) : NaN;
    if (!post || !Number.isFinite(leadTime) || !Number.isFinite(postedAt) || lead.at < fromIso || leadTime > now || postedAt > leadTime) continue;
    if (!WHERE[post.platform] || WHERE[post.platform]?.kind === "post" || (post.status !== "published" && post.status !== "scheduled")) continue;
    leadCounts.set(post.id, (leadCounts.get(post.id) ?? 0) + 1);
  }

  const represented = new Set(rows.map((r) => r.postId));
  const leadsWithoutMetrics: StatRow[] = [];
  for (const postId of leadCounts.keys()) {
    if (represented.has(postId)) continue;
    const post = posts.get(postId)!;
    // Keep exact CRM results visible while a social analytics feed is delayed or unavailable.
    leadsWithoutMetrics.push({
      ...WHERE[post.platform]!, networkId: postId, postId, publishedAt: new Date(postTime(post)).toISOString(),
      text: post.body, url: null, views: null, reach: null, likes: null, comments: null, shares: null,
      clicks: null, avgWatchSeconds: null, fetchedAt: "",
    });
  }
  const matureBefore = now - MATURE_DAYS * 86400e3;
  const scored = scoreAll([...rows, ...leadsWithoutMetrics], posts, media, leadCounts, matureBefore);
  const mature = scored.filter(({ row }) => row.publishedAt && Date.parse(row.publishedAt) <= matureBefore);

  const groups = {
    topic: groupBy(mature, (s) => (s.topic ? TOPIC_LABEL[s.topic] : null)),
    language: groupBy(mature, (s) => (s.language === "es" ? "Spanish" : "English")),
    timeOfDay: groupBy(mature, (s) => s.timeOfDay),
    platform: groupBy(mature, (s) => s.where),
    source: groupBy(mature, (s) => (s.fromStudio ? "Made in the Studio" : "Made elsewhere")),
  };

  const measured = scored.filter((s) => s.row.fetchedAt);
  const networks = [...new Set(measured.map((s) => s.where))].map((label) => {
    const xs = measured.filter((s) => s.where === label);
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

  const show = (s: Scored): Shown => ({
    where: s.where, when: s.row.publishedAt, text: s.hook, views: s.row.views, score: round(s.score, 2),
    leads: s.leads, watchRatio: s.watchRatio, url: s.row.url, fromStudio: s.fromStudio,
  });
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
    top: ranked.slice(0, 5).map(show), bottom: ranked.slice(-5).reverse().map(show),
    leadReels: scored.filter((s) => s.leads > 0).sort((a, b) => b.score - a.score).map(show), volumeTest,
  };
}
