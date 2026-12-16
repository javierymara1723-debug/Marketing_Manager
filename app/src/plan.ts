// The posting plan service: puts approved pieces into time slots, shows the calendar,
// and sends a day (or everything) to Metricool when a person says so.
//
// A "piece" is one batch from the guided flow: the same photos or video, in English
// and/or Spanish, for one or more platforms. Each language version takes one slot,
// and all its platforms go out at that slot's time.
// Planned = status "approved" with a time and not sent yet. Sending = pipeline.send.
import { STORY_PLATFORMS } from "./domain/stories.ts";
import { createHash, randomBytes } from "node:crypto";
import type { Repository } from "./db/repository.ts";
import type { Studio } from "./domain/studio.ts";
import { RuleError } from "./domain/studio.ts";
import type { Post } from "./domain/types.ts";
import type { Platform } from "./domain/rules.ts";
import { PLATFORM_RULES } from "./domain/platformRules.ts";
import type { MetricoolScheduled } from "./integrations/metricool.ts";
import {
  addDays, dayOf, dayProblems, freeTimeOn, moveOne, postsToMove, DEFAULT_SLOTS, langFromText, LEAD_MINUTES, PLAN_DAYS, placePiece, slotTimes,
  topicFromSystems, topicFromText, TOPIC_LABEL, TOPICS, type PlanEntry, type Topic,
} from "./domain/planner.ts";

export const PLAN_TOPICS_KEY = "plan_topics";
/** Post id -> the batch (piece) it was planned with. */
export const PLAN_PIECES_KEY = "plan_pieces";
const SENT = new Set(["sending", "scheduled", "published"]);

export interface PlannerDeps {
  repo: Repository;
  studio: Studio;
  pipeline: {
    approve(postId: string, actor: string, scheduledFor: string | null): Promise<Post>;
    send(postId: string): Promise<Post>;
  };
  /** Metricool's calendar (posts made by other tools count too). Optional: the plan works without it. */
  metricool?: {
    listScheduled(from: Date, to: Date): Promise<MetricoolScheduled[]>;
    moveScheduled?(id: string, iso: string): Promise<string>;
  };
  now?: () => number;
}

/** Same photos/video = same piece (the old rule, still used for posts planned before batches were recorded). */
export const pieceOf = (p: Pick<Post, "mediaIds">) =>
  "p" + createHash("sha1").update([...p.mediaIds].sort().join(",")).digest("hex").slice(0, 12);

/**
 * Which piece each post belongs to. A piece is one batch from the guided flow, recorded when it's
 * added to the plan, so two batches made from the same video stay two pieces (two rows, two slots).
 * Posts planned before that was recorded fall back to "same footage, made within 15 minutes".
 */
export function pieceResolver(posts: Post[], recorded: Record<string, string>): (p: Pick<Post, "id" | "mediaIds">) => string {
  const legacy = new Map<string, string>();
  const byMedia = new Map<string, Post[]>();
  for (const p of posts) {
    if (recorded[p.id]) continue;
    const k = pieceOf(p);
    if (!byMedia.has(k)) byMedia.set(k, []);
    byMedia.get(k)!.push(p);
  }
  for (const [k, ps] of byMedia) {
    ps.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    let n = 0, last = -Infinity;
    for (const p of ps) {
      const t = Date.parse(p.createdAt);
      if (t - last > 15 * 60e3 && last !== -Infinity) n++;
      last = t;
      legacy.set(p.id, n ? `${k}-${n}` : k);
    }
  }
  return (p) => recorded[p.id] ?? legacy.get(p.id) ?? pieceOf(p);
}

function platformOf(r: MetricoolScheduled, network: string): Platform | null {
  if (network === "facebook") return r.facebookType === "REEL" ? "facebook_reel" : r.facebookType === "STORY" ? "facebook_story" : "facebook_post";
  if (network === "instagram") return r.instagramType === "REEL" || r.instagramType === "TRIAL_REEL" ? "instagram_reel" : r.instagramType === "STORY" ? "instagram_story" : "instagram_post";
  return ({ gmb: "gbp_post", tiktok: "tiktok_video", youtube: "youtube_short", linkedin: "linkedin_post", pinterest: "pinterest_pin" } as Record<string, Platform>)[network] ?? null;
}

type External = PlanEntry & { text: string; draft: boolean; mcIds: string[] };

export interface CalendarItem {
  entry: string;
  piece: string;
  lang: "en" | "es";
  topic: Topic | null;
  topicLabel: string;
  at: string;
  state: "planned" | "sent" | "posted" | "other";
  /** Studio posts in this slot (one per platform). */
  posts: { id: string; platform: Platform; status: string; body: string }[];
  mediaId: string | null;
  text: string;
  draft?: boolean;
  /** Why this post should move (it breaks a spacing rule), if it should. */
  problem: string | null;
  /** The "Move it" button works on it (planned Studio posts and Metricool posts made elsewhere). */
  canMove: boolean;
}

export class Planner {
  private d: PlannerDeps;
  private lock: Promise<unknown> = Promise.resolve();
  constructor(d: PlannerDeps) {
    this.d = d;
  }
  private now() {
    return this.d.now?.() ?? Date.now();
  }
  /** One plan change at a time. */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.lock.then(fn, fn);
    this.lock = run.catch(() => {});
    return run;
  }

  private async recorded(): Promise<Record<string, string>> {
    return ((await this.d.repo.getSetting(PLAN_PIECES_KEY).catch(() => null)) ?? {}) as Record<string, string>;
  }
  private async resolver() {
    const [posts, rec] = await Promise.all([this.d.repo.listPosts(), this.recorded()]);
    return pieceResolver(posts, rec);
  }

  private async topics(): Promise<Record<string, Topic>> {
    return ((await this.d.repo.getSetting(PLAN_TOPICS_KEY).catch(() => null)) ?? {}) as Record<string, Topic>;
  }

  /** Studio posts grouped into entries, plus Metricool's other posts. */
  private async load(from: number, to: number) {
    const [posts, media, topics, rec] = await Promise.all([this.d.repo.listPosts(), this.d.repo.listMedia(), this.topics(), this.recorded()]);
    const pid = pieceResolver(posts, rec);
    const system = new Map(media.map((m) => [m.id, m.roofSystem]));
    const groups = new Map<string, Post[]>();
    for (const p of posts) {
      // Stories (George, Dec 14 2026) don't show in a feed: they never crowd posts or take a slot.
      if (STORY_PLATFORMS.includes(p.platform)) continue;
      const timed = p.status === "approved" ? !!p.scheduledFor : SENT.has(p.status) && !!p.scheduledFor;
      if (!timed) continue;
      const k = `${pid(p)}:${p.language}`;
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k)!.push(p);
    }
    const entries: PlanEntry[] = [];
    const postsOf = new Map<string, Post[]>();
    for (const [id, ps] of groups) {
      const piece = id.split(":")[0];
      const at = Math.min(...ps.map((p) => Date.parse(p.scheduledFor!)));
      entries.push({
        id, piece, lang: ps[0].language, media: ps[0].mediaIds, platforms: ps.map((p) => p.platform), at,
        topic: topics[piece] ?? topicFromSystems(ps[0].mediaIds.map((m) => system.get(m) ?? null)),
        fixed: ps.some((p) => SENT.has(p.status)),
      });
      postsOf.set(id, ps);
    }
    const ours = new Set(posts.map((p) => p.metricoolPostId).filter(Boolean));
    let others: External[] = [];
    let warning: string | null = null;
    if (this.d.metricool) {
      try {
        const rows = await this.d.metricool.listScheduled(new Date(from), new Date(to));
        // One post sent separately to several networks (same words, same time) counts once.
        for (const r of rows.filter((r) => !ours.has(r.id)).sort((a, b) => a.at.localeCompare(b.at))) {
          const at = Date.parse(r.at);
          const platforms = r.networks.map((n) => platformOf(r, n)).filter((x): x is Platform => !!x && !STORY_PLATFORMS.includes(x));
          if (!platforms.length && r.networks.length) continue;
          const twin = r.text.trim() && others.find((o) => o.text.trim() === r.text.trim() && Math.abs(o.at! - at) < 15 * 60e3);
          if (twin) { twin.mcIds.push(r.id); twin.platforms.push(...platforms); continue; }
          const id = `mc:${r.uuid}`;
          others.push({
            id, piece: id, lang: langFromText(r.text), media: [], at, fixed: true,
            topic: topics[id] ?? topicFromText(r.text), text: r.text, draft: r.draft, platforms, mcIds: [r.id],
          });
        }
      } catch (err) {
        warning = `Couldn't read Metricool's calendar (${(err as Error).message.slice(0, 120)}). Posts made outside the Studio aren't shown.`;
      }
    }
    return { entries, others, postsOf, posts, warning, pid };
  }

  private caps() {
    return Object.fromEntries(Object.entries(PLATFORM_RULES).map(([k, r]) => [k, r.maxPerDay])) as Record<Platform, number>;
  }
  private window() {
    const now = this.now();
    return { from: now - 24 * 3600e3, to: now + (PLAN_DAYS + 2) * 24 * 3600e3 };
  }

  /** Places one batch of posts (made together in the guided flow). Returns where each language went. */
  add(postIds: string[], actor: string) {
    return this.serial(async () => {
      const { from, to } = this.window();
      const mine = (await Promise.all(postIds.map((id) => this.d.repo.getPost(id)))).filter((p): p is Post => !!p);
      const ready = mine.filter((p) => p.status === "ready_for_review" || (p.status === "approved" && !SENT.has(p.status)));
      if (!ready.length) throw new RuleError("None of these posts is ready to plan.");
      // Record the batch, so it never merges with another batch made from the same video.
      const rec = await this.recorded();
      const batch = ready.map((p) => rec[p.id]).find(Boolean) ?? "b" + randomBytes(6).toString("hex");
      for (const p of ready) rec[p.id] = batch;
      await this.d.repo.setSetting(PLAN_PIECES_KEY, rec, actor);
      return this.placeAndSave(ready, await this.load(from, to), actor);
    });
  }

  private async placeAndSave(ready: Post[], all: Awaited<ReturnType<Planner["load"]>>, actor: string) {
    const topics = await this.topics();
    const media = new Map((await this.d.repo.listMedia()).map((m) => [m.id, m.roofSystem]));
    const byLang = new Map<string, Post[]>();
    for (const p of ready) {
      const k = `${all.pid(p)}:${p.language}`;
      if (!byLang.has(k)) byLang.set(k, []);
      byLang.get(k)!.push(p);
    }
    const piece: PlanEntry[] = [...byLang].map(([id, ps]) => ({
      id, piece: id.split(":")[0], lang: ps[0].language, media: ps[0].mediaIds, platforms: ps.map((p) => p.platform), at: null, fixed: false,
      topic: topics[id.split(":")[0]] ?? topicFromSystems(ps[0].mediaIds.map((m) => media.get(m) ?? null)),
    }));
    const others = [...all.entries.filter((e) => !byLang.has(e.id)), ...all.others];
    const placed = placePiece(piece, others, { now: this.now(), caps: this.caps() });
    if (!placed) throw new RuleError(`There's no room in the next ${PLAN_DAYS} days that keeps the posting rules. Send some days to Metricool first, or remove something from the plan.`);
    // Moved posts first (they're already approved), then the new ones.
    for (const [entryId, at] of placed) {
      if (byLang.has(entryId)) continue;
      for (const p of all.postsOf.get(entryId) ?? []) if (p.status === "approved") await this.d.studio.reschedule(p.id, "planner", new Date(at).toISOString());
    }
    for (const [entryId, ps] of byLang) {
      const at = new Date(placed.get(entryId)!).toISOString();
      for (const p of ps) {
        if (p.status === "approved") await this.d.studio.reschedule(p.id, actor, at);
        else await this.d.pipeline.approve(p.id, actor, at);
      }
    }
    return [...byLang.keys()].map((id) => ({ lang: id.split(":")[1], at: new Date(placed.get(id)!).toISOString() }));
  }

  /** Everything on one day (Studio posts and Metricool's own), for autopilot to plan around. */
  dayLineup(day: string) {
    return this.serial(async () => {
      const { from, to } = this.window();
      const all = await this.load(from, to);
      return [...all.entries, ...all.others].filter((e) => e.at !== null && dayOf(e.at) === day);
    });
  }

  /**
   * Autopilot already chose the times: record the piece (and its topic) and approve each post for
   * its language's time. Sending is the caller's job.
   */
  adopt(postIds: string[], at: Partial<Record<"en" | "es", string>>, topic: Topic, actor: string) {
    return this.serial(async () => {
      const posts = (await Promise.all(postIds.map((id) => this.d.repo.getPost(id)))).filter((p): p is Post => !!p);
      const rec = await this.recorded();
      const batch = posts.map((p) => rec[p.id]).find(Boolean) ?? "b" + randomBytes(6).toString("hex");
      for (const p of posts) rec[p.id] = batch;
      await this.d.repo.setSetting(PLAN_PIECES_KEY, rec, actor);
      const topics = await this.topics();
      topics[batch] = topic;
      await this.d.repo.setSetting(PLAN_TOPICS_KEY, topics, actor);
      const approved: Post[] = [];
      const errors: { post: Post; error: string }[] = [];
      for (const p of posts) {
        const when = at[p.language];
        if (!when || p.status !== "ready_for_review") continue;
        try {
          approved.push(await this.d.pipeline.approve(p.id, actor, when));
        } catch (err) {
          errors.push({ post: p, error: (err as Error).message });
        }
      }
      return { approved, errors };
    });
  }

  /** Planned pieces whose time is too close or past: placed again. */
  private async replaceMissed(actor: string) {
    const { from, to } = this.window();
    const all = await this.load(from, to);
    const soon = this.now() + LEAD_MINUTES * 60e3;
    const late = new Set(all.entries.filter((e) => !e.fixed && e.at! < soon).map((e) => e.piece));
    const moved: string[] = [];
    for (const piece of late) {
      const ps = all.posts.filter((p) => p.status === "approved" && all.pid(p) === piece);
      try {
        await this.placeAndSave(ps, await this.load(from, to), actor);
        moved.push(piece);
      } catch {
        for (const p of ps) await this.d.studio.unapprove(p.id, actor).catch(() => {});
      }
    }
    return moved.length;
  }

  /** The calendar: `days` days from `start` (YYYY-MM-DD, Central), every slot and every post. */
  view(start: string | null, days = 7) {
    return this.serial(async () => {
      const moved = await this.replaceMissed("planner");
      const first = start ?? dayOf(this.now());
      const from = slotTimes(first)[0] - 12 * 3600e3;
      const to = slotTimes(addDays(first, days))[0];
      const { entries, others, postsOf, warning } = await this.load(Math.min(from, this.now() - 24 * 3600e3), Math.max(to, this.window().to));
      const soon = this.now() + LEAD_MINUTES * 60e3;
      const canMove = (e: PlanEntry) => e.at! > soon && this.movable(e, postsOf.get(e.id) ?? []);
      const flags = new Map<string, string>();
      const item = (e: PlanEntry & { text?: string; draft?: boolean }): CalendarItem => {
        const ps = postsOf.get(e.id) ?? [];
        const state = e.piece.startsWith("mc:") ? "other" : ps.every((p) => p.status === "published") ? "posted" : e.fixed ? "sent" : "planned";
        return {
          entry: e.id, piece: e.piece, lang: e.lang, topic: e.topic, topicLabel: e.topic ? TOPIC_LABEL[e.topic] : "No topic", at: new Date(e.at!).toISOString(),
          state, posts: ps.map((p) => ({ id: p.id, platform: p.platform, status: p.status, body: p.body })), mediaId: e.media[0] ?? null,
          text: (e.text ?? ps[0]?.body ?? "").slice(0, 160), draft: e.draft,
          problem: flags.get(e.id) ?? null, canMove: canMove(e),
        };
      };
      const everything = [...entries, ...others];
      const out = [];
      for (let i = 0; i < days; i++) {
        const day = addDays(first, i);
        const lineup = everything.filter((e) => dayOf(e.at!) === day).sort((a, b) => a.at! - b.at!);
        const slots = slotTimes(day, DEFAULT_SLOTS).map((t) => new Date(t).toISOString());
        for (const [id, why] of postsToMove(lineup, canMove)) flags.set(id, why);
        out.push({
          fixable: lineup.filter((e) => flags.has(e.id)).length,
          day, slots, items: lineup.map(item), problems: [...new Set(dayProblems(lineup))],
          toSend: lineup.filter((e) => !e.fixed && !e.piece.startsWith("mc:")).reduce((n, e) => n + (postsOf.get(e.id)?.length ?? 0), 0),
        });
      }
      return { days: out, topics: TOPICS.map((t) => ({ id: t, label: TOPIC_LABEL[t] })), warning, moved };
    });
  }

  /** Takes a piece out of the plan: its posts go back to "waiting for your OK". */
  remove(piece: string, actor: string) {
    return this.serial(async () => {
      const pid = await this.resolver();
      const ps = (await this.d.repo.listPosts("approved")).filter((p) => pid(p) === piece);
      if (!ps.length) throw new RuleError("That piece isn't in the plan (it may have been sent already).");
      for (const p of ps) await this.d.studio.unapprove(p.id, actor);
      return { removed: ps.length };
    });
  }

  /** A person corrects the topic; the piece is placed again so the rules still hold. */
  setTopic(piece: string, topic: Topic, actor: string) {
    return this.serial(async () => {
      const topics = await this.topics();
      topics[piece] = topic;
      await this.d.repo.setSetting(PLAN_TOPICS_KEY, topics, actor);
      if (piece.startsWith("mc:")) return [];
      const pid = await this.resolver();
      const ps = (await this.d.repo.listPosts("approved")).filter((p) => pid(p) === piece);
      if (!ps.length) return [];
      const { from, to } = this.window();
      return this.placeAndSave(ps, await this.load(from, to), actor);
    });
  }

  /** Moves one post that breaks a spacing rule to the best open slot (same day when it fits). */
  move(entryId: string, actor: string) {
    return this.serial(() => this.moveUnlocked(entryId, actor));
  }

  private async moveUnlocked(entryId: string, actor: string): Promise<{ at: string }> {
    const { from, to } = this.window();
    const all = await this.load(from, to);
    const me = all.others.find((o) => o.id === entryId) ?? all.entries.find((e) => e.id === entryId);
    if (!me) throw new RuleError("That post isn't on the plan any more. Open the plan again.");
    const rest = [...all.entries, ...all.others].filter((e) => e.id !== entryId);
    const at = moveOne(me, rest, { now: this.now(), caps: this.caps() });
    if (at === null) throw new RuleError(`There's no open slot in the next ${PLAN_DAYS} days that keeps the posting rules.`);
    return this.shift(all, entryId, new Date(at).toISOString(), actor);
  }

  /** Can this entry be moved from the plan? Planned posts, other tools' Metricool posts, and our posts already in Metricool. */
  private movable(e: PlanEntry, ps: Post[]): boolean {
    const mc = !!this.d.metricool?.moveScheduled;
    if (e.piece.startsWith("mc:")) return mc;
    if (!e.fixed) return true;
    return mc && ps.length > 0 && ps.every((p) => p.status === "scheduled" && !!p.metricoolPostId);
  }

  /** Puts one entry at a new time: in the Studio, and in Metricool when it is already there. */
  private async shift(all: Awaited<ReturnType<Planner["load"]>>, entryId: string, iso: string, actor: string): Promise<{ at: string }> {
    const at = Date.parse(iso);
    if (!(at > this.now() + LEAD_MINUTES * 60e3)) throw new RuleError("That time is too soon. Pick a later slot.");
    const ext = all.others.find((o) => o.id === entryId);
    if (ext) {
      if (!this.d.metricool?.moveScheduled) throw new RuleError("Posts made outside the Studio can't be moved from here.");
      if (ext.at! < this.now() + LEAD_MINUTES * 60e3) throw new RuleError("That post goes out too soon to move.");
      for (const id of ext.mcIds) await this.d.metricool.moveScheduled(id, iso);
      return { at: iso };
    }
    const entry = all.entries.find((e) => e.id === entryId);
    if (!entry) throw new RuleError("That post isn't on the plan any more. Open the plan again.");
    const ps = all.postsOf.get(entryId) ?? [];
    if (entry.fixed) {
      if (!this.movable(entry, ps)) throw new RuleError("That post is already posting or posted, so it can't be moved.");
      if (entry.at! < this.now() + LEAD_MINUTES * 60e3) throw new RuleError("That post goes out too soon to move.");
      for (const p of ps) {
        const newId = await this.d.metricool!.moveScheduled!(p.metricoolPostId!, iso);
        await this.d.studio.movedInMetricool(p.id, actor, newId, iso);
      }
      return { at: iso };
    }
    for (const p of ps.filter((p) => p.status === "approved")) await this.d.studio.reschedule(p.id, actor, iso);
    return { at: iso };
  }

  /** A person drags a post to a time slot. Allowed even if it breaks a rule; the page then shows the warning. */
  moveTo(entryId: string, iso: string, actor: string) {
    return this.serial(() => this.moveToUnlocked(entryId, iso, actor));
  }

  /** A person drags a post onto a day (not a time): it goes to that day's best free time. */
  moveToDay(entryId: string, day: string, actor: string) {
    return this.serial(async () => {
      const { from, to } = this.window();
      const all = await this.load(from, to);
      const taken = [...all.entries, ...all.others].filter((e) => e.id !== entryId && e.at !== null && dayOf(e.at!) === day).map((e) => e.at!);
      const at = freeTimeOn(day, taken, this.now() + LEAD_MINUTES * 60e3);
      if (at === null) throw new RuleError("That day has no free time left. Drop it onto a post to swap them, or pick another day.");
      return this.moveToUnlocked(entryId, new Date(at).toISOString(), actor);
    });
  }

  private async moveToUnlocked(entryId: string, iso: string, actor: string) {
    if (!(Date.parse(iso) > this.now() + LEAD_MINUTES * 60e3)) throw new RuleError("That time is too soon. Pick a later slot.");
    const { from, to } = this.window();
    return this.shift(await this.load(from, to), entryId, new Date(iso).toISOString(), actor);
  }

  /** Moves every post on a day that breaks a spacing rule, one at a time, until the day is clean. */
  fixDay(day: string, actor: string) {
    return this.serial(async () => {
      let moved = 0;
      const failed: string[] = [];
      for (let round = 0; round < 12; round++) {
        const { from, to } = this.window();
        const all = await this.load(from, to);
        const soon = this.now() + LEAD_MINUTES * 60e3;
        const lineup = [...all.entries, ...all.others].filter((e) => dayOf(e.at!) === day);
        const canMove = (e: PlanEntry) => e.at! > soon && !failed.includes(e.id) && this.movable(e, all.postsOf.get(e.id) ?? []);
        const next = [...postsToMove(lineup, canMove).keys()][0];
        if (!next) break;
        try {
          await this.moveUnlocked(next, actor);
          moved++;
        } catch {
          failed.push(next);
        }
      }
      return { moved, stuck: failed.length };
    });
  }

  /** Sends planned posts to Metricool: one day (YYYY-MM-DD) or everything planned. */
  send(day: string | null, actor: string) {
    return this.serial(async () => {
      void actor;
      const soon = this.now() + 10 * 60e3;
      const planned = (await this.d.repo.listPosts("approved")).filter((p) => p.scheduledFor && (!day || dayOf(Date.parse(p.scheduledFor)) === day));
      let sent = 0;
      const errors: string[] = [];
      for (const p of planned.sort((a, b) => a.scheduledFor!.localeCompare(b.scheduledFor!))) {
        if (Date.parse(p.scheduledFor!) < soon) {
          errors.push(`${PLATFORM_RULES[p.platform].label} (${p.language.toUpperCase()}): its time is too close. Open the plan again and it moves to the next open slot.`);
          continue;
        }
        try {
          const r = await this.d.pipeline.send(p.id);
          if (r.status === "scheduled") sent++;
          else errors.push(`${PLATFORM_RULES[p.platform].label} (${p.language.toUpperCase()}): ${r.error ?? r.status}`);
        } catch (err) {
          errors.push(`${PLATFORM_RULES[p.platform].label} (${p.language.toUpperCase()}): ${(err as Error).message}`);
        }
      }
      return { sent, errors };
    });
  }
}
