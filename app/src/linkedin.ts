// LinkedIn company page autopilot (George chose "Automatic, like Autopilot" on Dec 9 2026): every
// afternoon it makes tomorrow's LinkedIn post when tomorrow is Tuesday to Friday, and on every tick
// it sends finished posts to Metricool for 11 AM Central. A post that fails any check is held back
// and listed, never sent. The plan itself is in domain/linkedin.ts.
import type { Repository } from "./db/repository.ts";
import type { MediaItem, Post } from "./domain/types.ts";
import type { Language, Platform } from "./domain/rules.ts";
import { PLATFORM_RULES } from "./domain/platformRules.ts";
import { enabledPlatforms } from "./domain/enabled.ts";
import { addDays, dayOf, LEAD_MINUTES, slotTimes, type Topic } from "./domain/planner.ts";
import {
  angleFor, languageFor, LINKEDIN_DAYS_KEY, LINKEDIN_KEY, LINKEDIN_SLOT, PILLAR_LABEL, PILLAR_TAG, pickMedia, pillarFor,
  readLinkedInSettings, topicFor, type LinkedInDay, type LinkedInSettings,
} from "./domain/linkedin.ts";

export const LINKEDIN_ACTOR = "autopilot-linkedin";
const PLATFORM: Platform = "linkedin_post";
/** Tomorrow's post is made from this hour (Central) on. */
const BUILD_FROM_HOUR = 12;
/** A post still not written after this long is held back. */
const MAKING_HOURS = 6;
const KEEP_DAYS = 60;

export interface LinkedInDeps {
  repo: Repository;
  pipeline: {
    pickable(): Promise<MediaItem[]>;
    startPosts(input: { mediaIds: string[]; platforms: Platform[]; languages: Language[]; angle: string | null }): Promise<Post[]>;
    send(postId: string): Promise<Post>;
  };
  studio: { editPost(id: string, content: { body: string; topicTag: string; sitePath: string | null; hook?: string; title?: string }, actor: string): Promise<Post> };
  planner: { adopt(postIds: string[], at: Partial<Record<Language, string>>, topic: Topic, actor: string): Promise<{ approved: Post[]; errors: { post: Post; error: string }[] }> };
  log?: (m: string) => void;
  now?: () => number;
}

const hourCT = (t: number) => Number(new Intl.DateTimeFormat("en-US", { timeZone: "America/Chicago", hour: "numeric", hourCycle: "h23" }).format(new Date(t)));

export class LinkedInAutopilot {
  private d: LinkedInDeps;
  private running = false;
  constructor(d: LinkedInDeps) {
    this.d = d;
  }
  private now() {
    return this.d.now?.() ?? Date.now();
  }

  async settings(): Promise<LinkedInSettings> {
    return readLinkedInSettings(await this.d.repo.getSetting(LINKEDIN_KEY).catch(() => null));
  }
  async set(on: boolean, actor: string): Promise<LinkedInSettings> {
    const next = { on, changedBy: actor, changedAt: new Date(this.now()).toISOString() };
    await this.d.repo.setSetting(LINKEDIN_KEY, next, actor);
    return next;
  }
  async days(): Promise<Record<string, LinkedInDay>> {
    return ((await this.d.repo.getSetting(LINKEDIN_DAYS_KEY).catch(() => null)) ?? {}) as Record<string, LinkedInDay>;
  }
  private async save(days: Record<string, LinkedInDay>) {
    const oldest = addDays(dayOf(this.now()), -KEEP_DAYS);
    for (const k of Object.keys(days)) if (k < oldest) delete days[k];
    await this.d.repo.setSetting(LINKEDIN_DAYS_KEY, days, LINKEDIN_ACTOR);
  }

  /** Every tick: send what's finished; from noon Central, make tomorrow's post. */
  async run(force = false): Promise<{ built: string | null; sent: number; held: number } | null> {
    if (this.running) return null;
    this.running = true;
    try {
      const s = await this.settings();
      const live = s.on && enabledPlatforms().includes(PLATFORM);
      const done = await this.finish(live);
      let built: string | null = null;
      if (live && (force || hourCT(this.now()) >= BUILD_FROM_HOUR)) {
        // Also today, when it's turned on in the morning before 11.
        for (const day of [dayOf(this.now()), addDays(dayOf(this.now()), 1)]) {
          if (day === dayOf(this.now()) && !force) continue;
          if (pillarFor(day) && !(await this.days())[day] && (await this.build(day))) built = day;
        }
      }
      return { built, ...done };
    } catch (err) {
      this.d.log?.(`linkedin: ${(err as Error).message}`);
      return null;
    } finally {
      this.running = false;
    }
  }

  /** Starts one day's post. Returns null when the day has no post or its time has passed. */
  async build(day: string): Promise<LinkedInDay | null> {
    const pillar = pillarFor(day);
    if (!pillar) return null;
    const at = slotTimes(day, [LINKEDIN_SLOT])[0]!;
    if (at < this.now() + (LEAD_MINUTES + 30) * 60e3) return null;
    const days = await this.days();
    const language = languageFor(day, pillar);
    const record: LinkedInDay = {
      day, pillar, language, mediaId: null, postId: null, at: new Date(at).toISOString(), state: "making", notes: [], startedAt: new Date(this.now()).toISOString(),
    };
    const usedOnLinkedIn = new Set(Object.values(days).map((x) => x.mediaId).filter((x): x is string => !!x));
    const fresh = await this.d.pipeline.pickable();
    const all = await this.d.repo.listMedia("selected");
    const media = pickMedia(pillar, fresh, all, usedOnLinkedIn);
    if (!media) {
      record.state = "held";
      record.notes = [pillar === "proof" || pillar === "tip" ? "No commercial roof photo left that LinkedIn hasn't had. Add commercial job photos to the Drive folder." : "No photo left that LinkedIn hasn't had."];
    } else {
      record.mediaId = media.id;
      try {
        const [post] = await this.d.pipeline.startPosts({ mediaIds: [media.id], platforms: [PLATFORM], languages: [language], angle: angleFor(pillar) });
        record.postId = post?.id ?? null;
        if (!record.postId) throw new Error("No post was made.");
      } catch (err) {
        record.state = "held";
        record.notes = [`Couldn't start: ${(err as Error).message}`];
      }
    }
    days[day] = record;
    await this.save(days);
    this.d.log?.(`linkedin built ${day} ${pillar} ${language}: ${record.state}${record.notes.length ? ` (${record.notes.join(" ")})` : ""}`);
    return record;
  }

  /** Sends finished posts; holds back what failed a check, took too long, or was stopped. */
  async finish(live = true): Promise<{ sent: number; held: number }> {
    const days = await this.days();
    let sent = 0, held = 0, changed = false;
    for (const rec of Object.values(days)) {
      if (rec.state !== "making" || !rec.postId) continue;
      let post = await this.d.repo.getPost(rec.postId);
      const late = this.now() - Date.parse(rec.startedAt) > MAKING_HOURS * 3600e3;
      if (!live) {
        rec.state = "held";
        rec.notes = ["LinkedIn autopilot was stopped before this was sent. It's in the Studio if you want to send it yourself."];
        held++; changed = true;
        continue;
      }
      if (post?.status === "drafting" && !late) continue;
      changed = true;
      const fail = (why: string) => { rec.state = "held"; rec.notes = [why]; held++; };
      if (!post) { fail("The post is gone."); continue; }
      if (post.status === "drafting") { fail("Took too long to write."); continue; }
      // Hiring and customer-care posts carry their own tag, which sets their ask and hashtags.
      if ((rec.pillar === "hiring" || rec.pillar === "care") && ["ready_for_review", "needs_fix"].includes(post.status)) {
        const tag = PILLAR_TAG[rec.pillar][rec.language];
        if (post.topicTag !== tag)
          post = await this.d.studio.editPost(post.id, { body: post.body, topicTag: tag, sitePath: null, hook: post.hook, title: post.title }, LINKEDIN_ACTOR).catch(() => post!);
      }
      if (post.status === "needs_fix") { fail(post.violations.filter((v) => v.severity === "block").map((v) => v.message).join(" ") || "A check failed."); continue; }
      if (post.status !== "ready_for_review") { fail(post.error ?? `The post is ${post.status}.`); continue; }
      if (Date.parse(rec.at) < this.now() + 10 * 60e3) { fail("Finished after its posting time."); continue; }
      const media = rec.mediaId ? await this.d.repo.getMedia(rec.mediaId) : null;
      try {
        const r = await this.d.planner.adopt([post.id], { [rec.language]: rec.at }, topicFor(rec.pillar, media?.roofSystem ?? null), LINKEDIN_ACTOR);
        if (!r.approved.length) { fail(r.errors.map((e) => e.error).join(" ") || "Couldn't plan it."); continue; }
        const out = await this.d.pipeline.send(post.id).catch((err: Error) => ({ ...post!, status: "failed", error: err.message }) as Post);
        if (out.status === "scheduled") { rec.state = "sent"; rec.notes = []; sent++; }
        else fail(`Metricool said ${out.error ?? out.status}`);
      } catch (err) {
        fail(`Couldn't plan it: ${(err as Error).message}`);
      }
      this.d.log?.(`linkedin ${rec.day} ${rec.pillar}: ${rec.state}${rec.notes.length ? ` (${rec.notes.join(" ")})` : ""}`);
    }
    if (changed) await this.save(days);
    return { sent, held };
  }

  /** For the Autopilot page. */
  async view() {
    const [s, days] = await Promise.all([this.settings(), this.days()]);
    const list = await Promise.all(
      Object.values(days).sort((a, b) => b.day.localeCompare(a.day)).slice(0, 12).map(async (d) => {
        const p = d.postId ? await this.d.repo.getPost(d.postId) : null;
        return { ...d, label: PILLAR_LABEL[d.pillar], body: p?.body.slice(0, 240) ?? "", status: p?.status ?? null };
      }),
    );
    return { settings: s, enabled: enabledPlatforms().includes(PLATFORM), days: list, schedule: "Tue to Fri, 11 AM Central", label: PLATFORM_RULES[PLATFORM].label };
  }
}
