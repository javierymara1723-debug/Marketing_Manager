// Video server disk (George, Dec 10, 2026): checked on every tick; past the line, the oldest files that are safe
// to lose are deleted until the disk is a little under it. Raw footage copies come back from Drive when needed
// (Pipeline.live). Nothing a waiting post or render needs is touched.

import type { Repository } from "./db/repository.ts";
import {
  ALARM_PERCENT, cleanupSummary, DEFAULT_STORAGE, gb, LIMIT_CHOICES, planCleanup,
  type CleanupItem, type StorageReport, type StorageSettings,
} from "./domain/storage.ts";

export const STORAGE_KEY = "storage";
export const STORAGE_LOG_KEY = "storage_log";
/** sourceId -> mediaId of raw footage copies deleted from the video server; Drive still has them. */
export const EVICTED_KEY = "evicted_sources";
/** Render job ids whose Google Drive copy is confirmed (filled by the Drive backup). */
export const BACKED_UP_KEY = "backed_up_renders";

export interface StorageRun { at: string; percentBefore: number; percentAfter: number; freed: number; summary: string; short: boolean; error?: string }

export interface StorageDeps {
  repo: Repository;
  renderer: {
    storage(): Promise<StorageReport | null>;
    deleteFiles(lists: { sources: string[]; renders: string[]; outs: string[] }): Promise<{ sources: string[]; renders: string[]; outs: string[]; kept: string[]; freed: number; percent: number }>;
  };
  log?: (msg: string) => void;
  now?: () => number;
}

export function readStorageSettings(v: unknown): StorageSettings {
  const x = (v ?? {}) as Partial<StorageSettings>;
  const limit = Number(x.limitPercent);
  return { limitPercent: (LIMIT_CHOICES as readonly number[]).includes(limit) ? limit : DEFAULT_STORAGE.limitPercent };
}

export class Storage {
  private d: StorageDeps;
  private running: Promise<unknown> | null = null;
  private last: { at: number; report: StorageReport } | null = null;

  constructor(d: StorageDeps) {
    this.d = d;
  }
  private now() {
    return this.d.now?.() ?? Date.now();
  }
  private log(m: string) {
    this.d.log?.(m);
  }

  async settings(): Promise<StorageSettings> {
    return readStorageSettings(await this.d.repo.getSetting(STORAGE_KEY).catch(() => null));
  }
  async set(change: Partial<StorageSettings>, actor: string): Promise<StorageSettings> {
    const next = readStorageSettings({ ...(await this.settings()), ...change });
    await this.d.repo.setSetting(STORAGE_KEY, { ...next, changedBy: actor, changedAt: new Date(this.now()).toISOString() }, actor);
    return next;
  }

  private async history(): Promise<StorageRun[]> {
    return ((await this.d.repo.getSetting(STORAGE_LOG_KEY).catch(() => null)) ?? []) as StorageRun[];
  }

  /** Every tick: read the disk; past the line, delete what's safe. One run at a time. */
  run(): Promise<unknown> {
    if (!this.running) this.running = this.runOnce().finally(() => (this.running = null));
    return this.running;
  }

  private async runOnce() {
    const report = await this.d.renderer.storage();
    if (!report) return { skipped: "video server not updated yet" };
    this.last = { at: this.now(), report };
    const settings = await this.settings();
    const [media, posts, backed] = await Promise.all([
      this.d.repo.listMedia(), this.d.repo.listPosts(),
      this.d.repo.getSetting(BACKED_UP_KEY).catch(() => null),
    ]);
    const plan = planCleanup({ report, media, posts, settings, now: this.now(), backedUp: new Set((backed ?? []) as string[]) });
    if (!plan.needed) return { percent: report.percent, cleaned: false };
    if (!plan.items.length) {
      // Over the line with nothing safe to delete: note it once a day, not every 10 minutes.
      const [last] = await this.history();
      if (last && last.freed === 0 && last.short && this.now() - Date.parse(last.at) < 86_400_000) return { percent: report.percent, cleaned: false, short: true };
    }
    let run: StorageRun;
    try {
      // Record what is about to go before it goes: a restart in between must still be able to bring footage back.
      await this.markEvicted(plan.items.filter((i) => i.mediaId && plan.sources.includes(i.id)));
      const res = plan.items.length ? await this.d.renderer.deleteFiles({ sources: plan.sources, renders: plan.renders, outs: plan.outs }) : null;
      if (res?.kept.length) await this.unmarkEvicted(res.kept);
      const gone = new Set([...(res?.sources ?? []), ...(res?.renders ?? []), ...(res?.outs ?? [])]);
      const done = plan.items.filter((i) => gone.has(i.id));
      run = {
        at: new Date(this.now()).toISOString(), percentBefore: report.percent, percentAfter: res?.percent ?? report.percent,
        freed: res?.freed ?? 0, summary: cleanupSummary(done), short: plan.short,
      };
    } catch (err) {
      run = { at: new Date(this.now()).toISOString(), percentBefore: report.percent, percentAfter: report.percent, freed: 0, summary: "nothing", short: plan.short, error: (err as Error).message };
    }
    this.log(`cleanup at ${run.percentBefore}% (line ${settings.limitPercent}%): freed ${gb(run.freed)}, now ${run.percentAfter}%: ${run.summary}${run.error ? `; error ${run.error}` : ""}${run.short && run.percentAfter >= ALARM_PERCENT ? "; NOTHING SAFE LEFT TO DELETE" : ""}`);
    await this.d.repo.setSetting(STORAGE_LOG_KEY, [run, ...(await this.history())].slice(0, 30), "system");
    return { percent: run.percentAfter, cleaned: true, freed: run.freed };
  }

  private async markEvicted(items: CleanupItem[]) {
    if (!items.length) return;
    const map = ((await this.d.repo.getSetting(EVICTED_KEY).catch(() => null)) ?? {}) as Record<string, string>;
    for (const i of items) map[i.id] = i.mediaId!;
    await this.d.repo.setSetting(EVICTED_KEY, map, "system");
  }
  private async unmarkEvicted(ids: string[]) {
    const map = ((await this.d.repo.getSetting(EVICTED_KEY).catch(() => null)) ?? {}) as Record<string, string>;
    for (const id of ids) delete map[id];
    await this.d.repo.setSetting(EVICTED_KEY, map, "system");
  }

  /** For the Backups page: disk use now, the line, what's on the disk and the last cleanups. */
  async view() {
    const settings = await this.settings();
    const fresh = this.last && this.now() - this.last.at < 15 * 60e3 ? this.last.report : await this.d.renderer.storage().catch(() => null);
    if (fresh) this.last = { at: this.now(), report: fresh };
    const evicted = Object.keys(((await this.d.repo.getSetting(EVICTED_KEY).catch(() => null)) ?? {}) as Record<string, string>).length;
    return {
      settings,
      choices: LIMIT_CHOICES,
      alarmPercent: ALARM_PERCENT,
      disk: fresh
        ? {
            percent: fresh.percent, usedGb: +(fresh.used / 1e9).toFixed(1), totalGb: +(fresh.total / 1e9).toFixed(1), freeGb: +(fresh.free / 1e9).toFixed(1),
            rawGb: +((fresh.dirs.sources ?? 0) / 1e9).toFixed(1), reelsGb: +(((fresh.dirs.renders ?? 0) + (fresh.dirs.out ?? 0)) / 1e9).toFixed(1),
            reels: fresh.renders.filter((r) => r.status === "done" && r.bytes > 0).length,
          }
        : null,
      restorable: evicted,
      runs: (await this.history()).slice(0, 10),
    };
  }
}
