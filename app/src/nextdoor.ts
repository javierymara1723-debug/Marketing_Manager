// Nextdoor Business Page posts (George, Dec 9 2026: "Yes, build the safe setup"; Dec 11: page is set up).
// Tuesday, Thursday and Saturday from 10 AM Central, one post: the newest English Facebook photo post that
// already went out (so it has passed every check), with a neighborly sign-off and the tracked website link.
// With Nextdoor's Publish API connected it posts by itself; without it, the Neighbors page shows the same
// text to paste by hand.
import type { Repository } from "./db/repository.ts";
import type { Post } from "./domain/types.ts";
import { dayOf } from "./domain/planner.ts";
import { neighborsLink } from "./domain/neighbors.ts";
import { authorizeUrl, businessProfile, createPost, exchangeCode, type NextdoorApp } from "./integrations/nextdoor.ts";

export const ND_KEY = "nextdoor";
export const ND_LOG_KEY = "nextdoor_log";
export const ND_DAYS = [2, 4, 6]; // Tue, Thu, Sat
export const ND_FROM_HOUR = 10;
const SOURCE_DAYS = 4;
const SIGN_OFF = "Marva Roofing, family- and veteran-owned in Edinburg, serving the whole Valley. Free inspection: 956-217-9989.";

export interface NdSettings {
  clientId: string | null;
  clientSecret: string | null;
  token: string | null;
  expiresAt: string | null;
  profileId: string | null;
  profileName: string | null;
  on: boolean;
  connectedBy: string | null;
  connectedAt: string | null;
}
export interface NdLogEntry { day: string; at: string; postId: string; link: string | null; error: string | null; how: "api" | "by_hand" }

const EMPTY: NdSettings = { clientId: null, clientSecret: null, token: null, expiresAt: null, profileId: null, profileName: null, on: true, connectedBy: null, connectedAt: null };

const ct = (t: number) => {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: "America/Chicago", weekday: "short", hour: "numeric", hourCycle: "h23" }).formatToParts(new Date(t));
  const wd = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(parts.find((p) => p.type === "weekday")!.value);
  return { weekday: wd, hour: Number(parts.find((p) => p.type === "hour")!.value) };
};

/** The words that go on Nextdoor: the Facebook post's own text (no tags), and who we are. */
export function nextdoorText(p: Pick<Post, "body">): string {
  const body = p.body.replace(/(^|\s)#[\p{L}\d_]+/gu, "").replace(/[ \t]+\n/g, "\n").trim();
  return `${body}\n\n${SIGN_OFF}`;
}

export interface NextdoorDeps {
  repo: Repository;
  /** Makes a post's photo public for Nextdoor ("source:<id>"). */
  publish: (mediaRef: string) => Promise<string>;
  redirectUri: string;
  fetch?: typeof fetch;
  log?: (m: string) => void;
  now?: () => number;
}

export class NextdoorPoster {
  private d: NextdoorDeps;
  private running = false;
  constructor(d: NextdoorDeps) { this.d = d; }
  private now() { return (this.d.now ?? Date.now)(); }

  async settings(): Promise<NdSettings> {
    return { ...EMPTY, ...((await this.d.repo.getSetting(ND_KEY).catch(() => null)) as Partial<NdSettings> | null ?? {}) };
  }
  private async save(s: NdSettings, actor: string) { await this.d.repo.setSetting(ND_KEY, s, actor); }
  async log(): Promise<NdLogEntry[]> { return ((await this.d.repo.getSetting(ND_LOG_KEY).catch(() => null)) as NdLogEntry[] | null) ?? []; }
  private app(s: NdSettings): NextdoorApp | null {
    return s.clientId && s.clientSecret ? { clientId: s.clientId, clientSecret: s.clientSecret, redirectUri: this.d.redirectUri } : null;
  }
  private connected(s: NdSettings) {
    return Boolean(s.token && s.profileId && s.expiresAt && Date.parse(s.expiresAt) > this.now());
  }

  /** The client id and secret Nextdoor emails after approving the application. */
  async saveApp(clientId: string, clientSecret: string, actor: string) {
    const id = clientId.trim(), secret = clientSecret.trim();
    if (!/^[\w.\-]{4,200}$/.test(id) || !/^[\w.\-+/=]{8,300}$/.test(secret)) throw new Error("That doesn't look like Nextdoor's client id and client secret. Copy them again from Nextdoor's email.");
    const s = await this.settings();
    await this.save({ ...s, clientId: id, clientSecret: secret, token: null, profileId: null, profileName: null }, actor);
  }

  async connectUrl(): Promise<string> {
    const app = this.app(await this.settings());
    if (!app) throw new Error("Paste the client id and secret from Nextdoor first.");
    return authorizeUrl(app);
  }

  /** Back from Nextdoor's sign-in: keeps the token and the Business Page to post from. */
  async finishConnect(code: string, actor: string): Promise<string> {
    const s = await this.settings();
    const app = this.app(s);
    if (!app) throw new Error("Paste the client id and secret from Nextdoor first.");
    const f = this.d.fetch ?? fetch;
    const t = await exchangeCode(app, code, f, this.now());
    const profile = await businessProfile(t.accessToken, f);
    if (!profile) throw new Error("Nextdoor didn't list a profile for this account.");
    await this.save({ ...s, token: t.accessToken, expiresAt: t.expiresAt, profileId: profile.id, profileName: profile.name, connectedBy: actor, connectedAt: new Date(this.now()).toISOString() }, actor);
    this.d.log?.(`connected as ${profile.name}${profile.business ? "" : " (not a business profile)"}`);
    return profile.name;
  }

  async set(on: boolean, actor: string) { const s = await this.settings(); await this.save({ ...s, on }, actor); return this.view(); }
  async disconnect(actor: string) { const s = await this.settings(); await this.save({ ...s, token: null, expiresAt: null, profileId: null, profileName: null }, actor); return this.view(); }

  /** Today's post, if today is a Nextdoor day and something fresh went out on Facebook. */
  private async pick(): Promise<Post | null> {
    const now = this.now();
    const used = new Set((await this.log()).map((x) => x.postId));
    const from = now - SOURCE_DAYS * 86400e3;
    const posts = (await this.d.repo.listPosts("scheduled"))
      .filter((p) => p.platform === "facebook_post" && p.language === "en" && p.mediaRef?.startsWith("source:") && p.scheduledFor
        && Date.parse(p.scheduledFor) <= now && Date.parse(p.scheduledFor) >= from && !used.has(p.id))
      .sort((a, b) => Date.parse(b.scheduledFor!) - Date.parse(a.scheduledFor!));
    return posts[0] ?? null;
  }

  private isPostingTime() {
    const { weekday, hour } = ct(this.now());
    return ND_DAYS.includes(weekday) && hour >= ND_FROM_HOUR;
  }

  /** Every tick: on a Nextdoor day, post once (API connected) or leave the text for a person. */
  async run(): Promise<string | null> {
    if (this.running) return null;
    this.running = true;
    try {
      const s = await this.settings();
      if (!s.on || !this.connected(s) || !this.isPostingTime()) return null;
      const day = dayOf(this.now());
      const log = await this.log();
      if (log.some((x) => x.day === day && !x.error)) return null;
      if (log.filter((x) => x.day === day && x.error).length >= 3) return null;
      const p = await this.pick();
      if (!p) return null;
      const entry: NdLogEntry = { day, at: new Date(this.now()).toISOString(), postId: p.id, link: null, error: null, how: "api" };
      try {
        const media = [await this.d.publish(p.mediaRef!)];
        entry.link = await createPost(s.token!, { profileId: s.profileId!, body: nextdoorText(p), media, link: neighborsLink("nextdoor") }, this.d.fetch ?? fetch) || null;
        this.d.log?.(`posted ${p.id} ${entry.link ?? ""}`);
      } catch (err) {
        entry.error = (err as Error).message;
        this.d.log?.(`post failed: ${entry.error}`);
      }
      await this.d.repo.setSetting(ND_LOG_KEY, [entry, ...log].slice(0, 300), "nextdoor");
      return entry.error ? null : entry.link ?? "posted";
    } finally { this.running = false; }
  }

  /** A person posted today's text by hand (no API yet). */
  async postedByHand(postId: string, actor: string) {
    const log = await this.log();
    await this.d.repo.setSetting(ND_LOG_KEY, [{ day: dayOf(this.now()), at: new Date(this.now()).toISOString(), postId, link: null, error: null, how: "by_hand" as const }, ...log].slice(0, 300), actor);
    return { ok: true };
  }

  async view() {
    const s = await this.settings();
    const log = await this.log();
    const day = dayOf(this.now());
    const doneToday = log.some((x) => x.day === day && !x.error);
    const connected = this.connected(s);
    const p = !connected && this.isPostingTime() && !doneToday ? await this.pick() : null;
    return {
      hasApp: Boolean(s.clientId && s.clientSecret), connected, on: s.on, profileName: s.profileName, expiresAt: s.expiresAt,
      redirectUri: this.d.redirectUri, days: "Tuesday, Thursday and Saturday from 10 AM",
      // Without the API: today's text to paste on the Business Page.
      today: p ? { postId: p.id, text: nextdoorText(p), mediaId: p.mediaIds[0] ?? null, link: neighborsLink("nextdoor") } : null,
      recent: log.slice(0, 8),
    };
  }
}
