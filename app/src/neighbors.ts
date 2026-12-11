// The Neighbors page (George, Dec 9 2026): finds local roof conversations, writes a reply in English or
// Spanish, and counts what a person posted. It never posts anything itself: no platform allows that for
// groups, and a business that automates comments gets its Page or account restricted.
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import type { Repository } from "./db/repository.ts";
import {
  CHANNELS, CHANNEL_LABEL, SEARCH_WORDS, channelOf, countReplies, finishReply, looksRelevant, neighborhoodReply, neighborsLink, parseFeed, parseGroup,
  replyPrompt, searchLink, REPLY_SYSTEM, type Channel, type Group, type LoggedReply, type ReplyDraft,
} from "./domain/neighbors.ts";
import { PHONE, type Violation } from "./domain/rules.ts";
import { readStormState, stormGroupPrompt, stormWhat, STORM_KEY, type Storm } from "./domain/storm.ts";
import { cityFor } from "./domain/autopilot.ts";
import { dayOf } from "./domain/planner.ts";

/** A storm stays on the Neighbors page this long after its warning ends. */
const STORM_SHOW_HOURS = 72;

export const SETTINGS_KEY = "neighbors";
export const FOUND_KEY = "neighbors_found";
export const LOG_KEY = "neighbors_log";
const KEEP_FOUND = 300;
const KEEP_LOG = 2000;
const SCAN_EVERY_MS = 60 * 60e3;
const MAX_GROUPS = 40;
const MAX_FEEDS = 20;

export interface Feed { id: string; url: string; label: string }
export interface NeighborsSettings { groups: Group[]; feeds: Feed[]; lastScanAt: string | null; lastScanNote: string | null }
export interface Found {
  id: string; channel: Channel; title: string; text: string; url: string;
  foundAt: string; published: string | null; status: "new" | "replied" | "skipped";
}

export const ReplySchema = z.object({
  worthReplying: z.boolean(),
  why: z.string().describe("One short line: why this is or isn't worth a reply."),
  language: z.enum(["en", "es"]),
  reply: z.string().describe("The reply to paste, or empty when not worth replying."),
});

export interface ReplyWriter { write(system: string, prompt: string): Promise<ReplyDraft> }

/** The real writer: one low-effort Claude call. */
export function claudeReplyWriter(claude: { structured: (o: { system: string; prompt: string; schema: typeof ReplySchema; effort: "low"; maxTokens: number }) => Promise<z.infer<typeof ReplySchema>> }): ReplyWriter {
  return { write: (system, prompt) => claude.structured({ system, prompt, schema: ReplySchema, effort: "low", maxTokens: 2000 }) };
}

/** Only Google Alerts feeds are read: they are public, made for this, and can't point the Studio anywhere else. */
export function feedUrlOk(url: string): boolean {
  try {
    const u = new URL(url.trim());
    return u.protocol === "https:" && /^(www\.)?google\.com$/.test(u.hostname) && u.pathname.startsWith("/alerts/feeds/");
  } catch { return false; }
}

export interface NeighborsDeps {
  repo: Repository;
  writer?: ReplyWriter | null;
  fetch?: typeof fetch;
  log?: (m: string) => void;
  now?: () => number;
}

export class Neighbors {
  private d: NeighborsDeps;
  private chain: Promise<unknown> = Promise.resolve();
  private scanning = false;
  constructor(deps: NeighborsDeps) { this.d = deps; }
  private now() { return (this.d.now ?? Date.now)(); }
  private iso() { return new Date(this.now()).toISOString(); }

  /** Writes one setting at a time so two clicks don't lose each other. */
  private update<T>(key: string, empty: T, change: (v: T) => T, actor: string): Promise<T> {
    const run = this.chain.then(async () => {
      const next = change(((await this.d.repo.getSetting(key)) as T | null) ?? empty);
      await this.d.repo.setSetting(key, next, actor);
      return next;
    });
    this.chain = run.catch(() => {});
    return run;
  }

  async settings(): Promise<NeighborsSettings> {
    const s = (await this.d.repo.getSetting(SETTINGS_KEY)) as Partial<NeighborsSettings> | null;
    return { groups: s?.groups ?? [], feeds: s?.feeds ?? [], lastScanAt: s?.lastScanAt ?? null, lastScanNote: s?.lastScanNote ?? null };
  }
  private found(): Promise<Found[]> { return this.d.repo.getSetting(FOUND_KEY).then((v) => (v as Found[] | null) ?? []); }
  private log(): Promise<LoggedReply[]> { return this.d.repo.getSetting(LOG_KEY).then((v) => (v as LoggedReply[] | null) ?? []); }

  async addGroup(url: string, name: string, actor: string): Promise<NeighborsSettings> {
    const g = parseGroup(url, name, randomUUID());
    if (!g) throw new Error("Paste the group's link from the address bar, like https://www.facebook.com/groups/... or https://www.reddit.com/r/RGV/.");
    return this.update<NeighborsSettings>(SETTINGS_KEY, await this.settings(), (s) => {
      if (s.groups.some((x) => x.url === g.url)) return s;
      if ((s.groups ?? []).length >= MAX_GROUPS) throw new Error(`Up to ${MAX_GROUPS} groups. Remove one first.`);
      return { ...s, groups: [...(s.groups ?? []), g] };
    }, actor);
  }

  async removeGroup(id: string, actor: string) {
    return this.update<NeighborsSettings>(SETTINGS_KEY, await this.settings(), (s) => ({ ...s, groups: (s.groups ?? []).filter((g) => g.id !== id) }), actor);
  }

  async addFeed(url: string, label: string, actor: string) {
    if (!feedUrlOk(url)) throw new Error("That isn't a Google Alerts feed link. In Google Alerts, set Deliver to: RSS feed, then right-click the orange RSS icon and copy the link.");
    const f: Feed = { id: randomUUID(), url: url.trim(), label: label.trim().slice(0, 80) || "Google Alert" };
    const s = await this.update<NeighborsSettings>(SETTINGS_KEY, await this.settings(), (s) => {
      if ((s.feeds ?? []).some((x) => x.url === f.url)) return s;
      if ((s.feeds ?? []).length >= MAX_FEEDS) throw new Error(`Up to ${MAX_FEEDS} alert feeds. Remove one first.`);
      return { ...s, feeds: [...(s.feeds ?? []), f] };
    }, actor);
    void this.scan(true).catch(() => {});
    return s;
  }

  async removeFeed(id: string, actor: string) {
    return this.update<NeighborsSettings>(SETTINGS_KEY, await this.settings(), (s) => ({ ...s, feeds: (s.feeds ?? []).filter((f) => f.id !== id) }), actor);
  }

  /** Reads every alert feed (at most hourly unless forced) and keeps new posts that look like roof talk. */
  async scan(force = false): Promise<{ added: number; errors: string[] } | null> {
    const s = await this.settings();
    if (!s.feeds.length || this.scanning) return null;
    if (!force && s.lastScanAt && this.now() - Date.parse(s.lastScanAt) < SCAN_EVERY_MS) return null;
    this.scanning = true;
    try {
      const f = this.d.fetch ?? fetch;
      const errors: string[] = [];
      const entries: Found[] = [];
      for (const feed of s.feeds) {
        try {
          const res = await f(feed.url, { signal: AbortSignal.timeout(15_000), headers: { Accept: "application/atom+xml, application/rss+xml, text/xml" } });
          if (!res.ok) { errors.push(`${feed.label}: ${res.status}`); continue; }
          const xml = (await res.text()).slice(0, 2_000_000);
          for (const e of parseFeed(xml)) {
            if (!looksRelevant(`${e.title} ${e.text}`)) continue;
            entries.push({
              id: createHash("sha256").update(e.url).digest("hex").slice(0, 16), channel: channelOf(e.url), title: e.title, text: e.text, url: e.url,
              foundAt: this.iso(), published: e.published, status: "new",
            });
          }
        } catch (err) { errors.push(`${feed.label}: ${(err as Error).message}`); }
      }
      let added = 0;
      await this.update<Found[]>(FOUND_KEY, [], (all) => {
        const seen = new Set(all.map((x) => x.id));
        const fresh = entries.filter((e) => !seen.has(e.id) && (seen.add(e.id), true));
        added = fresh.length;
        return [...fresh, ...all].slice(0, KEEP_FOUND);
      }, "neighbors");
      const note = errors.length ? `Couldn't read: ${errors.join("; ")}` : null;
      await this.update<NeighborsSettings>(SETTINGS_KEY, s, (cur) => ({ ...cur, lastScanAt: this.iso(), lastScanNote: note }), "neighbors");
      if (added) this.d.log?.(`found ${added} new conversation${added === 1 ? "" : "s"}`);
      return { added, errors };
    } finally { this.scanning = false; }
  }

  /** Writes a reply to a pasted post. Nothing is posted. */
  async draft(input: { text: string; channel: Channel; note?: string }): Promise<ReplyDraft & { problems: Violation[]; link: string }> {
    if (input.text.trim().length < 10) throw new Error("Paste the post you want to answer first.");
    const d = this.d.writer ? await this.d.writer.write(REPLY_SYSTEM, replyPrompt(input)) : neighborhoodReply(input);
    const { reply, problems } = d.worthReplying ? finishReply(d) : { reply: "", problems: [] };
    return { ...d, reply, problems, link: neighborsLink(input.channel) };
  }

  /** The latest NWS warning that counted, while it's recent enough to talk about. */
  async storm(): Promise<(Storm & { what: string }) | null> {
    const st = readStormState(await this.d.repo.getSetting(STORM_KEY).catch(() => null));
    const s = st.latest;
    if (!s || this.now() - Date.parse(s.ends) > STORM_SHOW_HOURS * 3600e3) return null;
    return { ...s, what: stormWhat(s) };
  }

  /** A post for local groups after a storm (a person posts it, only where the group allows business posts). */
  async stormDraft(): Promise<ReplyDraft & { problems: Violation[]; link: string }> {
    const s = await this.storm();
    if (!s) throw new Error("No recent storm warning for the Valley.");
    const d: ReplyDraft = this.d.writer
      ? await this.d.writer.write(REPLY_SYSTEM, stormGroupPrompt(s, cityFor(dayOf(this.now()), 0)))
      : {
          worthReplying: true, why: "The National Weather Service issued a local warning.", language: "en",
          reply: `The National Weather Service issued a ${s.event.toLowerCase()} for ${s.counties.join(", ")}. From the ground, look for loose shingles or storm debris, and take photos of changes you can see safely. We're Marva Roofing in Edinburg. Call ${PHONE} if you'd like a free inspection.`,
        };
    const { reply, problems } = finishReply({ ...d, worthReplying: true });
    return { ...d, worthReplying: true, reply, problems, link: neighborsLink("facebook_group") };
  }

  async posted(input: { channel: Channel; url?: string | null; foundId?: string | null }, by: string) {
    const entry: LoggedReply = { at: this.iso(), channel: input.channel, by, url: input.url?.trim() || null };
    await this.update<LoggedReply[]>(LOG_KEY, [], (log) => [entry, ...log].slice(0, KEEP_LOG), by);
    if (input.foundId) await this.mark(input.foundId, "replied", by);
    return { ok: true };
  }

  async mark(id: string, status: Found["status"], actor: string) {
    await this.update<Found[]>(FOUND_KEY, [], (all) => all.map((x) => (x.id === id ? { ...x, status } : x)), actor);
    return { ok: true };
  }

  async view() {
    const [s, found, log, storm] = await Promise.all([this.settings(), this.found(), this.log(), this.storm()]);
    return {
      settings: s, storm,
      channels: CHANNELS.map((c) => ({ id: c, label: CHANNEL_LABEL[c], link: c === "instagram" || c === "other" ? null : neighborsLink(c) })),
      checklist: s.groups.map((g) => ({ ...g, searches: (g.channel === "nextdoor" ? ["roofer", "techo"] : SEARCH_WORDS).map((w) => ({ word: w, url: searchLink(g, w) })) })),
      found: found.filter((x) => x.status === "new").slice(0, 30),
      week: countReplies(log, this.now(), 7),
      recent: log.slice(0, 10),
    };
  }
}

