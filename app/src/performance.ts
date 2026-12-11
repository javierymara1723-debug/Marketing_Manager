// Reads each published post's and reel's numbers from Metricool, links them to the Studio post
// they came from, and keeps them, so "What's working" can show what to make more and less of.
import type { Repository } from "./db/repository.ts";
import type { StatRow } from "./integrations/metricoolStats.ts";
import type { Lead } from "./domain/leads.ts";
import { matchStats, summarize, type Results } from "./domain/results.ts";

export const STATS_RUN_KEY = "stats_last_run";
/** Numbers keep growing for a few weeks after posting, so each read looks this far back. */
export const LOOK_BACK_DAYS = 45;
/** How often Metricool is read (the VPS cron wakes the app every 10 minutes). */
export const EVERY_HOURS = 6;

export interface PerformanceDeps {
  repo: Repository;
  metricool: { stats(fromIso: string, toIso: string): Promise<{ rows: StatRow[]; errors: string[] }> };
  leads?: () => Promise<Lead[]>;
  log?: (m: string) => void;
  now?: () => number;
}

export class Performance {
  private running = false;
  private d: PerformanceDeps;
  constructor(deps: PerformanceDeps) {
    this.d = deps;
  }
  private now() { return (this.d.now ?? Date.now)(); }

  /** Reads Metricool when the last read is older than EVERY_HOURS (or always, when forced). */
  async collect(force = false): Promise<{ saved: number; errors: string[] } | null> {
    if (this.running) return null;
    this.running = true;
    try {
      const last = (await this.d.repo.getSetting(STATS_RUN_KEY)) as { at?: string } | null;
      const now = this.now();
      if (!force && last?.at && now - Date.parse(last.at) < EVERY_HOURS * 3600e3) return null;
      const { rows, errors } = await this.d.metricool.stats(new Date(now - LOOK_BACK_DAYS * 86400e3).toISOString(), new Date(now + 86400e3).toISOString());
      // Keep matches and values that a provider temporarily omits, such as watch time on inactive TikToks.
      const key = (row: StatRow) => `${row.network}:${row.networkId}`;
      const known = new Map((await this.d.repo.listStats(new Date(now - 400 * 86400e3).toISOString())).map((r) => [key(r), r]));
      const latest = new Map<string, StatRow>();
      for (const row of rows) {
        const id = key(row);
        const saved = known.get(id);
        // A second copy from the feed-post endpoint should not overwrite a reel.
        if (row.kind === "post" && (latest.get(id)?.kind === "reel" || saved?.kind === "reel")) continue;
        const prior = saved?.kind === row.kind ? saved : undefined;
        latest.set(id, prior ? {
          ...row, postId: prior.postId, publishedAt: row.publishedAt ?? prior.publishedAt, text: row.text || prior.text,
          url: row.url ?? prior.url, views: row.views ?? prior.views, reach: row.reach ?? prior.reach, likes: row.likes ?? prior.likes,
          comments: row.comments ?? prior.comments, shares: row.shares ?? prior.shares, clicks: row.clicks ?? prior.clicks,
          socialActions: row.socialActions ?? prior.socialActions,
          avgWatchSeconds: row.avgWatchSeconds ?? prior.avgWatchSeconds,
          watchRatio: row.watchRatio ?? (row.avgWatchSeconds === null || row.avgWatchSeconds === prior.avgWatchSeconds ? prior.watchRatio : null),
        } : row);
      }
      const matched = matchStats([...latest.values()], await this.d.repo.listPosts());
      await this.d.repo.upsertStats(matched);
      await this.d.repo.setSetting(STATS_RUN_KEY, { at: new Date(now).toISOString(), saved: matched.length, errors }, "system");
      this.d.log?.(`saved ${matched.length} items (${matched.filter((r) => r.postId).length} linked to Studio posts)${errors.length ? `; errors: ${errors.join(" | ")}` : ""}`);
      return { saved: matched.length, errors };
    } finally {
      this.running = false;
    }
  }

  async view(days = 28): Promise<Results & { lastRun: { at?: string; saved?: number; errors?: string[] } | null }> {
    const now = this.now();
    const [rows, posts, media, leads, last] = await Promise.all([
      this.d.repo.listStats(new Date(now - 120 * 86400e3).toISOString()),
      this.d.repo.listPosts(),
      this.d.repo.listMedia(),
      this.d.leads?.() ?? [],
      this.d.repo.getSetting(STATS_RUN_KEY),
    ]);
    const lastRun = last as { at?: string; saved?: number; errors?: string[] } | null;
    return { ...summarize({ rows, posts, media, leads, now, days }), lastRun };
  }
}
