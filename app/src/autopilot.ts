// Autopilot service: once a day it makes tomorrow's posts (one piece per roof system, English and
// Spanish), and on every tick it sends finished pieces to Metricool. A post that fails any check
// (Texas insurance law, platform rules, Spanish words) or whose video fails is held back, never sent.
// George turned approval off for these on Dec 6 2026 ("created and posted to Metricool automatically").
import { withLeads } from "./domain/leads.ts";
import type { Repository } from "./db/repository.ts";
import type { Post, MediaItem } from "./domain/types.ts";
import type { Language, Platform } from "./domain/rules.ts";
import { PLATFORM_RULES } from "./domain/platformRules.ts";
import { enabledPlatforms } from "./domain/enabled.ts";
import { addDays, dayIssues, dayOf, LEAD_MINUTES, slotTimes, TOPIC_LABEL, type PlanEntry, type Topic } from "./domain/planner.ts";
import {
  angleFor, assignTimes, cityFor, CAROUSEL_MIN_STOCK, CAROUSEL_PHOTOS, AUTOPILOT_DAYS_KEY, AUTOPILOT_KEY, AUTOPILOT_SLOTS, AUTO_TOPICS, BUILD_FROM_HOUR, chooseTopics, LANGS, LEARN_AFTER_DAYS,
  freshReelBatches, MAKING_HOURS, pickPin, pinAngle, pinLanguage, PIN_REUSE_DAYS, PIN_SLOTS, ONE_LANGUAGE_PLATFORMS, FILL_TODAY_LEAD_MINUTES, FILL_TODAY_UNTIL_HOUR, MAX_EXTRA_REELS, MAX_EXTRA_TRIES, nextFill, topUpClips, type Fill, type ReusableFile, pickShowcase, SHOWCASE_REUSE_DAYS, SHOWCASE_SLOTS, showcaseAngle, showcaseLanguage, onlyLanguage, PHOTO_PLATFORMS, postsPerPiece, TOP_UP_EVERY_MINUTES, TOP_UP_UNTIL_HOUR, platformsWithin, readSettings, REEL_MAX_CLIPS, REEL_PLATFORMS, scoresFromGroups, stockBySystem,
  STORM_DAYS_KEY, type AutoDay, type AutoPiece, type AutopilotSettings, type Choice,
} from "./domain/autopilot.ts";
import { readStormState, stormAngle, stormPostTime, stormsFrom, STORM_GAP_HOURS, STORM_KEY, STORM_LAST, STORM_PHOTO, type Storm } from "./domain/storm.ts";
import { zonedTime } from "./domain/planner.ts";
import { pinnableTopics, type PinBoard } from "./domain/pinterest.ts";

/** Pieces on top of the roof-system pieces: the Instagram showcase and the Pinterest pin. */
const isExtra = (p: AutoPiece) => !!(p.showcase || p.pin);
const extraPlatforms = (p: AutoPiece): Platform[] => (p.pin ? ["pinterest_pin"] : [p.kind === "reel" ? "instagram_reel" : "instagram_post"]);

export const ACTOR = "autopilot";
const KEEP_DAYS = 45;

export interface AutopilotDeps {
  repo: Repository;
  pipeline: {
    pickable(): Promise<(MediaItem & { similar: number; footage?: { state: "ok" | "waiting" | "no"; standingSeam: boolean } })[]>;
    /** Every selected file, used or not (one per look-alike group), for the Instagram showcase. */
    showcasable?(): Promise<MediaItem[]>;
    /** Every picked file, used before or not, with what was done with it: fills a day new files can't (George, Dec 25 2026). */
    reusable?(): Promise<ReusableFile[]>;
    startPosts(input: { mediaIds: string[]; platforms: Platform[]; languages: Language[]; angle: string | null; skip?: { platform: Platform; language: Language }[]; reuse?: boolean }): Promise<Post[]>;
    mediaState(post: Post): Promise<{ state: "waiting" | "rendering" | "done" | "failed"; error: string | null }>;
    send(postId: string): Promise<Post>;
  };
  /** Marva's Pinterest boards (Metricool). Optional: no pins without it. */
  pinterestBoards?: () => Promise<PinBoard[]>;
  planner: {
    dayLineup(day: string): Promise<PlanEntry[]>;
    adopt(postIds: string[], at: Partial<Record<Language, string>>, topic: Topic, actor: string): Promise<{ approved: Post[]; errors: { post: Post; error: string }[] }>;
  };
  /** "What's working" topic groups, for the learning phase. Optional. */
  results?: () => Promise<{ label: string; posts: number; score: number; leads?: number }[]>;
  /** CRM leads per roof system (from Studio links). Leads weigh more than views. Optional. */
  leadsByTopic?: () => Promise<Partial<Record<Topic, number>>>;
  /** National Weather Service active alerts for the Valley's counties (GeoJSON). Optional: no storm posts without it. */
  alerts?: () => Promise<unknown>;
  log?: (m: string) => void;
  now?: () => number;
}

const hourCT = (t: number) => Number(new Intl.DateTimeFormat("en-US", { timeZone: "America/Chicago", hour: "numeric", hourCycle: "h23" }).format(new Date(t)));

export class Autopilot {
  private d: AutopilotDeps;
  private running = false;
  constructor(d: AutopilotDeps) {
    this.d = d;
  }
  private now() {
    return this.d.now?.() ?? Date.now();
  }
  private log(m: string) {
    this.d.log?.(m);
  }

  async settings(): Promise<AutopilotSettings> {
    return readSettings(await this.d.repo.getSetting(AUTOPILOT_KEY).catch(() => null));
  }

  async set(change: Partial<Pick<AutopilotSettings, "on" | "topicsPerDay" | "reelsPerDay" | "showcase" | "pinterest">>, actor: string): Promise<AutopilotSettings> {
    const cur = await this.settings();
    const next = readSettings({
      ...cur, ...change,
      since: change.on && !cur.on ? new Date(this.now()).toISOString() : cur.since,
      changedBy: actor, changedAt: new Date(this.now()).toISOString(),
    });
    await this.d.repo.setSetting(AUTOPILOT_KEY, next, actor);
    return next;
  }

  async days(key = AUTOPILOT_DAYS_KEY): Promise<Record<string, AutoDay>> {
    return ((await this.d.repo.getSetting(key).catch(() => null)) ?? {}) as Record<string, AutoDay>;
  }
  private async saveDays(days: Record<string, AutoDay>, key = AUTOPILOT_DAYS_KEY) {
    const oldest = addDays(dayOf(this.now()), -KEEP_DAYS);
    for (const k of Object.keys(days)) if (k < oldest) delete days[k];
    await this.d.repo.setSetting(key, days, ACTOR);
  }

  /** Every tick: finish (send or hold) pieces in the making; once a day, start tomorrow's. */
  async run(force = false): Promise<{ built: string | null; sent: number; held: number; storm?: string } | null> {
    if (this.running) return null;
    this.running = true;
    try {
      const s = await this.settings();
      const sentHeld = await this.finish(s.on);
      let built: string | null = null;
      const hour = hourCT(this.now());
      if (s.on && (force || hour >= BUILD_FROM_HOUR)) {
        const day = addDays(dayOf(this.now()), 1);
        const have = (await this.days())[day];
        if (!have) built = (await this.build(day, s)) ? day : null;
        else if (this.short(have, s) && hour < TOP_UP_UNTIL_HOUR && this.now() - Date.parse(have.toppedAt ?? have.builtAt) >= TOP_UP_EVERY_MINUTES * 60e3)
          built = (await this.build(day, s, have)) ? day : null;
      }
      // Today's empty times too: a piece held back overnight, or files that only got looked at this morning.
      const today = dayOf(this.now());
      const now = s.on && !built && hour < FILL_TODAY_UNTIL_HOUR ? (await this.days())[today] : undefined;
      if (now && this.missing(now, s) > 0 && this.now() - Date.parse(now.toppedAt ?? now.builtAt) >= TOP_UP_EVERY_MINUTES * 60e3)
        built = (await this.build(today, s, now)) ? today : null;
      const storm = s.on ? await this.stormWatch().catch((err: Error) => { this.log(`storm: ${err.message}`); return null; }) : null;
      return { built, ...sentHeld, ...(storm ? { storm } : {}) };
    } catch (err) {
      this.log(`autopilot: ${(err as Error).message}`);
      return null;
    } finally {
      this.running = false;
    }
  }

  /** What each roof system has left, for the page. */
  async stock() {
    const stock = stockBySystem(await this.d.pipeline.pickable());
    return AUTO_TOPICS.map((t) => {
      const s = stock.get(t)!;
      return {
        topic: t, label: TOPIC_LABEL[t], videos: s.videos.length, photos: s.photos.length,
        videoSeconds: Math.round(s.videos.reduce((n, v) => n + v.seconds, 0)),
        reelBatches: freshReelBatches(s),
      };
    });
  }

  /** Fewer systems made than wanted (files for the others may arrive or get sorted later in the day). */
  private short(d: AutoDay, s: AutopilotSettings) {
    return this.missing(d, s) > 0
      || (s.showcase && !d.pieces.some((p) => p.showcase && p.state !== "held"))
      || (this.pinsOn(s) && !d.pieces.some((p) => p.pin && p.state !== "held"));
  }

  /** Pieces the day still needs to be full. */
  private missing(d: AutoDay, s: AutopilotSettings) {
    return s.topicsPerDay - d.pieces.filter((p) => p.state !== "held" && !isExtra(p)).length;
  }

  /**
   * Makes one day's pieces: picks the systems, the files and the times, and starts the writing.
   * With `have`, tops up a day already made: only systems not tried yet, around the times already taken.
   */
  async build(day: string, s: AutopilotSettings, have?: AutoDay): Promise<AutoDay | null> {
    const days = await this.days();
    const now = this.now();
    const lastUsed: Partial<Record<Topic, string>> = {};
    const lastReel: Partial<Record<Topic, string>> = {};
    for (const d of Object.values(days).sort((a, b) => a.day.localeCompare(b.day)))
      for (const p of d.pieces) {
        if (p.state === "held" || isExtra(p)) continue;
        lastUsed[p.topic] = d.day;
        if (p.kind === "reel") lastReel[p.topic] = d.day;
      }
    // After a week of autopilot, the numbers choose (when there are enough of them).
    let scores: Partial<Record<Topic, number>> | null = null;
    if (s.since && now - Date.parse(s.since) >= LEARN_AFTER_DAYS * 86400e3 && this.d.results)
      scores = scoresFromGroups(await this.d.results().catch(() => []));
    // Keep the older roof-system lead signal from day one. Exact reel leads already count in results.
    if (this.d.leadsByTopic) scores = withLeads(scores, await this.d.leadsByTopic().catch(() => ({})));
    const pickable = await this.d.pipeline.pickable();
    const stock = stockBySystem(pickable);
    const kept = have?.pieces.filter((p) => p.state !== "held" && !isExtra(p)) ?? [];
    const files = this.d.pipeline.reusable ? await this.d.pipeline.reusable() : null;
    const all = files && stockBySystem(files);
    const { picked, skipped } = chooseTopics({
      ...(all ? { clips: Object.fromEntries(AUTO_TOPICS.map((t) => [t, all.get(t)!.videos.length])) } : {}),
      stock, lastUsed, lastReel, scores,
      topicsPerDay: s.topicsPerDay - kept.length,
      reelsPerDay: Math.max(0, s.reelsPerDay - kept.filter((p) => p.kind === "reel").length),
      exclude: have?.pieces.filter((p) => !isExtra(p)).map((p) => p.topic),
    });

    // Times: the free autopilot slots, around what's already on the day.
    const lineup = await this.d.planner.dayLineup(day);
    // Pieces still being made hold their times too (they aren't in the plan until they're approved).
    let making = 0;
    for (const p of [...(have?.pieces ?? []), ...((await this.days(STORM_DAYS_KEY))[day]?.pieces ?? [])])
      if (p.state === "making")
        for (const lang of LANGS)
          if (p.at[lang]) {
            const platforms = isExtra(p) ? extraPlatforms(p) : (p.kind === "reel" ? REEL_PLATFORMS : PHOTO_PLATFORMS).filter((x) => !ONE_LANGUAGE_PLATFORMS.includes(x) || !p.onlyLang || p.onlyLang === lang);
            const piece = `auto-${p.pin ? "pin-" : p.showcase ? "show-" : ""}${p.topic}-${p.postIds[0] ?? making++}`;
            lineup.push({ id: `${piece}:${lang}`, piece, lang, topic: p.topic, media: p.mediaIds, platforms, at: Date.parse(p.at[lang]!), fixed: false });
          }
    const isToday = day === dayOf(now);
    const earliest = now + (isToday ? FILL_TODAY_LEAD_MINUTES : LEAD_MINUTES) * 60e3;
    const free = slotTimes(day, AUTOPILOT_SLOTS).filter((t) => t >= earliest && !lineup.some((e) => Math.abs(e.at! - t) < 30 * 60e3));
    const used = new Map<Platform, number>();
    for (const e of lineup) for (const p of e.platforms) used.set(p, (used.get(p) ?? 0) + 1);
    const caps = Object.fromEntries(Object.entries(PLATFORM_RULES).map(([k, r]) => [k, r.maxPerDay])) as Record<Platform, number>;

    const plan: (Choice & { id: string; media: string[]; platforms: Platform[]; onlyLang?: Language; reused?: boolean })[] = [];
    const on = enabledPlatforms();
    // The showcase goes first on Instagram's daily number (George asked for it by name), and its photos
    // aren't used by the other pieces.
    const taken = new Set<string>(have?.pieces.flatMap((p) => p.mediaIds) ?? []);
    let show: Awaited<ReturnType<Autopilot["chooseShowcase"]>> | null = null;
    if (s.showcase && !isToday && !have?.pieces.some((p) => p.showcase && p.state !== "held")) {
      show = await this.chooseShowcase(day, days, on).catch((err: Error) => ({ skip: `couldn't pick photos: ${err.message}` }));
      if (!("skip" in show)) {
        const p = show.platform;
        if (caps[p] !== undefined && (used.get(p) ?? 0) + 1 > caps[p]) show = { skip: "today's safe number of Instagram posts is used up." };
        else {
          used.set(p, (used.get(p) ?? 0) + 1);
          show.mediaIds.forEach((m) => taken.add(m));
        }
      }
    }
    const onDay = new Set([...taken, ...lineup.flatMap((e) => e.media)]);
    let photos = have?.pieces.filter((p) => p.kind === "photo" && !isExtra(p)).length ?? 0;
    for (const c of picked) {
      const st = stock.get(c.topic)!;
      const media = c.kind === "reel"
        ? topUpClips(st.videos.filter((v) => !taken.has(v.id)).slice(0, REEL_MAX_CLIPS).map((v) => v.id), c.topic, files ?? [], onDay)
        : (() => {
            const fresh = st.photos.filter((p) => !taken.has(p.id));
            return fresh.slice(0, fresh.length >= CAROUSEL_MIN_STOCK ? CAROUSEL_PHOTOS : 1).map((p) => p.id);
          })();
      const platforms = platformsWithin((c.kind === "reel" ? REEL_PLATFORMS : PHOTO_PLATFORMS).filter((p) => on.includes(p)), used, caps, postsPerPiece);
      if (!media.length || !platforms.length) {
        skipped.push({ topic: c.topic, why: !media.length ? "No fresh files left." : "Today's safe number of posts on those platforms is used up." });
        continue;
      }
      for (const p of platforms) used.set(p, (used.get(p) ?? 0) + postsPerPiece(p));
      media.forEach((m) => taken.add(m));
      const onlyLang = c.kind === "photo" && platforms.some((p) => ONE_LANGUAGE_PLATFORMS.includes(p)) ? onlyLanguage(day, photos++) : undefined;
      media.forEach((m) => onDay.add(m));
      const reused = c.kind === "reel" && media.some((id) => !st.videos.some((v) => v.id === id));
      plan.push({ ...c, id: `${c.topic}`, media, platforms, onlyLang, ...(reused ? { reused } : {}) });
    }
    // The day is always full (George, Dec 25 2026): files posted before fill what new files can't.
    const tried = (have?.pieces ?? []).filter((p) => !isExtra(p)).length;
    while (files?.length && kept.length + plan.length < s.topicsPerDay && tried + plan.length < s.topicsPerDay + MAX_EXTRA_TRIES) {
      const fits = (kind: "reel" | "photo") => platformsWithin((kind === "reel" ? REEL_PLATFORMS : PHOTO_PLATFORMS).filter((p) => on.includes(p)), used, caps, postsPerPiece);
      const reels = [...kept, ...plan].filter((p) => p.kind === "reel").length;
      const reelsLeft = fits("reel").length ? s.reelsPerDay - reels : 0;
      const fill: Fill | null = nextFill({
        files, taken: onDay, lastUsed, onDay: [...kept, ...plan].map((p) => p.topic),
        reelsLeft, extraReelsLeft: fits("reel").length ? s.reelsPerDay + MAX_EXTRA_REELS - reels : 0,
        // A photo piece fills both of its times only where English and Spanish can both go.
        photoOk: fits("photo").some((p) => !ONE_LANGUAGE_PLATFORMS.includes(p)),
      });
      if (!fill) break;
      const platforms = fits(fill.kind);
      for (const p of platforms) used.set(p, (used.get(p) ?? 0) + postsPerPiece(p));
      fill.media.forEach((m) => { taken.add(m); onDay.add(m); });
      const onlyLang = fill.kind === "photo" && platforms.some((p) => ONE_LANGUAGE_PLATFORMS.includes(p)) ? onlyLanguage(day, photos++) : undefined;
      plan.push({ ...fill, id: `${fill.topic}-${plan.length}`, platforms, onlyLang });
    }
    // A system that got a piece after all isn't left out.
    for (let i = skipped.length - 1; i >= 0; i--) if (plan.some((p) => p.topic === skipped[i]!.topic)) skipped.splice(i, 1);
    // Fewer pieces when the day is too full to keep the posting rules. A full day matters more than Spanish
    // running in the reverse order of English, so that rule gives way first.
    let times = null as ReturnType<typeof assignTimes>;
    const asked = () => plan.map((p) => ({ id: p.id, topic: p.topic, media: p.media, platforms: p.platforms }));
    while (plan.length && !(times = assignTimes(asked(), free, lineup) ?? assignTimes(asked(), free, lineup, true))) {
      const dropped = plan.pop()!;
      skipped.push({ topic: dropped.topic, why: "No room left on the day that keeps the posting rules." });
    }
    // How many pieces each system has had, so its talking points rotate.
    const made: Partial<Record<Topic, number>> = {};
    for (const d of Object.values(days)) for (const x of d.pieces) if (!isExtra(x)) made[x.topic] = (made[x.topic] ?? 0) + 1;
    const record: AutoDay = have
      ? { ...have, toppedAt: new Date(now).toISOString(), skipped }
      : { day, builtAt: new Date(now).toISOString(), pieces: [], skipped, how: scores ? "results" : "rotation" };
    for (const p of plan) {
      const t = times!.get(p.id)!;
      try {
        const skip = p.onlyLang
          ? p.platforms.filter((x) => ONE_LANGUAGE_PLATFORMS.includes(x)).map((platform) => ({ platform, language: (p.onlyLang === "en" ? "es" : "en") as Language }))
          : undefined;
        const posts = await this.d.pipeline.startPosts({ mediaIds: p.media, platforms: p.platforms, languages: LANGS, angle: angleFor(p.topic, p.kind, made[p.topic] ?? 0, cityFor(day, tried + plan.indexOf(p))), skip, ...(p.reused ? { reuse: true } : {}) });
        made[p.topic] = (made[p.topic] ?? 0) + 1;
        record.pieces.push({
          topic: p.topic, kind: p.kind, ...(p.reused ? { reused: true } : {}), mediaIds: p.media, postIds: posts.map((x) => x.id), ...(p.onlyLang ? { onlyLang: p.onlyLang } : {}),
          at: { en: new Date(t.en).toISOString(), es: new Date(t.es).toISOString() }, state: "making", notes: [], startedAt: new Date(this.now()).toISOString(),
        });
      } catch (err) {
        skipped.push({ topic: p.topic, why: `Couldn't start: ${(err as Error).message}` });
      }
    }
    let showPiece: AutoPiece | { skip: string } | null = show && "skip" in show ? show : null;
    if (show && !("skip" in show)) {
      const placed = [...lineup];
      for (const p of record.pieces)
        for (const lang of LANGS)
          if (p.at[lang]) placed.push({ id: `new-${p.topic}-${p.postIds[0]}:${lang}`, piece: `new-${p.topic}-${p.postIds[0]}`, lang, topic: p.topic, media: p.mediaIds, platforms: [], at: Date.parse(p.at[lang]!), fixed: false });
      showPiece = await this.placeShowcase(day, show, placed).catch((err: Error) => ({ skip: `couldn't start: ${err.message}` }));
    }
    if (showPiece && "skip" in showPiece) skipped.push({ topic: "other", why: `Instagram showcase: ${showPiece.skip}` });
    else if (showPiece) record.pieces.push(showPiece);
    // The day's Pinterest pin (George, Dec 16 2026), last so it never takes a photo or time from the others.
    if (this.pinsOn(s) && !isToday && !have?.pieces.some((p) => p.pin && p.state !== "held")) {
      const placed = [...lineup];
      for (const p of record.pieces)
        for (const lang of LANGS)
          if (p.at[lang]) placed.push({ id: `new-${p.topic}-${p.postIds[0]}:${lang}`, piece: `new-${p.topic}-${p.postIds[0]}`, lang, topic: p.topic, media: p.mediaIds, platforms: isExtra(p) ? extraPlatforms(p) : [], at: Date.parse(p.at[lang]!), fixed: false });
      const pin = await this.placePin(day, days, placed, new Set(record.pieces.flatMap((p) => p.mediaIds))).catch((err: Error) => ({ skip: `couldn't start: ${err.message}` }));
      if ("skip" in pin) skipped.push({ topic: "other", why: `Pinterest pin: ${pin.skip}` });
      else record.pieces.push(pin);
    }
    if (this.missing(record, s) > 0) {
      const n = this.missing(record, s);
      this.log(`${day} is not full: ${n} piece${n === 1 ? "" : "s"} short. ${skipped.map((x) => `${x.topic}: ${x.why}`).join(" ")}`);
    }
    days[day] = record;
    await this.saveDays(days);
    this.log(`${have ? "topped up" : "built"} ${day}: ${record.pieces.map((p) => `${p.topic} ${p.kind}${p.reused ? " (repackaged)" : ""}`).join(", ") || "nothing"}; skipped ${skipped.map((x) => x.topic).join(", ") || "none"}`);
    return record;
  }

  /** The day's Instagram showcase of finished roofs (George, Dec 9): which photos, or why none. */
  private async chooseShowcase(day: string, days: Record<string, AutoDay>, on: Platform[]): Promise<{ topic: Topic; kind: "photo" | "reel"; mediaIds: string[]; platform: Platform } | { skip: string }> {
    if (!this.d.pipeline.showcasable) return { skip: "not available." };
    const since = addDays(day, -SHOWCASE_REUSE_DAYS);
    const past = Object.values(days).filter((d) => d.day >= since && d.day !== day).sort((a, b) => a.day.localeCompare(b.day)).flatMap((d) => d.pieces.filter((p) => p.showcase && p.state !== "held"));
    const pick = pickShowcase({ day, photos: await this.d.pipeline.showcasable(), shown: new Set(past.flatMap((p) => p.mediaIds)), lastTopic: past.at(-1)?.topic ?? null });
    if (!pick) return { skip: "no finished shingle, metal or commercial roof photos good enough (or all shown in the last 60 days)." };
    const platform: Platform = pick.kind === "reel" ? "instagram_reel" : "instagram_post";
    if (!on.includes(platform)) return { skip: "Instagram isn't connected in Metricool." };
    return { ...pick, platform };
  }

  /** Gives the showcase its own time (one language, see showcaseLanguage) and starts the writing. */
  private async placeShowcase(day: string, pick: { topic: Topic; kind: "photo" | "reel"; mediaIds: string[]; platform: Platform }, lineup: PlanEntry[]): Promise<AutoPiece | { skip: string }> {
    const lang = showcaseLanguage(day);
    const earliest = this.now() + LEAD_MINUTES * 60e3;
    const piece = `show-${pick.topic}`;
    const before = dayIssues(lineup).length;
    const at = slotTimes(day, SHOWCASE_SLOTS).find((t) => t >= earliest
      && dayIssues([...lineup, { id: `${piece}:${lang}`, piece, lang, topic: pick.topic, media: pick.mediaIds, platforms: [pick.platform], at: t, fixed: false }]).length === before);
    if (at === undefined) return { skip: "no free time left on the day that keeps the posting rules." };
    const posts = await this.d.pipeline.startPosts({ mediaIds: pick.mediaIds, platforms: [pick.platform], languages: [lang], angle: showcaseAngle(pick.topic, pick.kind, cityFor(day, 7)) });
    return {
      topic: pick.topic, kind: pick.kind, showcase: true, onlyLang: lang, mediaIds: pick.mediaIds, postIds: posts.map((x) => x.id),
      at: { [lang]: new Date(at).toISOString() }, state: "making", notes: [], startedAt: new Date(this.now()).toISOString(),
    };
  }

  /** Pins go out while Autopilot's Pinterest box is ticked and Metricool shows Pinterest connected. */
  private pinsOn(s: AutopilotSettings): boolean {
    return s.pinterest && !!this.d.pinterestBoards && !!this.d.pipeline.showcasable && enabledPlatforms().includes("pinterest_pin");
  }

  /** The day's pin: a finished photo of a roof system Marva has a board for, at an evening time that keeps the rules. */
  private async placePin(day: string, days: Record<string, AutoDay>, lineup: PlanEntry[], taken: Set<string>): Promise<AutoPiece | { skip: string }> {
    const topics = pinnableTopics(await this.d.pinterestBoards!());
    if (!topics.length) return { skip: "no Pinterest board matches a roof system (names with Shingle, Metal, Flat or TPO)." };
    const since = addDays(day, -PIN_REUSE_DAYS);
    const past = Object.values(days).filter((d) => d.day >= since && d.day !== day).sort((a, b) => a.day.localeCompare(b.day)).flatMap((d) => d.pieces.filter((p) => p.pin && p.state !== "held"));
    const pick = pickPin({ photos: await this.d.pipeline.showcasable!(), topics, pinned: new Set(past.flatMap((p) => p.mediaIds)), lastTopic: past.at(-1)?.topic ?? null, taken });
    if (!pick) return { skip: `no finished photo good enough for the boards Marva has (or all pinned in the last ${PIN_REUSE_DAYS} days).` };
    const lang = pinLanguage(day);
    const earliest = this.now() + LEAD_MINUTES * 60e3;
    const piece = `pin-${pick.topic}`;
    const before = dayIssues(lineup).length;
    const at = slotTimes(day, PIN_SLOTS).find((t) => t >= earliest
      && dayIssues([...lineup, { id: `${piece}:${lang}`, piece, lang, topic: pick.topic, media: [pick.mediaId], platforms: ["pinterest_pin"], at: t, fixed: false }]).length === before);
    if (at === undefined) return { skip: "no free time left on the day that keeps the posting rules." };
    const posts = await this.d.pipeline.startPosts({ mediaIds: [pick.mediaId], platforms: ["pinterest_pin"], languages: [lang], angle: pinAngle(pick.topic, cityFor(day, 9)) });
    return {
      topic: pick.topic, kind: "photo", pin: true, onlyLang: lang, mediaIds: [pick.mediaId], postIds: posts.map((x) => x.id),
      at: { [lang]: new Date(at).toISOString() }, state: "making", notes: [], startedAt: new Date(this.now()).toISOString(),
    };
  }

  /** Sends every piece that's finished; holds back posts that failed a check or whose media failed. */
  async finish(on = true): Promise<{ sent: number; held: number }> {
    let sent = 0, held = 0;
    for (const key of [AUTOPILOT_DAYS_KEY, STORM_DAYS_KEY]) {
      const r = await this.finishIn(key, on);
      sent += r.sent;
      held += r.held;
    }
    return { sent, held };
  }

  private async finishIn(key: string, on: boolean): Promise<{ sent: number; held: number }> {
    const days = await this.days(key);
    let sent = 0, held = 0, changed = false;
    const now = this.now();
    for (const d of Object.values(days))
      for (const piece of d.pieces) {
        if (piece.state !== "making") continue;
        const posts = (await Promise.all(piece.postIds.map((id) => this.d.repo.getPost(id)))).filter((p): p is Post => !!p);
        const states = await Promise.all(posts.map((p) => this.d.pipeline.mediaState(p).catch(() => ({ state: "waiting" as const, error: null }))));
        const waiting = posts.some((p, i) => p.status === "drafting" || (["ready_for_review", "approved"].includes(p.status) && ["waiting", "rendering"].includes(states[i].state)));
        const late = now - Date.parse(piece.startedAt) > MAKING_HOURS * 3600e3;
        if (!on) {
          // Stopped: nothing more goes to Metricool. Its posts wait in the Studio for a person.
          piece.state = "held";
          piece.notes = ["Autopilot was stopped before this was sent. It's in the Studio if you want to send it yourself."];
          held += posts.length;
          changed = true;
          continue;
        }
        if (waiting && !late) continue;
        changed = true;
        const notes: string[] = [];
        const ok: Post[] = [];
        const approved: Post[] = []; // stopped between approving and sending: only the sending is left
        // Sent already: the app was stopped after sending, before it could write that down.
        let n = 0;
        posts.forEach((p, i) => {
          const where = `${PLATFORM_RULES[p.platform].label} (${p.language.toUpperCase()})`;
          if (p.status === "scheduled" || p.status === "published") n++;
          else if (p.status === "sending") notes.push(`${where}: the app stopped while sending it. Check Metricool.`);
          else if (p.status === "needs_fix") notes.push(`${where}: ${p.violations.filter((v) => v.severity === "block").map((v) => v.message).join(" ") || p.error || "a check failed."}`);
          else if (p.status === "failed" || p.status === "rejected") notes.push(`${where}: ${p.error ?? p.status}`);
          else if (states[i].state === "failed") notes.push(`${where}: ${states[i].error ?? "the video failed."}`);
          else if (p.status === "drafting" || states[i].state !== "done") notes.push(`${where}: took too long to make.`);
          else if (Date.parse(piece.at[p.language] ?? "") < now + 10 * 60e3) notes.push(`${where}: finished after its posting time.`);
          else (p.status === "approved" ? approved : ok).push(p);
        });
        const out: Post[] = [...approved];
        try {
          const r = await this.d.planner.adopt(ok.map((p) => p.id), piece.at, piece.topic, ACTOR);
          out.push(...r.approved);
          for (const e of r.errors) notes.push(`${PLATFORM_RULES[e.post.platform].label} (${e.post.language.toUpperCase()}): ${e.error}`);
        } catch (err) {
          notes.push(`Couldn't plan it: ${(err as Error).message}`);
        }
        for (const p of out) {
          const r = await this.d.pipeline.send(p.id).catch((err: Error) => ({ ...p, status: "failed", error: err.message }) as Post);
          if (r.status === "scheduled") n++;
          else notes.push(`${PLATFORM_RULES[p.platform].label} (${p.language.toUpperCase()}): Metricool said ${r.error ?? r.status}`);
        }
        piece.notes = notes;
        piece.state = n === 0 ? "held" : n < posts.length ? "partly_sent" : "sent";
        sent += n;
        held += posts.length - n;
        this.log(`${d.day} ${piece.topic} ${piece.kind}: ${n} sent, ${posts.length - n} held${notes.length ? ` (${notes.join(" | ")})` : ""}`);
      }
    if (changed) await this.saveDays(days, key);
    return { sent, held };
  }

  /**
   * Storm days (George, Dec 9 2026): on a new NWS hail or high-wind warning for the Valley, one calm
   * "free storm check" photo post on our own pages, a couple of hours after the storm, English then Spanish.
   * At most one every STORM_GAP_HOURS. It goes through the same checks and holds as every Autopilot post.
   */
  async stormWatch(): Promise<string | null> {
    if (!this.d.alerts) return null;
    const now = this.now();
    const st = readStormState(await this.d.repo.getSetting(STORM_KEY).catch(() => null));
    const storms = stormsFrom(await this.d.alerts());
    st.lastCheckAt = new Date(now).toISOString();
    const fresh = storms.filter((x) => !st.seen.includes(x.id));
    const save = (note: string | null) => { st.lastNote = note; return this.d.repo.setSetting(STORM_KEY, st, ACTOR); };
    if (!fresh.length) { await save(st.lastNote); return null; }
    st.seen = [...fresh.map((x) => x.id), ...st.seen].slice(0, 300);
    const storm = fresh.sort((a, b) => (b.hailInches ?? 0) - (a.hailInches ?? 0) || (b.windMph ?? 0) - (a.windMph ?? 0))[0]!;
    st.latest = storm;
    if (st.lastPostAt && now - Date.parse(st.lastPostAt) < STORM_GAP_HOURS * 3600e3) {
      await save(`${storm.event} for ${storm.counties.join(", ")}: no new post, one went out in the last ${STORM_GAP_HOURS / 24} days.`);
      return null;
    }
    const note = await this.placeStorm(storm).catch((err: Error) => `couldn't start: ${err.message}`);
    if (note === null) st.lastPostAt = new Date(now).toISOString();
    await save(note === null ? `${storm.event} for ${storm.counties.join(", ")}: storm check post started.` : `${storm.event} for ${storm.counties.join(", ")}: ${note}`);
    this.log(`storm ${storm.event} (${storm.counties.join(", ")}): ${note ?? "post started"}`);
    return storm.event;
  }

  /** Picks the photo, platforms and times for a storm post and starts the writing. Returns why not, or null. */
  private async placeStorm(storm: Storm): Promise<string | null> {
    const now = this.now();
    // Writing and checks take a while; the earliest time leaves an hour for them.
    const at0 = stormPostTime(storm, now + Math.max(LEAD_MINUTES, 60) * 60e3);
    const day = dayOf(at0);
    const photos = (await this.d.pipeline.pickable()).filter((m) => m.kind === "photo");
    const pick = photos.filter((m) => STORM_PHOTO.test(m.description ?? "")).sort((a, b) => (b.score ?? 0) - (a.score ?? 0))[0]
      ?? photos.filter((m) => m.roofSystem === "shingles").sort((a, b) => (b.score ?? 0) - (a.score ?? 0))[0];
    if (!pick) return "no photo to use.";
    const lineup = await this.d.planner.dayLineup(day);
    for (const key of [AUTOPILOT_DAYS_KEY, STORM_DAYS_KEY])
      for (const p of (await this.days(key))[day]?.pieces ?? [])
        if (p.state === "making")
          for (const lang of LANGS)
            if (p.at[lang]) lineup.push({ id: `mk-${p.topic}-${p.kind}:${lang}`, piece: `mk-${p.topic}-${p.kind}`, lang, topic: p.topic, media: p.mediaIds, platforms: [], at: Date.parse(p.at[lang]!), fixed: false });
    const used = new Map<Platform, number>();
    for (const e of lineup) for (const p of e.platforms) used.set(p, (used.get(p) ?? 0) + 1);
    const caps = Object.fromEntries(Object.entries(PLATFORM_RULES).map(([k, r]) => [k, r.maxPerDay])) as Record<Platform, number>;
    const platforms = platformsWithin(PHOTO_PLATFORMS.filter((p) => enabledPlatforms().includes(p)), used, caps, postsPerPiece);
    if (!platforms.length) return "today's safe number of posts on our pages is used up.";
    // English first, Spanish at least two hours later, both without crowding the day.
    const before = dayIssues(lineup).length;
    const piece = "storm";
    const entry = (lang: Language, t: number) => ({ id: `${piece}:${lang}`, piece, lang, topic: "tips" as Topic, media: [pick.id], platforms, at: t, fixed: false });
    const last = zonedTime(day, STORM_LAST);
    const lastEs = zonedTime(day, "20:00");
    let en: number | null = null, es: number | null = null;
    for (let t = at0; t <= last && en === null; t += 30 * 60e3) {
      if (dayIssues([...lineup, entry("en", t)]).length !== before) continue;
      for (let u = t + 2 * 3600e3; u <= lastEs; u += 30 * 60e3)
        if (dayIssues([...lineup, entry("en", t), entry("es", u)]).length === before) { en = t; es = u; break; }
      if (es === null && t + 2 * 3600e3 > lastEs) en = t;
    }
    if (en === null) return "no free time left that day that keeps the posting rules.";
    const languages: Language[] = es === null ? ["en"] : ["en", "es"];
    const skip = es === null ? undefined : platforms.filter((x) => ONE_LANGUAGE_PLATFORMS.includes(x)).map((platform) => ({ platform, language: "es" as Language }));
    const posts = await this.d.pipeline.startPosts({ mediaIds: [pick.id], platforms, languages, angle: stormAngle(storm, cityFor(day, 3)), skip });
    const days = await this.days(STORM_DAYS_KEY);
    const rec = days[day] ?? { day, builtAt: new Date(now).toISOString(), pieces: [], skipped: [], how: "rotation" as const };
    rec.pieces.push({
      topic: "tips", kind: "photo", mediaIds: [pick.id], postIds: posts.map((x) => x.id), onlyLang: "en", storm: storm.event,
      at: { en: new Date(en).toISOString(), ...(es !== null ? { es: new Date(es).toISOString() } : {}) }, state: "making", notes: [], startedAt: new Date(now).toISOString(),
    });
    days[day] = rec;
    await this.saveDays(days, STORM_DAYS_KEY);
    return null;
  }

  /** The Autopilot page. */
  async view() {
    const [s, days, stock] = await Promise.all([this.settings(), this.days(), this.stock()]);
    const posts = new Map((await this.d.repo.listPosts()).map((p) => [p.id, p]));
    const list = Object.values(days).sort((a, b) => b.day.localeCompare(a.day)).slice(0, 14).map((d) => ({
      ...d,
      pieces: d.pieces.map((p) => ({
        ...p, label: TOPIC_LABEL[p.topic],
        posts: p.postIds.map((id) => posts.get(id)).filter((x): x is Post => !!x).map((x) => ({ id: x.id, platform: x.platform, label: PLATFORM_RULES[x.platform].label, language: x.language, status: x.status, hook: x.hook, body: x.body.slice(0, 200) })),
      })),
      skipped: d.skipped.map((x) => ({ ...x, label: TOPIC_LABEL[x.topic] })),
    }));
    const now = this.now();
    const learning = s.since ? Math.max(0, LEARN_AFTER_DAYS - Math.floor((now - Date.parse(s.since)) / 86400e3)) : LEARN_AFTER_DAYS;
    const storm = readStormState(await this.d.repo.getSetting(STORM_KEY).catch(() => null));
    const stormPieces = Object.values(await this.days(STORM_DAYS_KEY)).sort((a, b) => b.day.localeCompare(a.day)).slice(0, 5)
      .flatMap((d) => d.pieces.map((p) => ({ day: d.day, storm: p.storm, state: p.state, at: p.at, notes: p.notes, posts: p.postIds.map((id) => posts.get(id)).filter((x): x is Post => !!x).map((x) => ({ label: PLATFORM_RULES[x.platform].label, language: x.language, body: x.body.slice(0, 200) })) })));
    return {
      settings: s, days: list, stock, learningInDays: learning, buildsAt: "noon", slots: AUTOPILOT_SLOTS,
      storm: { watching: Boolean(this.d.alerts) && s.on, latest: storm.latest, lastCheckAt: storm.lastCheckAt, lastNote: storm.lastNote, pieces: stormPieces },
    };
  }
}
