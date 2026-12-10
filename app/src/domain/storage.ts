// Keeping the video server's disk from filling up (George, Dec 10, 2026).
// Pure rules: given what the video server holds and what the Studio still needs, which files may go.
// George: "when it's 70% full, clear the oldest". Finished reels that went out stay unless
// their Drive backup is confirmed, so old reels can come back as reruns.

import type { MediaItem, Post } from "./types.ts";

export interface StoredSource { id: string; bytes: number; created: number; used: number; isImage: boolean; isAudio: boolean }
export interface StoredRender { id: string; bytes: number; created: number; status: string; published: boolean; outBytes: number }
export interface StorageReport {
  total: number; used: number; free: number; percent: number;
  dirs: Record<string, number>;
  sources: StoredSource[]; renders: StoredRender[];
}

export interface StorageSettings {
  /** Clean up once the disk is more than this full (percent). */
  limitPercent: number;
}
export const DEFAULT_STORAGE: StorageSettings = { limitPercent: 70 };
export const LIMIT_CHOICES = [60, 65, 70, 75, 80] as const;
/** Each cleanup goes this far below the line, so it doesn't run again a few minutes later. */
export const MARGIN_PERCENT = 5;
/** Past this, with nothing safe left to delete, a person must look. */
export const ALARM_PERCENT = 85;

const DAY = 86_400_000;
/** A file read in the last few days may be about to be used again. */
export const RECENT_DAYS = 3;
/** The public copy of a posted video is kept this long after its post time (platforms fetch it once). */
export const OUT_KEEP_DAYS = 7;

export type CleanupKind = "work_copy" | "unused_render" | "skipped_file" | "raw_copy" | "backed_up_reel";
export const KIND_LABEL: Record<CleanupKind, string> = {
  work_copy: "public copies of videos already posted",
  unused_render: "reels nobody used",
  skipped_file: "copies of files the Studio skipped",
  raw_copy: "copies of raw Drive footage (they come back from Drive when needed)",
  backed_up_reel: "posted reels already saved in Google Drive",
};

export interface CleanupItem { kind: CleanupKind; id: string; bytes: number; mediaId?: string }
export interface CleanupPlan {
  needed: boolean;
  /** Bytes to free to get to the line minus the margin. */
  goal: number;
  sources: string[]; renders: string[]; outs: string[];
  items: CleanupItem[];
  bytes: number;
  /** Still over the line after everything safe is gone. */
  short: boolean;
}

const OPEN_POST = new Set(["drafting", "needs_fix", "ready_for_review", "approved", "sending", "failed"]);

/**
 * Oldest first within each step, cheapest loss first across steps:
 * 1. public copies of posted videos (the reel itself stays), 2. reels no post uses,
 * 3. copies of files the Studio skipped, 4. raw footage copies (Drive has the original),
 * 5. posted reels whose Google Drive copy is confirmed.
 * Never: sounds and the intro/outro/logo kit, files a person uploaded straight to the Studio,
 * photos still in use, files an open post needs, anything read in the last few days.
 */
export function planCleanup(input: {
  report: StorageReport;
  media: MediaItem[];
  posts: Post[];
  settings: StorageSettings;
  now: number;
  /** Render job ids whose Google Drive copy is confirmed. */
  backedUp?: Set<string>;
}): CleanupPlan {
  const { report, media, posts, settings, now } = input;
  const target = Math.max(0, settings.limitPercent - MARGIN_PERCENT) / 100;
  const needed = report.percent > settings.limitPercent;
  const goal = needed ? Math.max(0, report.used - target * report.total) : 0;
  const empty: CleanupPlan = { needed, goal, sources: [], renders: [], outs: [], items: [], bytes: 0, short: false };
  if (!needed) return empty;

  const recent = now - RECENT_DAYS * DAY;
  const jobPosts = new Map<string, Post[]>();
  const sourceInPost = new Set<string>();
  const openMedia = new Set<string>();
  for (const p of posts) {
    if (p.mediaRef?.startsWith("job:") && p.status !== "rejected") jobPosts.set(p.mediaRef.slice(4), [...(jobPosts.get(p.mediaRef.slice(4)) ?? []), p]);
    if (p.mediaRef?.startsWith("source:")) sourceInPost.add(p.mediaRef.slice(7));
    if (OPEN_POST.has(p.status) || (p.status === "scheduled" && Date.parse(p.scheduledFor ?? "") > now - DAY)) for (const id of p.mediaIds) openMedia.add(id);
  }
  const wentOut = (p: Post) => (p.status === "published" || p.status === "scheduled") && Date.parse(p.scheduledFor ?? p.updatedAt) < now - OUT_KEEP_DAYS * DAY;
  const bySource = new Map(media.filter((m) => m.sourceId).map((m) => [m.sourceId!, m]));

  const steps: CleanupItem[][] = [[], [], [], [], []];
  for (const r of report.renders) {
    if (r.status === "queued" || r.status === "rendering") continue;
    const users = jobPosts.get(r.id) ?? [];
    if (!users.length) {
      if (r.created * 1000 < recent && r.bytes + r.outBytes > 0) steps[1]!.push({ kind: "unused_render", id: r.id, bytes: r.bytes + r.outBytes });
      continue;
    }
    if (!users.every(wentOut)) continue;
    if (r.outBytes > 0) steps[0]!.push({ kind: "work_copy", id: r.id, bytes: r.outBytes });
    if (input.backedUp?.has(r.id) && r.bytes > 0) steps[4]!.push({ kind: "backed_up_reel", id: r.id, bytes: r.bytes });
  }
  for (const s of report.sources) {
    const m = bySource.get(s.id);
    // Only copies of Drive files the library knows: sounds, the kit and uploads stay.
    if (!m || s.isAudio || m.driveFileId.startsWith("upload:") || s.used * 1000 >= recent || sourceInPost.has(s.id) || openMedia.has(m.id)) continue;
    if (m.status === "rejected" || m.status === "failed") steps[2]!.push({ kind: "skipped_file", id: s.id, bytes: s.bytes, mediaId: m.id });
    else if (m.status === "selected" && m.kind === "video" && !s.isImage) steps[3]!.push({ kind: "raw_copy", id: s.id, bytes: s.bytes, mediaId: m.id });
  }
  const ages = new Map<string, number>([...report.renders.map((r) => [r.id, r.created] as const), ...report.sources.map((s) => [s.id, s.used] as const)]);
  const age = (id: string) => ages.get(id) ?? 0;
  const items: CleanupItem[] = [];
  let bytes = 0;
  for (const step of steps) {
    for (const it of step.sort((a, b) => age(a.id) - age(b.id))) {
      if (bytes >= goal) break;
      items.push(it);
      bytes += it.bytes;
    }
  }
  return {
    needed, goal, items, bytes, short: bytes < goal,
    sources: items.filter((i) => i.kind === "skipped_file" || i.kind === "raw_copy").map((i) => i.id),
    renders: items.filter((i) => i.kind === "unused_render" || i.kind === "backed_up_reel").map((i) => i.id),
    outs: items.filter((i) => i.kind === "work_copy").map((i) => i.id),
  };
}

export const gb = (bytes: number) => `${(bytes / 1e9).toFixed(1)} GB`;

/** One line for the log and the page: what a cleanup freed. */
export function cleanupSummary(items: CleanupItem[]): string {
  const by = new Map<CleanupKind, { n: number; bytes: number }>();
  for (const i of items) {
    const x = by.get(i.kind) ?? { n: 0, bytes: 0 };
    by.set(i.kind, { n: x.n + 1, bytes: x.bytes + i.bytes });
  }
  return [...by].map(([k, x]) => `${x.n} ${KIND_LABEL[k]} (${gb(x.bytes)})`).join("; ") || "nothing";
}
