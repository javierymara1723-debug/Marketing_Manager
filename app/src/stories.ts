// Stories service (George, Dec 14 2026): one story every 6 hours on Instagram and Facebook, made of job
// photos by the video server, English and Spanish taking turns. Each story is made up to 12 hours ahead,
// checked (safety, Texas insurance law, Spanish words) before anything is rendered, and sent to Metricool
// for its time once the video is finished. A story that fails anything is held back, never sent.
// Every story has the vidIQ voice reading its tip (George, Dec 14 2026: "we need voice over"). Like reels,
// no voice means no story: it is held, and the video server refuses a silent voice track too.
import type { Repository } from "./db/repository.ts";
import type { MediaItem, Post } from "./domain/types.ts";
import type { Language, Platform } from "./domain/rules.ts";
import { PLATFORM_RULES } from "./domain/platformRules.ts";
import { enabledPlatforms } from "./domain/enabled.ts";
import { addDays, dayOf, TOPICS, type Topic } from "./domain/planner.ts";
import { readStormState, STORM_KEY } from "./domain/storm.ts";
import {
  BAD_TIMING, canRetry, needsOtherWords, wasInterrupted, checkStoryLines, chooseStory, storyCuts, storyScript, MAKE_AHEAD_HOURS, MIN_LEAD_MINUTES, PHOTO_REUSE_DAYS, readStorySettings, STORIES_KEY, STORY_ANGLE, STORY_PLATFORMS,
  STORY_SLOTS_KEY, storyLanguage, storyLines, storyPlan, storyTimes, weatherFrom, whyLabel, type MarvaStoryPlan, type StoryPhoto, type StorySettings, type StorySlot,
} from "./domain/stories.ts";
import { STORY_TIPS, type Weather } from "./domain/storyTips.ts";

export const ACTOR = "stories";
export const NO_STORY_VOICE = "The voice over (vidIQ) isn't connected, so no story was made. A story always has a voice over.";
const KEEP_DAYS = 120;

export interface StoriesDeps {
  repo: Repository;
  studio: {
    createPost(input: { mediaIds: string[]; platform: Platform; language: Language }): Promise<Post>;
    applyDraft(id: string, content: { body: string; topicTag: string; hook?: string; angle?: string | null }): Promise<Post>;
    setMediaRef(id: string, ref: string | null): Promise<Post>;
    reject(id: string, actor: string, reason: string): Promise<Post>;
  };
  pipeline: {
    /** Every selected file, used or not (one per look-alike group). */
    showcasable(): Promise<MediaItem[]>;
    /** Puts a file back on the video server if it was cleaned up. */
    live(m: MediaItem): Promise<MediaItem>;
    approve(postId: string, actor: string, scheduledFor: string | null): Promise<Post>;
    send(postId: string): Promise<Post>;
  };
  renderer: {
    submit(plan: MarvaStoryPlan): Promise<string>;
    job(id: string): Promise<{ status: string; error: string | null }>;
    upload(bytes: Buffer): Promise<{ sourceId: string; isAudio?: boolean; duration: number }>;
  };
  /** The vidIQ voice (Chris in English, Francisco in Spanish). Without it every story is held. */
  voice?: { speak(script: string, language: Language): Promise<{ audioUrl: string; seconds: number; lineStarts: number[] }> };
  fetch?: typeof fetch;
  /** Logo and music from the reel kit (same MusicForSocial tracks, least used first). */
  kit: () => Promise<{ logoSourceId: string; music: { sourceId: string; beatPeriod: number; beatPhase: number } }>;
  /** Today's NWS forecast period for the Valley. Optional: weather tips only with it. */
  forecast?: () => Promise<unknown>;
  log?: (m: string) => void;
  now?: () => number;
}

export class Stories {
  private d: StoriesDeps;
  private running = false;
  private weatherCache: { at: number; value: Weather[] } | null = null;
  constructor(d: StoriesDeps) {
    this.d = d;
  }
  private now() {
    return this.d.now?.() ?? Date.now();
  }
  private log(m: string) {
    this.d.log?.(m);
  }

  async settings(): Promise<StorySettings> {
    return readStorySettings(await this.d.repo.getSetting(STORIES_KEY).catch(() => null));
  }
  async set(change: { on?: boolean }, actor: string): Promise<StorySettings> {
    const next = { ...(await this.settings()), ...(typeof change.on === "boolean" ? { on: change.on } : {}), changedBy: actor, changedAt: new Date(this.now()).toISOString() };
    await this.d.repo.setSetting(STORIES_KEY, next, actor);
    return next;
  }
  async slots(): Promise<Record<string, StorySlot>> {
    return ((await this.d.repo.getSetting(STORY_SLOTS_KEY).catch(() => null)) ?? {}) as Record<string, StorySlot>;
  }
  private async save(slots: Record<string, StorySlot>) {
    const oldest = new Date(this.now() - KEEP_DAYS * 86400e3).toISOString();
    for (const k of Object.keys(slots)) if (k < oldest) delete slots[k];
    await this.d.repo.setSetting(STORY_SLOTS_KEY, slots, ACTOR);
  }

  /** Every tick: send finished stories, then make the next one that's due (one per tick). */
  async run(): Promise<{ made: string | null; sent: number; held: number } | null> {
    if (this.running) return null;
    this.running = true;
    try {
      const s = await this.settings();
      const done = await this.finish(s.on);
      const made = s.on ? (await this.retry()) ?? (await this.makeNext()) : null;
      return { made, ...done };
    } catch (err) {
      this.log(`stories: ${(err as Error).message}`);
      return null;
    } finally {
      this.running = false;
    }
  }

  /** The Valley's weather now: a fresh storm warning, or today's forecast words. */
  private async weather(): Promise<Weather[]> {
    const now = this.now();
    if (this.weatherCache && now - this.weatherCache.at < 3 * 3600e3) return this.weatherCache.value;
    const out = new Set<Weather>();
    const storm = readStormState(await this.d.repo.getSetting(STORM_KEY).catch(() => null)).latest;
    if (storm && now - Date.parse(storm.ends || storm.onset) < 36 * 3600e3) out.add("storm");
    if (this.d.forecast) {
      const f = (await this.d.forecast().catch((err: Error) => { this.log(`forecast: ${err.message}`); return null; })) as { properties?: { periods?: unknown[] } } | null;
      for (const w of weatherFrom((f?.properties?.periods?.[0] ?? null) as Parameters<typeof weatherFrom>[0])) out.add(w);
    }
    this.weatherCache = { at: now, value: [...out] };
    return this.weatherCache.value;
  }

  /** Makes the next story time that has none yet, if it's within MAKE_AHEAD_HOURS. */
  private async makeNext(): Promise<string | null> {
    const now = this.now();
    const slots = await this.slots();
    // A time with no story yet, one whose video failed before its plan was kept (made again from the start),
    // one the app was stopped in the middle of, or one skipped over an hour ago (photos may have come in since).
    const free = (t: number) => { const x = slots[new Date(t).toISOString()]; return !x || (canRetry(x, now) && !x.plan) || wasInterrupted(x, now) || needsOtherWords(x, now) || (x.state === "skipped" && now - Date.parse(x.startedAt) >= 3600e3); };
    const at = storyTimes(now + MIN_LEAD_MINUTES * 60e3, now + MAKE_AHEAD_HOURS * 3600e3).find(free);
    if (at === undefined) return null;
    const key = new Date(at).toISOString();
    const again = !!slots[key] && slots[key]!.state !== "skipped";
    // Words whose timing didn't fit stay in the history, so another tip is picked.
    const failed = slots[key] && needsOtherWords(slots[key]!, now) ? [slots[key]!] : [];
    delete slots[key];
    const lang = storyLanguage(at);
    const photos = await this.photos();
    const ask = { at, history: [...Object.values(slots), ...failed], photos, weather: await this.weather() };
    let choice = chooseStory(ask);
    // No new photos left: earlier ones come back in a new mix, so the time isn't empty (George, Dec 25 2026).
    const repackaged = "skip" in choice;
    if (repackaged) choice = chooseStory({ ...ask, reuse: true });
    const base = { at: key, lang, jobId: null, postIds: [], notes: [], startedAt: new Date(now).toISOString() };
    if ("skip" in choice) {
      slots[key] = { ...base, topic: "tips", tipId: null, why: "homeowner tip", mediaIds: [], state: "skipped", notes: [choice.skip] };
      await this.save(slots);
      this.log(`${key}: skipped (${choice.skip})`);
      return key;
    }
    const slot: StorySlot = { ...base, topic: choice.topic, tipId: choice.tip.id, why: choice.why, mediaIds: choice.photos, state: "making", ...(again ? { retried: true } : {}) };
    slots[key] = slot;
    await this.save(slots);
    try {
      const lines = storyLines(choice.tip, choice.closing, lang);
      const problems = checkStoryLines(lines, lang);
      if (problems.length) throw new Error(`The words didn't pass the rules: ${problems.join(" ")}`);
      const items = await Promise.all(choice.photos.map(async (id) => {
        const m = await this.d.repo.getMedia(id);
        if (!m) throw new Error("A photo is gone from the library.");
        const live = await this.d.pipeline.live(m);
        if (!live.sourceId) throw new Error(`"${m.name}" isn't on the video server.`);
        return live;
      }));
      if (!this.d.voice) throw new Error(NO_STORY_VOICE);
      const kit = await this.d.kit();
      const said = storyScript(choice.tip, choice.closing, lang);
      const vo = await this.d.voice.speak(said.script, lang);
      const audio = await (this.d.fetch ?? fetch)(vo.audioUrl, { signal: AbortSignal.timeout(120_000) });
      if (!audio.ok) throw new Error(`Could not download the voice over (${audio.status}).`);
      const up = await this.d.renderer.upload(Buffer.from(await audio.arrayBuffer()));
      if (up.isAudio === false || !(up.duration >= 3)) throw new Error("The voice over came back empty or too short, so the story was not made.");
      const cuts = storyCuts(said.shots, vo.lineStarts, up.duration);
      if (!cuts) throw new Error(BAD_TIMING);
      const n = Object.values(slots).filter((x) => x.state !== "skipped").length;
      slot.plan = storyPlan({
        sourceIds: items.map((m) => m.sourceId!), lines, lang, music: kit.music, logoSourceId: kit.logoSourceId, voiceSourceId: up.sourceId, cuts, n,
      });
      slot.body = lines.map((l) => l.join(" ")).join("\n");
      slot.hook = lines[0]!.join(" ");
      slot.jobId = await this.d.renderer.submit(slot.plan);
      await this.makePosts(slot);
      this.log(`${key}: making ${lang} ${choice.topic} (${choice.why}, tip ${choice.tip.id})${repackaged ? " (repackaged photos)" : ""}${again ? " again" : ""}`);
    } catch (err) {
      slot.state = "held";
      slot.notes = [(err as Error).message];
      this.log(`${key}: held (${(err as Error).message})`);
    }
    slots[key] = slot;
    await this.save(slots);
    return key;
  }

  /** The Studio posts: one per place, same video, no caption (stories carry none). */
  private async makePosts(slot: StorySlot) {
    const on = enabledPlatforms();
    for (const platform of STORY_PLATFORMS.filter((p) => on.includes(p))) {
      const post = await this.d.studio.createPost({ mediaIds: slot.mediaIds, platform, language: slot.lang });
      slot.postIds.push(post.id);
      const drafted = await this.d.studio.applyDraft(post.id, { body: slot.body ?? "", topicTag: "", hook: slot.hook, angle: STORY_ANGLE });
      if (drafted.status !== "ready_for_review") throw new Error(drafted.violations.filter((v) => v.severity === "block").map((v) => v.message).join(" ") || drafted.error || "a check failed.");
      await this.d.studio.setMediaRef(post.id, `job:${slot.jobId}`);
    }
    if (!slot.postIds.length) throw new Error("No story places are connected in Metricool.");
  }

  /** A story whose video failed is rendered once more from its saved plan (same words, photos and paid voice). */
  private async retry(): Promise<string | null> {
    const now = this.now();
    const slots = await this.slots();
    const slot = Object.values(slots).sort((a, b) => a.at.localeCompare(b.at)).find((x) => canRetry(x, now) && x.plan);
    if (!slot) return null;
    const failed = slot.notes[0];
    Object.assign(slot, { state: "making", retried: true, postIds: [], notes: [] });
    try {
      slot.jobId = await this.d.renderer.submit(slot.plan!);
      await this.makePosts(slot);
      this.log(`${slot.at}: making again (${failed})`);
    } catch (err) {
      slot.state = "held";
      slot.notes = [(err as Error).message];
      this.log(`${slot.at}: held (${(err as Error).message})`);
    }
    await this.save(slots);
    return slot.at;
  }

  /** Photos that can be in a story, by roof system. */
  private async photos(): Promise<StoryPhoto[]> {
    return (await this.d.pipeline.showcasable())
      .filter((m) => m.kind === "photo")
      .map((m) => ({ id: m.id, topic: ((TOPICS as readonly string[]).includes(m.roofSystem ?? "") ? m.roofSystem : "tips") as Topic, score: m.score ?? 0 }));
  }

  /** Sends finished stories for their time; holds what failed or ran late. */
  async finish(on = true): Promise<{ sent: number; held: number }> {
    const slots = await this.slots();
    const now = this.now();
    let sent = 0, held = 0, changed = false;
    for (const slot of Object.values(slots)) {
      if (slot.state !== "making") continue;
      const posts = (await Promise.all(slot.postIds.map((id) => this.d.repo.getPost(id)))).filter((p): p is Post => !!p);
      const hold = async (note: string) => {
        slot.state = "held";
        slot.notes = [note];
        this.log(`${slot.at}: held (${note})`);
        for (const p of posts) if (["ready_for_review", "needs_fix"].includes(p.status)) await this.d.studio.reject(p.id, ACTOR, note).catch(() => {});
        held += posts.length;
        changed = true;
      };
      if (!on) { await hold("Stories were turned off before this one was sent."); continue; }
      let jobError = "";
      const job = slot.jobId ? await this.d.renderer.job(slot.jobId).catch((err: Error) => { jobError = err.message; return null; }) : null;
      if (job?.status === "failed") { await hold(`The video failed: ${job.error ?? "unknown error"}`); continue; }
      if (job?.status !== "done") {
        if (Date.parse(slot.at) < now + 10 * 60e3) await hold(`The video wasn't finished in time${jobError ? ` (${jobError})` : job ? ` (${job.status})` : ""}.`);
        else this.log(`${slot.at}: video ${slot.jobId} ${job ? job.status : `unreadable: ${jobError || "no job"}`}`);
        continue;
      }
      if (Date.parse(slot.at) < now + 10 * 60e3) { await hold("The video finished after its posting time."); continue; }
      changed = true;
      const notes: string[] = [];
      let n = 0;
      for (const p of posts) {
        const where = PLATFORM_RULES[p.platform].label;
        try {
          if (p.status === "ready_for_review") await this.d.pipeline.approve(p.id, ACTOR, slot.at);
          const r = await this.d.pipeline.send(p.id);
          if (r.status === "scheduled") n++;
          else notes.push(`${where}: Metricool said ${r.error ?? r.status}`);
        } catch (err) {
          notes.push(`${where}: ${(err as Error).message}`);
        }
      }
      slot.notes = notes;
      slot.state = n === 0 ? "held" : n < posts.length ? "partly_sent" : "sent";
      sent += n;
      held += posts.length - n;
      this.log(`${slot.at} ${slot.lang} ${slot.topic}: ${n} sent${notes.length ? ` (${notes.join(" | ")})` : ""}`);
    }
    if (changed) await this.save(slots);
    return { sent, held };
  }

  /** The Stories card on the Autopilot page. */
  async view() {
    const [s, slots, photos] = await Promise.all([this.settings(), this.slots(), this.photos()]);
    const now = this.now();
    const used = new Set(Object.values(slots).filter((x) => x.state !== "skipped" && Date.parse(x.at) >= now - PHOTO_REUSE_DAYS * 86400e3).flatMap((x) => x.mediaIds));
    const tipOf = new Map(STORY_TIPS.map((t) => [t.id, t]));
    const list = Object.values(slots).sort((a, b) => b.at.localeCompare(a.at)).slice(0, 12).map((x) => ({
      at: x.at, lang: x.lang, state: x.state, label: whyLabel(x), notes: x.notes, mediaIds: x.mediaIds,
      words: x.tipId ? (tipOf.get(x.tipId)?.[x.lang] ?? []).map((l) => l.join(" ")).join(" / ") : "",
    }));
    const next = storyTimes(now, now + 26 * 3600e3).slice(0, 4).map((t) => ({ at: new Date(t).toISOString(), lang: storyLanguage(t) }));
    return {
      settings: s, slots: list, next, tips: STORY_TIPS.length, voice: !!this.d.voice,
      photosLeft: photos.filter((p) => !used.has(p.id)).length, perDay: 4 * 4,
      reuseDays: PHOTO_REUSE_DAYS, today: dayOf(now), tomorrow: addDays(dayOf(now), 1),
    };
  }
}
