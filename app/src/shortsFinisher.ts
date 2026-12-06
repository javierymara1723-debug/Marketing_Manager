// Runs on its own schedule inside the Studio: finds Marva's new Private Shorts, fixes every
// setting, then makes them Public. Replaces the Claude chat task, so it works with no one watching.
import type { Repository } from "./db/repository.ts";
import { detectLanguage, finishProblems, needsSettingsUpdate, finishShort, SHORTS_CATEGORY, skipReason } from "./domain/shortsFinish.ts";
import { openToken, sealToken, YoutubeClient, type OAuthApp } from "./integrations/youtube.ts";

export const YT_TOKEN_KEY = "youtube_refresh_token";
export const YT_LAST_RUN_KEY = "youtube_last_run";

export interface FinishResult {
  id: string;
  title: string;
  url: string;
  outcome: "published" | "held" | "updated" | "failed";
  note?: string;
}
export interface FinishRun {
  at: string;
  channel?: string;
  results: FinishResult[];
  error?: string;
}

export interface FinisherDeps {
  repo: Repository;
  oauth: OAuthApp | null;
  secret: string;
  log?: (m: string) => void;
  fetch?: typeof fetch;
  now?: () => number;
}

export class ShortsFinisher {
  private running = false;
  private d: FinisherDeps;
  constructor(d: FinisherDeps) {
    this.d = d;
  }

  get configured() {
    return this.d.oauth !== null;
  }

  async connected(): Promise<boolean> {
    return typeof (await this.d.repo.getSetting(YT_TOKEN_KEY)) === "string";
  }

  async saveToken(refreshToken: string, actor: string) {
    await this.d.repo.setSetting(YT_TOKEN_KEY, sealToken(refreshToken, this.d.secret), actor);
  }

  async disconnect(actor: string) {
    await this.d.repo.setSetting(YT_TOKEN_KEY, null, actor);
  }

  async status() {
    return {
      configured: this.configured,
      connected: await this.connected(),
      lastRun: ((await this.d.repo.getSetting(YT_LAST_RUN_KEY)) as FinishRun | null) ?? null,
    };
  }

  /** One-off wording fix on a video's description (e.g. a glossary term), nothing else changes. */
  async replaceText(id: string, from: string, to: string) {
    const sealed = await this.d.repo.getSetting(YT_TOKEN_KEY);
    if (!this.d.oauth || typeof sealed !== "string") throw new Error("YouTube is not connected.");
    const yt = new YoutubeClient(this.d.oauth, openToken(sealed, this.d.secret), this.d.fetch);
    const r = await yt.replaceInDescription(id, from, to);
    if (r.changed) {
      await this.d.repo.addEvent({ subject: "post", subjectId: `youtube:${id}`, from: "text", to: "text", actor: "system", note: `"${from}" -> "${to}"`, at: new Date(this.d.now?.() ?? Date.now()).toISOString() });
      this.d.log?.(`text fix on https://youtube.com/shorts/${id}: "${from}" -> "${to}"`);
    }
    return r;
  }

  /** Brings an already-posted Short up to today's settings (category, languages, AI = No, paid promotion = No). */
  async applySettings(id: string) {
    const sealed = await this.d.repo.getSetting(YT_TOKEN_KEY);
    if (!this.d.oauth || typeof sealed !== "string") throw new Error("YouTube is not connected.");
    const yt = new YoutubeClient(this.d.oauth, openToken(sealed, this.d.secret), this.d.fetch);
    const v = (await yt.recentUploads((await yt.channel()).uploads, 50)).find((x) => x.id === id);
    const language = v ? detectLanguage(v) : "en";
    const r = await yt.applyStandardSettings(id, SHORTS_CATEGORY, language);
    this.d.log?.(`settings on https://youtube.com/shorts/${id}: Entertainment, ${language}, AI no${r.paidPromotionError ? `, paid promotion not set (${r.paidPromotionError})` : ", paid promotion no"}`);
    return { id, language, ...r };
  }

  /** One pass. Safe to call any time; overlapping calls are skipped. */
  async run(): Promise<FinishRun | null> {
    if (!this.d.oauth || this.running) return null;
    const sealed = await this.d.repo.getSetting(YT_TOKEN_KEY);
    if (typeof sealed !== "string") return null;
    this.running = true;
    const run: FinishRun = { at: new Date(this.d.now?.() ?? Date.now()).toISOString(), results: [] };
    try {
      const yt = new YoutubeClient(this.d.oauth, openToken(sealed, this.d.secret), this.d.fetch);
      const ch = await yt.channel();
      run.channel = ch.title;
      for (const v of await yt.recentUploads(ch.uploads)) {
        // Shorts that went Public before Dec 6's settings (Entertainment, languages, AI/paid = No) get them once.
        if (needsSettingsUpdate(v, this.d.now?.())) {
          const url = `https://youtube.com/shorts/${v.id}`;
          try {
            const r = await yt.applyStandardSettings(v.id, SHORTS_CATEGORY, detectLanguage(v));
            run.results.push({ id: v.id, title: v.title, url, outcome: "updated", note: r.paidPromotionError ? `Paid promotion not set: ${r.paidPromotionError}` : undefined });
          } catch (err) {
            run.results.push({ id: v.id, title: v.title, url, outcome: "failed", note: (err as Error).message });
          }
          continue;
        }
        if (skipReason(v, this.d.now?.()) !== null) continue;
        const f = finishShort(v);
        const url = `https://youtube.com/shorts/${v.id}`;
        const problems = finishProblems(f);
        try {
          // Settings are always fixed; the Short only goes Public when every check passes.
          await yt.update(v.id, { ...f, privacyStatus: problems.length ? "private" : "public" });
          run.results.push(problems.length
            ? { id: v.id, title: f.title, url, outcome: "held", note: `Kept Private: ${problems.join(" ")}` }
            : { id: v.id, title: f.title, url, outcome: "published" });
          await this.d.repo.addEvent({ subject: "post", subjectId: `youtube:${v.id}`, from: "private", to: problems.length ? "private" : "public", actor: "system", note: f.title, at: run.at });
        } catch (err) {
          run.results.push({ id: v.id, title: f.title, url, outcome: "failed", note: (err as Error).message });
        }
      }
    } catch (err) {
      run.error = (err as Error).message;
    } finally {
      this.running = false;
    }
    for (const r of run.results) this.d.log?.(`${r.outcome}: ${r.title} ${r.url}${r.note ? ` (${r.note})` : ""}`);
    if (run.error) this.d.log?.(`error: ${run.error}`);
    // Keep the last run that did something (or failed), so the page shows useful news.
    if (run.results.length || run.error || !(await this.d.repo.getSetting(YT_LAST_RUN_KEY)))
      await this.d.repo.setSetting(YT_LAST_RUN_KEY, run, "system");
    return run;
  }
}
