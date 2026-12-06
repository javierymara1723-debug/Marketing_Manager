// Post and reel performance, read from Metricool's analytics (it already collects Facebook, TikTok
// and YouTube numbers for Marva's brand, so no extra connection is needed).
// Endpoints and field names follow Metricool's public API as used by the Airbyte Metricool connector:
//   /v2/analytics/reels/facebook, /stats/facebook/posts, /v2/analytics/posts/tiktok, /v2/analytics/posts/youtube
import { localToIso, TIMEZONE } from "./metricool.ts";

export type StatNetwork = "facebook" | "tiktok" | "youtube";
export type StatKind = "reel" | "post" | "video";

/** One published item on one network, as last measured. */
export interface StatRow {
  network: StatNetwork;
  kind: StatKind;
  networkId: string;
  publishedAt: string | null;
  text: string;
  url: string | null;
  /** Plays for videos; people reached for Facebook photo/text posts. */
  views: number | null;
  reach: number | null;
  likes: number | null;
  comments: number | null;
  shares: number | null;
  /** Link clicks (Facebook posts only). */
  clicks: number | null;
  avgWatchSeconds: number | null;
  /** The Studio post this row was matched to (null = made elsewhere or not matched yet). */
  postId: string | null;
  fetchedAt: string;
}

const num = (v: unknown): number | null => {
  const n = typeof v === "string" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
};

/** Metricool dates come as {dateTime, timezone}, local strings, epoch seconds or epoch ms. */
export function statDate(v: unknown): string | null {
  if (v == null || v === "") return null;
  if (typeof v === "object") {
    const o = v as { dateTime?: string; timezone?: string };
    return o.dateTime ? localToIso(o.dateTime, o.timezone ?? TIMEZONE) || null : null;
  }
  if (typeof v === "number" || /^\d+$/.test(String(v))) {
    const n = Number(v);
    return new Date(n < 1e12 ? n * 1000 : n).toISOString();
  }
  const s = String(v);
  if (/[zZ]|[+-]\d{2}:?\d{2}$/.test(s)) return new Date(s).toISOString();
  return localToIso(s.replace(" ", "T"), TIMEZONE) || null;
}

const rowsOf = (data: any): any[] => (Array.isArray(data) ? data : Array.isArray(data?.data) ? data.data : []);

export function facebookReels(data: unknown, fetchedAt: string): StatRow[] {
  return rowsOf(data).filter((r) => r?.reelId).map((r) => ({
    network: "facebook", kind: "reel", networkId: String(r.reelId), publishedAt: statDate(r.created),
    text: String(r.description ?? ""), url: r.reelUrl ?? null,
    views: num(r.blueReelsPlayCount), reach: num(r.postImpressionsUnique), likes: num(r.postVideoReactions),
    comments: null, shares: null, clicks: null, avgWatchSeconds: num(r.postVideoAvgTimeWatchedSeconds),
    postId: null, fetchedAt,
  }));
}

export function facebookPosts(data: unknown, fetchedAt: string): StatRow[] {
  return rowsOf(data).filter((r) => r?.postId).map((r) => {
    const reach = num(r.impressionsUnique);
    const plays = num(r.videoViews);
    return {
      network: "facebook", kind: "post", networkId: String(r.postId), publishedAt: statDate(r.created ?? r.timestamp),
      text: String(r.text ?? ""), url: r.link ?? null,
      views: plays && plays > 0 ? plays : reach, reach, likes: num(r.reactions), comments: num(r.comments),
      shares: num(r.shares), clicks: num(r.linkclicks ?? r.clicks), avgWatchSeconds: null, postId: null, fetchedAt,
    } satisfies StatRow;
  });
}

export function tiktokVideos(data: unknown, fetchedAt: string): StatRow[] {
  return rowsOf(data).filter((r) => r?.videoId).map((r) => ({
    network: "tiktok", kind: "video", networkId: String(r.videoId), publishedAt: statDate(r.createTime),
    text: String(r.videoDescription ?? r.title ?? ""), url: r.shareUrl ?? null,
    views: num(r.viewCount), reach: num(r.reach), likes: num(r.likeCount), comments: num(r.commentCount),
    shares: num(r.shareCount), clicks: null, avgWatchSeconds: num(r.averageTimeWatched), postId: null, fetchedAt,
  }));
}

export function youtubeVideos(data: unknown, fetchedAt: string): StatRow[] {
  return rowsOf(data).filter((r) => r?.videoId).map((r) => ({
    network: "youtube", kind: "video", networkId: String(r.videoId), publishedAt: statDate(r.publishedAt),
    text: String(r.title ?? ""), url: r.watchUrl ?? null,
    views: num(r.views), reach: null, likes: num(r.likes), comments: num(r.comments), shares: num(r.shares),
    clicks: null, avgWatchSeconds: num(r.averageViewDuration), postId: null, fetchedAt,
  }));
}

const ymd = (iso: string) => iso.slice(0, 10).replaceAll("-", "");
const local = (iso: string) => `${iso.slice(0, 10)}T00:00:00`;

/** The four reads, each one on its own so one failing network doesn't hide the others. */
export function statRequests(fromIso: string, toIso: string) {
  const range = new URLSearchParams({ from: local(fromIso), to: local(toIso), timezone: TIMEZONE });
  return [
    { name: "Facebook reels", path: `/v2/analytics/reels/facebook?${range}`, parse: facebookReels },
    { name: "Facebook posts", path: `/stats/facebook/posts?${new URLSearchParams({ start: ymd(fromIso), end: ymd(toIso) })}`, parse: facebookPosts },
    { name: "TikTok", path: `/v2/analytics/posts/tiktok?${range}`, parse: tiktokVideos },
    { name: "YouTube", path: `/v2/analytics/posts/youtube?${range}&postsType=publishedInRange`, parse: youtubeVideos },
  ] as const;
}
