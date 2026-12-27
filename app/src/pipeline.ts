// Wires the steps together: Drive -> selection -> drafts -> render -> approval -> Metricool.
// Each step only moves items through Studio, so a crash at any point leaves
// every item in a visible status that the next tick can pick up again.
import { STORY_ANGLE } from "./domain/stories.ts";
import type { Repository } from "./db/repository.ts";
import { NotFoundError, RuleError, type Studio } from "./domain/studio.ts";
import type { MediaItem, Post } from "./domain/types.ts";
import { hookStyleOf, isSilentReel, reelPostingSlot, SILENT_REEL, type ReelRenderRecipe } from "./domain/reelRecipe.ts";
import { PLATFORM_INFO, youtubeTitle, type Language, type Platform } from "./domain/rules.ts";
import { pickTitle } from "./domain/titlePick.ts";
import {
  analyzeMedia, inferRoofSystem, isEditedName, EDITED_REASON, REVIEW_PREFIX, REVIEW_ROOF, REVIEW_VISUAL,
  REVIEWED_DRIVE_FOLDER, type MediaJudge, type Precheck,
} from "./ai/selection.ts";
import { judgeInspection, describeInspection, type Inspection } from "./domain/mediaQuality.ts";
import { findDuplicate, duplicateReason, type PrintEntry } from "./domain/duplicates.ts";
import { fingerprint, groupSimilar } from "./domain/fingerprint.ts";
import { draftBatch, draftPost, type DraftWriter } from "./ai/drafts.ts";
import { SITE_PAGES } from "./domain/sitePages.ts";
import { DEFAULT_REEL_RULES, REEL_RULES_KEY, readReelRules, type ReelRules } from "./domain/reelRules.ts";
import { createHash } from "node:crypto";
import type { DriveFile } from "./integrations/drive.ts";
import type { ClipPlan, RenderJob, SourceInfo } from "./integrations/renderer.ts";
import {
  checkLayout, defaultDestination, destinationsFor, layoutOf, moveItems, needsSafeAreaOk, reviewOf, SAFE_AREA_HOLD, SAFE_PROFILES, suggestLayout,
  type MeasuredLayout, type ReelLayout, type SafeAreaReview, type SafeDestination,
} from "./domain/safeArea.ts";
import type { ImageInput } from "./ai/claude.ts";
import { sendApproved, syncStatuses, type MetricoolClient } from "./integrations/metricool.ts";
import { EVICTED_KEY } from "./storage.ts";
import type { FootageLooker } from "./ai/footage.ts";
import { FOOTAGE_KEY, judgeFrames, LOOK_VERSION, matchClips, personLook, tally, type Look } from "./domain/footage.ts";
import { CLIP_PREP_HOLD, clipPrepRecord, isClipPrep, quarantineClipPrep } from "./clipPrep.ts";

export const MAX_SOURCE_BYTES = 1024 ** 3;
export const MAX_REEL_SECONDS = 45;
/** Media id -> picture fingerprint ("" when the preview could not be read). */
export const FINGERPRINTS_KEY = "media_fingerprints";
/** Media ids already given the second look for baked-in edits. */
export const EDIT_CHECKED_KEY = "edit_checked";
/** Files sorted after this already went through the edit rule. */
export const EDIT_RULE_SINCE = "2026-12-04T07:00:00.000Z";
/** Largest file a person can upload from the page. */
export const MAX_UPLOAD_BYTES = 300 * 1024 ** 2;

/** How many new files the Studio checks a day; set on the Photo library page. */
export const ANALYZE_PER_DAY_KEY = "analyze_per_day";
/** Media id -> picture fingerprints of the file (one per sampled frame), for duplicates across the library. */
/** Frames spread from start to end for matching duplicate videos. */
export const VIDEO_FRAMES = 10;
export const PRINTS_KEY = "media_prints";
/** Files already picked that got the Dec 6 quality and duplicate check once. */
export const QUALITY_CHECKED_KEY = "quality_checked";
/** Files a person kept with "Use it anyway": no automatic check skips them again. */
export const KEPT_BY_PERSON_KEY = "kept_by_person";
export const ANALYZE_CHOICES = [30, 60, 100] as const;
/** A post in one of these has gone out (or is about to): its files count as used. */
const USED_POST = new Set(["approved", "sending", "scheduled", "published"]);

/** What the look at the pictures found: "waiting" until it has been looked at. Missing in the demo, where nothing looks. */
export interface FootageState { state: "ok" | "waiting" | "no"; standingSeam: boolean; why: string | null }
export type PickableMedia = MediaItem & { similar: number; footage?: FootageState };
/** A picked file, used before or not, with what was already done with it (George, Dec 25 2026: the day is always full). */
export type ReusableMedia = PickableMedia & {
  /** Last time it (or a look-alike) went out, or null when it never did. */
  usedAt: string | null;
  /** The photo posts that opened on it: when, and all their photos. */
  covers: { at: string; mediaIds: string[] }[];
};
/** Post ids whose reel may use footage from earlier reels. Kept, so a restart while they're made doesn't lose it. */
export const REUSE_POSTS_KEY = "reuse_posts";
type ReelRender = { jobId: string; recipe: ReelRenderRecipe | null };

export interface PipelineDeps {
  studio: Studio;
  repo: Repository;
  drive: { listMedia(folderId: string): Promise<DriveFile[]>; download(fileId: string): Promise<Buffer> };
  folderId: string;
  renderer: {
    upload(bytes: Buffer): Promise<SourceInfo>;
    frames(sourceId: string, count?: number): Promise<ImageInput[]>;
    submit(plan: ClipPlan): Promise<string>;
    job(jobId: string): Promise<RenderJob>;
    publishRef(mediaRef: string, fit?: "instagram"): Promise<string>;
    /** True when renderer v2 answers; files wait as "new" until then instead of failing. */
    ready?(): Promise<boolean>;
    /** Quality and already-edited measures (Dec 6 renderer); null when the video server is older. */
    inspect?(sourceId: string): Promise<Inspection | null>;
    /** Where a finished reel's words and logos are (Dec 23 renderer); null when it can't say. */
    layout?(jobId: string): Promise<MeasuredLayout | null>;
    relayout?(jobId: string, layout: ReelLayout): Promise<string>;
  };
  judge: MediaJudge;
  /**
   * Looks at every clip before a reel may use it, so the footage matches the subject (George, Dec 22 2026).
   * Always set in production. Without it (demo, tests) clips are only sorted by their labels.
   */
  footage?: FootageLooker;
  writer: DraftWriter;
  metricool: Pick<MetricoolClient, "createPost" | "getStatus"> & Partial<Pick<MetricoolClient, "pinterestBoards">>;
  log?: (msg: string) => void;
  /** Demo and tests only: lets the simple cut (no voice) through. Never set in production: a reel without a voice over is never sent. */
  silentReelsOk?: boolean;
  /** Approved-style reels (voice, music, intro/outro). Without it, reels fall back to the simple cut. */
  reels?: {
    make(input: {
      media: MediaItem[]; language: Language; caption: string; hook: string; guide: string; hookSeconds?: number; standingSeam?: boolean; reuse?: boolean; liveJobs?: Set<string>;
      onRecipe?: (recipe: ReelRenderRecipe) => void;
    }): Promise<string>;
    commit?(jobId: string): Promise<void>;
    release?(jobId: string): Promise<void>;
    copyUse?(from: string, to: string): Promise<void>;
    footage?(media: MediaItem[], language: Language, liveJobs?: Set<string>): Promise<{ detail: string }>;
  };
  /** vidIQ title scoring for YouTube Shorts at send time. Without it, Shorts keep the AI-written title. */
  titles?: { score(title: string): Promise<number>; suggest(input: { title: string; description: string; language: Language }): Promise<{ title: string; score: number }[]> };
  /** Most files checked per day, so a big backlog can't overload or fill the video server. */
  analyzePerDay?: number;
}

const firstSentence = (body: string) => {
  const s = body.split(/(?<=[.!?¡¿])\s/)[0]!.trim();
  if (s.length <= 110) return s;
  return s.slice(0, 107).replace(/\s+\S*$/, "") + "...";
};

/** A simple, predictable reel: the middle of each video, photos as 3-second stills, a hook and a CTA. */
export function planReel(media: MediaItem[], body: string, language: Language, rules: ReelRules = DEFAULT_REEL_RULES, hookText = ""): ClipPlan {
  const clips: ClipPlan["clips"] = [];
  let total = 0;
  const maxTotal = Math.min(rules.maxSeconds, 90);
  for (const m of media) {
    if (!m.sourceId) continue;
    const isPhoto = m.kind === "photo" || !m.duration;
    const len = isPhoto ? rules.photoSeconds : Math.min(rules.clipSeconds, m.duration!);
    if (len < 0.5 || total + len > maxTotal) continue;
    const start = isPhoto ? 0 : Math.round(((m.duration! - len) / 2) * 1000) / 1000;
    clips.push({ sourceId: m.sourceId, start, end: Math.round((start + len) * 1000) / 1000 });
    total += len;
  }
  if (clips.length === 0) throw new Error("No usable clips for this reel.");
  const captions: ClipPlan["captions"] = [];
  const hook = hookText.trim() || firstSentence(body);
  if (hook) captions.push({ text: hook, start: 0, end: Math.min(rules.hookSeconds, total) });
  if (rules.showCta && total >= rules.hookSeconds + 3)
    captions.push({
      text: language === "es" ? rules.ctaEs : rules.ctaEn,
      start: Math.round((total - 3) * 1000) / 1000,
      end: Math.round(total * 1000) / 1000,
    });
  return { clips, captions };
}

const needsReelFor = (post: Post, media: MediaItem[]) => PLATFORM_INFO[post.platform].video || media.some((m) => m.kind === "video");

export class Pipeline {
  private d: PipelineDeps;
  private running = false;
  private analyzed = { day: "", count: 0 };
  private reviewedDriveFiles = new Set<string>();
  /** Same clips and captions = same video: posts that share them share one render. */
  private renders = new Map<string, Promise<ReelRender>>();
  /** Reels made since start, so one just finished counts as in use before its posts point at it. */
  private madeJobs = new Map<string, number>();
  /** Reels a person asked to redo: never handed out again. */
  private replaced = new Set<string>();

  async reelRules(): Promise<ReelRules> {
    return readReelRules(await this.d.repo.getSetting(REEL_RULES_KEY).catch(() => null));
  }
  constructor(deps: PipelineDeps) {
    this.d = deps;
  }
  private log(msg: string) {
    this.d.log?.(msg);
  }

  /** Restores running at the moment, per media id, so two posts needing the same clip upload it once. */
  private restoring = new Map<string, Promise<MediaItem>>();

  /**
   * The media item with its file on the video server. A raw footage copy the disk cleanup deleted
   * (storage.ts) is downloaded from Drive and uploaded again first (Dec 10, 2026).
   */
  async live(m: MediaItem): Promise<MediaItem> {
    if (!m.sourceId) return m;
    const gone = ((await this.d.repo.getSetting(EVICTED_KEY).catch(() => null)) ?? {}) as Record<string, string>;
    if (!gone[m.sourceId]) return m;
    let p = this.restoring.get(m.id);
    if (!p) {
      p = this.restore(m).finally(() => this.restoring.delete(m.id));
      this.restoring.set(m.id, p);
    }
    return p;
  }

  private async restore(m: MediaItem): Promise<MediaItem> {
    const fresh = (await this.d.repo.getMedia(m.id)) ?? m;
    const old = fresh.sourceId;
    const gone = ((await this.d.repo.getSetting(EVICTED_KEY).catch(() => null)) ?? {}) as Record<string, string>;
    if (!old || !gone[old]) return fresh;
    if (fresh.driveFileId.startsWith("upload:")) throw new Error(`"${fresh.name}" is no longer on the video server. Upload it again.`);
    const src = await this.d.renderer.upload(await this.d.drive.download(fresh.driveFileId));
    const next: MediaItem = { ...fresh, sourceId: src.sourceId };
    if (!(await this.d.repo.updateMedia(next, fresh.status))) throw new Error(`"${fresh.name}" changed while it came back from Drive. Try again.`);
    const now = ((await this.d.repo.getSetting(EVICTED_KEY).catch(() => null)) ?? {}) as Record<string, string>;
    delete now[old];
    await this.d.repo.setSetting(EVICTED_KEY, now, "system");
    this.log(`[storage] brought "${fresh.name}" back from Drive`);
    return next;
  }

  /** Frames of a media item's file, bringing it back from Drive first if the cleanup deleted it. */
  private async framesOf(m: MediaItem, count: number): Promise<ImageInput[]> {
    const x = await this.live(m);
    return this.d.renderer.frames(x.sourceId!, count);
  }

  private async looks(): Promise<Record<string, Look>> {
    // A failed read throws: saving over it would forget every clip and every label a person set.
    const all = ((await this.d.repo.getSetting(FOOTAGE_KEY)) ?? {}) as Record<string, Look>;
    return Object.fromEntries(Object.entries(all).filter(([, l]) => l.v === LOOK_VERSION || l.by === "person"));
  }

  /** Saves one at a time, so two looks that finish together don't overwrite each other. */
  private saving: Promise<unknown> = Promise.resolve();
  private saveLook(id: string, make: (before: Look | undefined) => Look): Promise<Look> {
    const next = this.saving.catch(() => {}).then(async () => {
      const all = await this.looks();
      const look = make(all[id]);
      await this.d.repo.setSetting(FOOTAGE_KEY, { ...all, [id]: look }, "system");
      return look;
    });
    this.saving = next;
    return next;
  }

  /** Looks running now, per media id: the English and Spanish reel of the same clips share them. */
  private looking = new Map<string, Promise<Look>>();
  private lookAt(m: MediaItem): Promise<Look> {
    let p = this.looking.get(m.id);
    if (!p) {
      p = this.lookNow(m).finally(() => this.looking.delete(m.id));
      this.looking.set(m.id, p);
    }
    return p;
  }

  private async lookNow(m: MediaItem): Promise<Look> {
    if (await isClipPrep(this.d.repo, m)) {
      const admission = (await clipPrepRecord(this.d.repo, m))?.admission;
      const ok = !!admission?.complete && admission.system !== "other";
      return this.saveLook(m.id, () => ({ v: LOOK_VERSION, at: admission?.at ?? new Date().toISOString(), by: "person", system: admission?.system ?? null,
        standingSeam: ok && !!admission?.standingSeam, ok, why: ok ? null : CLIP_PREP_HOLD }));
    }
    const images = await this.framesOf(m, m.kind === "video" ? VIDEO_FRAMES : 1);
    if (!images.length) throw new Error("No picture could be read from this file.");
    const report = await this.d.footage!.look({ item: m, images });
    const found = judgeFrames(report.frames, new Date().toISOString(), m.roofSystem);
    // A label a person set while this was running stays.
    const look = await this.saveLook(m.id, (before) => (before?.by === "person" ? before : found));
    if (look.by === "person") return look;
    this.log(`[footage] ${m.name}: ${look.system ?? "no roof"}${look.standingSeam ? " (standing seam)" : ""}${look.ok ? "" : `, not used in reels. ${look.why}`} [labelled ${m.roofSystem ?? "nothing"}; ${tally(report.frames)}] ${report.description}`);
    // What the pictures show replaces the label guessed from the file and folder names.
    if (look.system && look.system !== m.roofSystem) await this.d.studio.setRoofSystem(m.id, look.system, "system");
    if (report.description && m.kind === "video") {
      const now = await this.d.repo.getMedia(m.id);
      if (now?.status === "selected") await this.d.studio.describeMedia(m.id, { score: now.score ?? 0, description: report.description });
    }
    return look;
  }

  /** Clips whose look failed lately (Claude or the video server was down): tried again after an hour. */
  private lookFailed = new Map<string, number>();

  /** Looks at picked files nobody has looked at yet, a few per run: unused videos first, best first, then photos,
   * then videos from earlier posts (Autopilot may use those again when nothing new is left). */
  async lookSome(limit = 6, now = Date.now()): Promise<number> {
    if (!this.d.footage) return 0;
    const [looks, used] = [await this.looks(), await this.usedMedia()];
    const todo = (await this.d.repo.listMedia("selected"))
      .filter((m) => m.sourceId && !looks[m.id] && (m.kind === "video" || !used.has(m.id)) && now - (this.lookFailed.get(m.id) ?? 0) > 3600e3)
      .sort((a, b) => Number(used.has(a.id)) - Number(used.has(b.id)) || (a.kind === b.kind ? 0 : a.kind === "video" ? -1 : 1) || (b.score ?? 0) - (a.score ?? 0))
      .slice(0, limit);
    let done = 0;
    for (const m of todo) {
      try {
        await this.lookAt(m);
        done++;
      } catch (err) {
        this.lookFailed.set(m.id, now);
        this.log(`[footage] ${m.name} could not be looked at: ${(err as Error).message}`);
      }
    }
    return done;
  }

  /** A person sets the roof system: it wins over what the Studio saw. */
  async setRoofSystem(id: string, system: string | null, actor: string): Promise<MediaItem> {
    const before = await this.d.repo.getMedia(id);
    if (before && await isClipPrep(this.d.repo, before)) throw new RuleError("Use Clip Prep review to change this locally reviewed clip's roof system.");
    const item = await this.d.studio.setRoofSystem(id, system, actor);
    if (this.d.footage) await this.saveLook(id, (before) => personLook(before, system, new Date().toISOString()));
    return item;
  }

  /** The reel's media without the clips that don't show its subject. Throws when no clip is left. */
  private async onSubject(media: MediaItem[], post: Post): Promise<{ media: MediaItem[]; standingSeam?: boolean }> {
    const videos = media.filter((m) => m.kind === "video");
    if (!videos.length) return { media };
    const prepared = await Promise.all(videos.map((m) => isClipPrep(this.d.repo, m)));
    if (!this.d.footage && !prepared.some(Boolean)) return { media };
    const looks = await this.looks();
    for (let i = 0; i < videos.length; i++) {
      const m = videos[i]!;
      if (prepared[i] || !looks[m.id]) looks[m.id] = await this.lookAt(m);
    }
    const r = matchClips(videos.map((m) => ({ id: m.id, name: m.name, seconds: m.duration ?? 0 })), looks, `${post.hook}\n${post.body}\n${post.draftAngle ?? ""}`);
    for (const { clip, why } of r.dropped) this.log(`[footage] post ${post.id}: left out ${clip.name}. ${why}`);
    if (!r.keep.length) throw new Error(`None of these clips show what this reel is about. ${r.dropped.map((x) => `"${x.clip.name}": ${x.why}`).join(" ")} Pick other clips.`.slice(0, 500));
    const keep = new Set(r.keep.map((c) => c.id));
    return { media: media.filter((m) => m.kind !== "video" || keep.has(m.id)), standingSeam: r.standingSeam };
  }

  /** Read the reviewed folder evidence from the Drive tree. */
  private async scanDrive(): Promise<DriveFile[]> {
    try {
      const files = await this.d.drive.listMedia(this.d.folderId);
      this.reviewedDriveFiles = new Set(files.filter((f) => f.folders?.includes(REVIEWED_DRIVE_FOLDER)).map((f) => f.id));
      return files;
    } catch (err) {
      this.reviewedDriveFiles.clear();
      throw err;
    }
  }

  /** New files in the Drive folder become media items (once each). */
  async intake(): Promise<number> {
    let added = 0;
    // Drive's checksum finds byte-for-byte copies ("IMG_2649 2.MOV"): the oldest file is the original.
    const first = new Map<string, { id: string; name: string }>();
    const used = await this.usedMedia();
    for (const f of await this.scanDrive()) {
      if (f.size !== null && f.size > MAX_SOURCE_BYTES) continue;
      const original = f.md5 ? first.get(f.md5) : undefined;
      if (f.md5 && !original) first.set(f.md5, { id: f.id, name: f.name });
      const existing = await this.d.repo.getMediaByDriveId(f.id);
      const localOnly = !!f.properties?.marvaClipPrep || !!await isClipPrep(this.d.repo, { driveFileId: f.id, name: f.name });
      if (localOnly) {
        if (f.properties?.marvaClipPrep) await quarantineClipPrep(this.d.repo, f.id);
        const item = existing ?? await this.d.studio.registerMedia({ driveFileId: f.id, name: f.name, mimeType: f.mimeType, roofSystem: null });
        if (item.status === "new") await this.rejectFromIntake(item, CLIP_PREP_HOLD);
        if (!existing) added++;
        continue;
      }
      const reason = original ? `Duplicate: exact copy of "${original.name}".` : null;
      const roofSystem = inferRoofSystem(f.name, f.folders);
      if (existing) {
        if (!reason) {
          // A Drive file already waiting when folder labels were introduced can still use its label.
          if (roofSystem && !existing.roofSystem && (existing.status === "new" || existing.rejectReason === REVIEW_ROOF))
            await this.d.repo.updateMedia({ ...existing, roofSystem }, existing.status);
          continue;
        }
        // Registered before copies were checked: skip it now unless it is in a post or a person kept it.
        if (existing.status === "new") await this.rejectFromIntake(existing, reason);
        else if (existing.status === "selected" && !used.has(existing.id) && !(await this.keptByPerson(existing.id)))
          await this.d.studio.overrideMedia(existing.id, false, "system", reason);
        continue;
      }
      const item = await this.d.studio.registerMedia({ driveFileId: f.id, name: f.name, mimeType: f.mimeType, roofSystem });
      if (reason) await this.rejectFromIntake(item, reason);
      added++;
    }
    return added;
  }

  private async rejectFromIntake(item: MediaItem, reason: string) {
    await this.d.studio.startAnalysis(item.id);
    await this.d.studio.finishAnalysis(item.id, { keep: false, score: 0, description: "", roofSystem: item.roofSystem, reason });
  }

  private async keptByPerson(id: string): Promise<boolean> {
    const kept = ((await this.d.repo.getSetting(KEPT_BY_PERSON_KEY).catch(() => null)) ?? []) as string[];
    return kept.includes(id);
  }

  /** Analysis that was cut off (restart, crash) is marked failed so a person can retry it. */
  async failStuck(now = Date.now(), maxMinutes = 30): Promise<void> {
    for (const m of await this.d.repo.listMedia("analyzing"))
      if (now - Date.parse(m.updatedAt) > maxMinutes * 60e3) await this.d.studio.failAnalysis(m.id, "Analysis was interrupted.");
  }

  /** Copies new files to the renderer for inspection. */
  /** Retry newly reviewed files, then check the newest files, within the daily limit. */
  async analyzePending(limit = 5, now = new Date()): Promise<number> {
    const day = now.toISOString().slice(0, 10);
    if (this.analyzed.day !== day) this.analyzed = { day, count: 0 };
    const room = Math.min(limit, (await this.perDay()) - this.analyzed.count);
    if (room <= 0) return 0;
    // Videos first (reels need them), then photos; newest first within each.
    const pending = this.reviewedDriveFiles.size
      ? (await this.d.repo.listMedia("rejected")).filter((item) => this.canRetryReview(item)).slice(0, room)
      : [];
    if (pending.length < room) pending.push(...(await this.d.repo.listMedia("new"))
      .sort((a, b) => (a.kind === b.kind ? 0 : a.kind === "video" ? -1 : 1) || b.createdAt.localeCompare(a.createdAt))
      .slice(0, room - pending.length));
    for (const item of pending) {
      this.analyzed.count++;
      await this.analyzeOne(item);
    }
    return pending.length;
  }

  private canRetryReview(item: MediaItem) {
    return item.status === "rejected" && !!item.roofSystem && this.reviewedDriveFiles.has(item.driveFileId) &&
      (item.rejectReason === REVIEW_VISUAL || item.rejectReason === REVIEW_ROOF);
  }

  async perDay(): Promise<number> {
    const set = Number(await Promise.resolve().then(() => this.d.repo.getSetting(ANALYZE_PER_DAY_KEY)).catch(() => null));
    return (ANALYZE_CHOICES as readonly number[]).includes(set) ? set : (this.d.analyzePerDay ?? 30);
  }

  /** Media id -> when its first post went out. */
  async usedMedia(): Promise<Map<string, string>> {
    const used = new Map<string, string>();
    for (const p of await this.d.repo.listPosts())
      if (USED_POST.has(p.status)) {
        const at = p.approvedAt ?? p.updatedAt;
        for (const id of p.mediaIds) if (!used.has(id) || at < used.get(id)!) used.set(id, at);
      }
    return used;
  }

  /** For the Photo library: every file, with when it was used and the daily check count. */
  async library() {
    const [media, used, perDay] = await Promise.all([this.d.repo.listMedia(), this.usedMedia(), this.perDay()]);
    return {
      perDay,
      choices: ANALYZE_CHOICES,
      media: media.map((m) => ({ ...m, usedAt: used.get(m.id) ?? null, needsReview: m.status === "rejected" && m.rejectReason?.startsWith(REVIEW_PREFIX) === true })),
    };
  }

  /** A person retries a file whose analysis failed. */
  async reanalyze(mediaId: string): Promise<MediaItem> {
    const item = await this.d.repo.getMedia(mediaId);
    if (!item) throw new Error("Media not found");
    if (!item.driveFileId.startsWith("upload:"))
      await this.scanDrive().catch((err) => this.log(`Review folder check: ${(err as Error).message}`));
    await this.analyzeOne(item);
    return (await this.d.repo.getMedia(mediaId))!;
  }

  private async analyzeOne(item: MediaItem, bytes?: Buffer) {
    if (await isClipPrep(this.d.repo, item)) {
      if (item.status === "new") await this.rejectFromIntake(item, CLIP_PREP_HOLD);
      return;
    }
    const retryReview = this.canRetryReview(item);
    return analyzeMedia(
      {
        studio: this.d.studio,
        judge: this.d.judge,
        precheck: (m, images) => this.precheck(m, images),
        loadImages: async (m) => {
          if (retryReview && m.sourceId) return this.framesOf(m, m.kind === "video" ? VIDEO_FRAMES : 1);
          if (!bytes && m.driveFileId.startsWith("upload:")) {
            // An uploaded file lives only on the renderer: look at the copy there again.
            if (!m.sourceId) throw new Error("This upload did not finish. Upload it again.");
            await this.d.studio.setMediaSource(m.id, m.sourceId, m.duration ?? 0);
            return this.d.renderer.frames(m.sourceId, m.kind === "video" ? 8 : 1);
          }
          const src = await this.d.renderer.upload(bytes ?? (await this.d.drive.download(m.driveFileId)));
          await this.d.studio.setMediaSource(m.id, src.sourceId, src.isImage ? 0 : src.duration);
          return this.d.renderer.frames(src.sourceId, m.kind === "video" ? VIDEO_FRAMES : 1);
        },
      },
      item,
      retryReview,
    );
  }

  /** Check the video server's measurements and compare against duplicates in the library. */
  async precheck(item: MediaItem, images: ImageInput[]): Promise<Precheck> {
    const fresh = (await this.d.repo.getMedia(item.id)) ?? item;
    let report: Inspection | null = null;
    if (fresh.sourceId && this.d.renderer.inspect)
      report = await this.d.renderer.inspect(fresh.sourceId).catch((err) => (this.log(`inspect ${item.name}: ${(err as Error).message}`), null));
    if (report) this.log(`[media] ${item.name}: ${describeInspection(report)}`);
    const verdict = judgeInspection(report);
    if (verdict.skip) return { skip: verdict.skip };
    return { inspection: report, reviewed: this.reviewedDriveFiles.has(item.driveFileId), ...await this.recordPrints(fresh, images, report) };
  }

  /**
   * Saves the file's picture fingerprints and checks them against every picked file.
   * A stronger copy replaces older footage only after the new file has passed its checks.
   */
  private async recordPrints(item: MediaItem, images: ImageInput[], report: Inspection | null): Promise<Precheck> {
    const f: string[] = [];
    for (const img of images) {
      try {
        f.push(fingerprint(Buffer.from(img.base64, "base64")));
      } catch {
        // unreadable frame: skip it
      }
    }
    if (!f.length) return {};
    const prints = await this.prints();
    const entry: PrintEntry = {
      k: item.kind, f, px: report ? report.width * report.height : 0, d: report?.duration ?? item.duration ?? 0,
    };
    prints[item.id] = entry;
    await this.d.repo.setSetting(PRINTS_KEY, prints, "system");
    return this.settleDuplicate(item, entry, prints);
  }

  private async prints(): Promise<Record<string, PrintEntry>> {
    return ((await this.d.repo.getSetting(PRINTS_KEY).catch(() => null)) ?? {}) as Record<string, PrintEntry>;
  }

  /** Compares one file with the picked files; skips whichever copy is weaker. Returns a reason if it is this one. */
  private async settleDuplicate(item: MediaItem, entry: PrintEntry, prints: Record<string, PrintEntry>): Promise<Precheck> {
    // A deliberate interval of an original is not a redundant copy of the entire original.
    // Exact output checksums are deduplicated by Clip Prep before upload.
    if (await isClipPrep(this.d.repo, item)) return {};
    const picked = await this.ordinaryMedia(await this.d.repo.listMedia("selected"));
    const names = new Map(picked.map((m) => [m.id, m.name]));
    const others = new Map(picked.filter((m) => m.id !== item.id && prints[m.id]).map((m) => [m.id, prints[m.id]!]));
    const used = new Set((await this.usedMedia()).keys());
    const kept = ((await this.d.repo.getSetting(KEPT_BY_PERSON_KEY).catch(() => null)) ?? []) as string[];
    for (const id of kept) used.add(id); // a person's "Use it anyway" counts like a post
    const dup = findDuplicate(item.id, entry, others, used);
    if (!dup) return {};
    if (dup.loser === item.id) return { skip: duplicateReason(dup.why, names.get(dup.winner) ?? "another file") };
    return {
      afterSelection: async () => {
        try {
          if ((await this.usedMedia()).has(dup.loser) || await this.keptByPerson(dup.loser)) return;
          await this.d.studio.overrideMedia(dup.loser, false, "system", duplicateReason(dup.why, item.name));
          this.log(`[media] ${names.get(dup.loser)} skipped: better copy ${item.name}`);
        } catch (err) {
          this.log(`[media] compare ${item.name}: ${(err as Error).message}`);
        }
      },
    };
  }

  /**
   * "Use it anyway" from the Photo library. Restore files skipped before they were copied.
   */
  async useAnyway(mediaId: string, actor: string, allowReview = true): Promise<MediaItem> {
    const skipped = await this.d.repo.getMedia(mediaId);
    if (skipped && await isClipPrep(this.d.repo, skipped)) throw new RuleError("Open Clip Prep review to inspect this clip and confirm its roof system first.");
    if (!allowReview && skipped?.rejectReason?.startsWith(REVIEW_PREFIX)) throw new RuleError("Review this file individually.");
    let source: { id: string; duration: number } | undefined;
    if (skipped?.status === "rejected" && !skipped.sourceId) {
      if (skipped.driveFileId.startsWith("upload:")) throw new RuleError("The video server has no copy of this upload. Upload the original file from Drive.");
      const file = await this.d.renderer.upload(await this.d.drive.download(skipped.driveFileId));
      source = { id: file.sourceId, duration: file.isImage ? 0 : file.duration };
    }
    const item = await this.d.studio.overrideMedia(mediaId, true, actor, null, source);
    const kept = ((await this.d.repo.getSetting(KEPT_BY_PERSON_KEY).catch(() => null)) ?? []) as string[];
    if (!kept.includes(mediaId)) await this.d.repo.setSetting(KEPT_BY_PERSON_KEY, [...kept, mediaId], actor);
    if (item.description || !item.sourceId) return item;
    try {
      const images = await this.framesOf(item, item.kind === "video" ? VIDEO_FRAMES : 1);
      const inspection = await this.d.renderer.inspect?.(item.sourceId)?.catch(() => null);
      const v = await this.d.judge.judge({ item, images, inspection: inspection ?? null });
      return await this.d.studio.describeMedia(mediaId, { score: v.score, description: v.description });
    } catch (err) {
      this.log(`use anyway ${item.name}: ${(err as Error).message}`);
      return item;
    }
  }

  /**
   * Files picked before the Dec 6 checks get them once, a few per run: quality and already-edited
   * measures from the video server, then duplicates. Files in a post or kept by a person stay.
   */
  async recheckLibrary(limit = 10): Promise<number> {
    if (!this.d.renderer.inspect) return 0;
    const done = new Set(((await this.d.repo.getSetting(QUALITY_CHECKED_KEY).catch(() => null)) ?? []) as string[]);
    const used = await this.usedMedia();
    const kept = new Set(((await this.d.repo.getSetting(KEPT_BY_PERSON_KEY).catch(() => null)) ?? []) as string[]);
    const todo = (await this.d.repo.listMedia("selected"))
      .filter((m) => !done.has(m.id) && m.sourceId)
      .sort((a, b) => (a.kind === b.kind ? 0 : a.kind === "video" ? -1 : 1))
      .slice(0, limit);
    let checked = 0;
    for (const m of todo) {
      try {
        if (used.has(m.id) || kept.has(m.id)) {
          done.add(m.id);
          continue;
        }
        const lm = await this.live(m);
        const report = await this.d.renderer.inspect(lm.sourceId!);
        if (report === null) break; // older video server: try again after it is updated
        this.log(`[media] recheck ${m.name}: ${describeInspection(report)}`);
        const verdict = judgeInspection(report);
        if (verdict.skip) await this.d.studio.overrideMedia(m.id, false, "system", verdict.skip);
        else {
          const prints = await this.prints();
          const duplicate = prints[m.id]
            ? await this.settleDuplicate(m, prints[m.id]!, prints)
            : await this.recordPrints(lm, await this.framesOf(lm, lm.kind === "video" ? VIDEO_FRAMES : 1), report);
          if (duplicate.skip) await this.d.studio.overrideMedia(m.id, false, "system", duplicate.skip);
          else await duplicate.afterSelection?.();
        }
        done.add(m.id);
        checked++;
      } catch (err) {
        this.log(`recheck ${m.name}: ${(err as Error).message}`);
      }
    }
    if (todo.length) await this.d.repo.setSetting(QUALITY_CHECKED_KEY, [...done], "system");
    return checked;
  }

  /**
   * A person uploads a photo or video from their computer. The same file twice is one item.
   * The Studio checks it in the background, like a Drive file.
   */
  async addUpload(bytes: Buffer, name: string, mimeType: string): Promise<MediaItem> {
    if (bytes.length === 0) throw new Error("The file is empty.");
    if (bytes.length > MAX_UPLOAD_BYTES) throw new Error("That file is too big (300 MB at most).");
    const driveFileId = `upload:${createHash("sha256").update(bytes).digest("hex").slice(0, 40)}`;
    const existing = await this.d.repo.getMediaByDriveId(driveFileId);
    if (existing && existing.status !== "failed") return existing;
    const item = existing ?? (await this.d.studio.registerMedia({
      driveFileId, name: name.slice(0, 200) || "Upload", mimeType, roofSystem: inferRoofSystem(name),
    }));
    this.background = this.analyzeOne(item, bytes).catch((err) => this.log(`upload: ${(err as Error).message}`));
    return (await this.d.repo.getMedia(item.id)) ?? item;
  }

  /**
   * What step 1 offers: selected files, one per group of look-alikes (the best one),
   * with how many look-alikes it stands for.
   */
  async pickable(includeManualOnly = false): Promise<PickableMedia[]> {
    const used = await this.usedMedia();
    return this.offered(await this.allowedClips((await this.d.repo.listMedia("selected")).filter((m) => !used.has(m.id)), includeManualOnly));
  }

  private async ordinaryMedia(media: MediaItem[]): Promise<MediaItem[]> {
    const local = await Promise.all(media.map((m) => isClipPrep(this.d.repo, m)));
    return media.filter((_m, i) => !local[i]);
  }
  private async allowedClips(media: MediaItem[], manual = false): Promise<MediaItem[]> {
    const allowed = await Promise.all(media.map(async (m) => {
      if (!await isClipPrep(this.d.repo, m)) return true;
      const a = (await clipPrepRecord(this.d.repo, m))?.admission;
      return !!a?.complete && (manual || a.allowAutopilot);
    }));
    return media.filter((_m, i) => allowed[i]);
  }

  /** Every picked file, used before or not, one per look-alike group: what Autopilot fills a short day with. */
  async reusable(): Promise<ReusableMedia[]> {
    const last = new Map<string, string>();
    const covers = new Map<string, { at: string; mediaIds: string[] }[]>();
    for (const p of await this.d.repo.listPosts()) {
      if (!USED_POST.has(p.status) || !p.mediaIds.length) continue;
      const at = p.approvedAt ?? p.updatedAt;
      for (const id of p.mediaIds) if (at > (last.get(id) ?? "")) last.set(id, at);
      if (!PLATFORM_INFO[p.platform].video) covers.set(p.mediaIds[0]!, [...(covers.get(p.mediaIds[0]!) ?? []), { at, mediaIds: p.mediaIds }]);
    }
    const all = await this.allowedClips(await this.d.repo.listMedia("selected"));
    const { items, lead } = await this.offeredWith(all);
    const group = new Map<string, string[]>();
    for (const [id, l] of lead) group.set(l, [...(group.get(l) ?? []), id]);
    return items.map((m) => {
      const ids = group.get(m.id) ?? [m.id];
      return { ...m, usedAt: ids.map((id) => last.get(id) ?? "").sort().at(-1) || null, covers: ids.flatMap((id) => covers.get(id) ?? []) };
    });
  }

  private async offered(media: MediaItem[]): Promise<PickableMedia[]> {
    return (await this.offeredWith(media)).items;
  }
  private async offeredWith(media: MediaItem[]): Promise<{ items: PickableMedia[]; lead: Map<string, string> }> {
    const prints = ((await this.d.repo.getSetting(FINGERPRINTS_KEY).catch(() => null)) ?? {}) as Record<string, string>;
    const ordinary = await this.ordinaryMedia(media);
    const lead = groupSimilar(ordinary.map((m) => ({ ...m, fingerprint: prints[m.id] || null })));
    for (const m of media) if (!lead.has(m.id)) lead.set(m.id, m.id);
    const looks = this.d.footage ? await this.looks() : null;
    if (looks) for (const m of media) if (await isClipPrep(this.d.repo, m)) looks[m.id] = await this.lookAt(m);
    const footage = (id: string): { footage?: FootageState } => {
      if (!looks) return {};
      const l = looks[id];
      return { footage: l ? { state: l.ok ? "ok" : "no", standingSeam: l.standingSeam, why: l.why } : { state: "waiting", standingSeam: false, why: null } };
    };
    const count = new Map<string, number>();
    for (const l of lead.values()) count.set(l, (count.get(l) ?? 0) + 1);
    const items = media
      .filter((m) => lead.get(m.id) === m.id)
      .map((m) => ({ ...m, similar: (count.get(m.id) ?? 1) - 1, ...footage(m.id) }))
      .sort((a, b) => (b.score ?? 0) - (a.score ?? 0) || b.createdAt.localeCompare(a.createdAt));
    return { items, lead };
  }

  /** Every selected file, used before or not, one per look-alike group: the Instagram showcase may show a finished roof again. */
  async showcasable(): Promise<MediaItem[]> {
    const media = await this.allowedClips(await this.d.repo.listMedia("selected"));
    const prints = ((await this.d.repo.getSetting(FINGERPRINTS_KEY).catch(() => null)) ?? {}) as Record<string, string>;
    const lead = groupSimilar(media.map((m) => ({ ...m, fingerprint: prints[m.id] || null })));
    return media.filter((m) => lead.get(m.id) === m.id);
  }

  /** Fingerprints selected files that have none yet, a few per run (previews are kept, so this is cheap). */
  async fingerprintSome(limit = 40): Promise<number> {
    const prints = ((await this.d.repo.getSetting(FINGERPRINTS_KEY).catch(() => null)) ?? {}) as Record<string, string>;
    const todo = (await this.d.repo.listMedia("selected")).filter((m) => m.sourceId && !(m.id in prints)).slice(0, limit);
    for (const m of todo) {
      try {
        const jpeg = await this.thumb(m.id);
        prints[m.id] = jpeg ? fingerprint(jpeg) : "";
      } catch {
        prints[m.id] = "";
      }
    }
    if (todo.length) await this.d.repo.setSetting(FINGERPRINTS_KEY, prints, "system");
    return todo.length;
  }

  /**
   * Older files with export names are skipped unless a person kept them or put them in a post.
   */
  async recheckEdits(limit = 15): Promise<number> {
    const done = new Set(((await this.d.repo.getSetting(EDIT_CHECKED_KEY).catch(() => null)) ?? []) as string[]);
    const used = await this.usedMedia();
    const todo = (await this.d.repo.listMedia("selected")).filter((m) => !done.has(m.id) && m.updatedAt < EDIT_RULE_SINCE).slice(0, limit);
    for (const m of todo) {
      try {
        if (isEditedName(m.name) && !used.has(m.id) && !(await this.keptByPerson(m.id)))
          await this.d.studio.overrideMedia(m.id, false, "system", EDITED_REASON);
        done.add(m.id);
      } catch (err) {
        this.log(`edit check: ${(err as Error).message}`);
      }
    }
    if (todo.length) await this.d.repo.setSetting(EDIT_CHECKED_KEY, [...done], "system");
    return todo.length;
  }

  /** One post per platform and language from the chosen media, each drafted and checked. */
  async createPosts(input: { mediaIds: string[]; platforms: Platform[]; languages: Language[]; angle: string | null }) {
    const posts: Post[] = [];
    for (const platform of input.platforms)
      for (const language of input.languages) {
        const post = await this.d.studio.createPost({ mediaIds: input.mediaIds, platform, language });
        const drafted = await draftPost({ studio: this.d.studio, repo: this.d.repo, writer: this.d.writer }, post.id, input.angle, (await this.reelRules()).writingGuide);
        posts.push(await this.prepareMedia(drafted));
      }
    return posts;
  }

  /**
   * The guided flow: posts are created at once and written in the background, so the page
   * never waits on Claude. The page polls each post until it leaves "drafting".
   */
  async startPosts(input: { mediaIds: string[]; platforms: Platform[]; languages: Language[]; angle: string | null; skip?: { platform: Platform; language: Language }[]; reuse?: boolean }) {
    const posts: Post[] = [];
    for (const platform of input.platforms)
      for (const language of input.languages)
        if (!input.skip?.some((x) => x.platform === platform && x.language === language)) posts.push(await this.d.studio.createPost({ mediaIds: input.mediaIds, platform, language }));
    if (input.reuse) await this.d.repo.setSetting(REUSE_POSTS_KEY, [...(await this.reusePosts()), ...posts.map((p) => p.id)].slice(-500), "system");
    // One Claude call for the whole set, like Marva Post Studio.
    const guide = (await this.reelRules()).writingGuide;
    const deps = { studio: this.d.studio, repo: this.d.repo, writer: this.d.writer };
    const work = (async () => {
      try {
        const drafted = await draftBatch(deps, posts.map((p) => p.id), input.angle, guide, SITE_PAGES);
        await Promise.all(drafted.map((p) => this.prepareMedia(p)));
      } catch (err) {
        this.log(`draft batch: ${(err as Error).message}`);
      }
    })();
    this.background = work;
    return posts;
  }
  /**
   * Back from step 3 with a new pick: posts that worked are kept as they are (no new credits).
   * Posts whose video failed get the new clips and are made again; their paid voice is reused.
   * Places or languages that are new get new posts. Returns the posts in step 3's order.
   */
  async continuePosts(input: { postIds: string[]; mediaIds: string[]; platforms: Platform[]; languages: Language[]; angle: string | null; redoIds?: string[] }) {
    const existing = (await Promise.all(input.postIds.map((id) => this.d.repo.getPost(id)))).filter(
      (p): p is Post => !!p && p.status !== "rejected" && input.platforms.includes(p.platform) && input.languages.includes(p.language),
    );
    const out: Post[] = [];
    const redo: Post[] = [];
    for (const p of existing) {
      const open = ["needs_fix", "ready_for_review"].includes(p.status);
      // A finished reel the person wants redone with these clips: the paid voice is reused, only the edit is new.
      // Also when the person went Back and changed the clips: a new pick means a new video (George, Dec 8).
      const picked = new Set(input.mediaIds);
      const changed = p.mediaIds.length !== picked.size || p.mediaIds.some((id) => !picked.has(id));
      if (open && p.mediaRef?.startsWith("job:") && (input.redoIds?.includes(p.id) || changed)) {
        const old = p.mediaRef.slice(4);
        if (!this.replaced.has(old)) await this.d.reels?.release?.(old).catch(() => {});
        this.replaced.add(old);
        await this.d.studio.setMediaRef(p.id, null);
        await this.d.studio.setMediaIds(p.id, input.mediaIds);
        redo.push(await this.d.studio.setMediaError(p.id, null));
      } else if (!p.mediaRef && p.error && open) {
        await this.d.studio.setMediaIds(p.id, input.mediaIds);
        redo.push(await this.d.studio.setMediaError(p.id, null));
      } else out.push(p);
    }
    // Posts that share a language share one reel: start them together.
    const remade = await Promise.all(redo.map((p) => this.prepareMedia(p)));
    const missing: [Platform, Language][] = [];
    for (const platform of input.platforms)
      for (const language of input.languages)
        if (!existing.some((p) => p.platform === platform && p.language === language)) missing.push([platform, language]);
    const fresh: Post[] = [];
    for (const [platform, language] of missing)
      fresh.push(...(await this.startPosts({ mediaIds: input.mediaIds, platforms: [platform], languages: [language], angle: input.angle })));
    return [...out, ...remade, ...fresh];
  }

  private async reusePosts(): Promise<string[]> {
    const ids = await this.d.repo.getSetting(REUSE_POSTS_KEY);
    return Array.isArray(ids) ? (ids as string[]) : [];
  }

  /** For tests: the last batch of background drafting. */
  background: Promise<unknown> = Promise.resolve();

  /** Where a post's video or photo stands, in words the page can show. */
  async mediaState(post: Post): Promise<{ state: "waiting" | "rendering" | "done" | "failed"; error: string | null }> {
    if (!post.mediaRef) return post.error ? { state: "failed", error: post.error } : { state: "waiting", error: null };
    if (post.mediaRef.startsWith("source:")) return { state: "done", error: null };
    const job = await this.d.renderer.job(post.mediaRef.slice(4));
    if (job.status === "done") return { state: "done", error: null };
    if (job.status === "failed") return { state: "failed", error: job.error ?? "The video failed to render." };
    return { state: "rendering", error: null };
  }

  /** A small preview image for a media item (made once, then kept). */
  async thumb(mediaId: string): Promise<Buffer | null> {
    const cached = await this.d.repo.getThumb(mediaId);
    if (cached) return cached;
    const m = await this.d.repo.getMedia(mediaId);
    if (!m?.sourceId) return null;
    const [frame] = await this.framesOf(m, 1);
    if (!frame) return null;
    const jpeg = Buffer.from(frame.base64, "base64");
    await this.d.repo.setThumb(mediaId, jpeg);
    return jpeg;
  }

  /** Writing that was cut off by a restart is marked failed so it can be redone. */
  async failStuckDrafts(now = Date.now(), maxMinutes = 15): Promise<void> {
    for (const p of await this.d.repo.listPosts("drafting"))
      if (now - Date.parse(p.updatedAt) > maxMinutes * 60e3) await this.d.studio.failDraft(p.id, "Writing was interrupted. Start the post again.");
  }

  /** Gives a drafted post its finished media: a rendered reel, or the photo itself. */
  async prepareMedia(post: Post): Promise<Post> {
    if (post.mediaRef || !["needs_fix", "ready_for_review"].includes(post.status)) return post;
    let media: MediaItem[];
    try {
      // Footage the disk cleanup deleted comes back from Drive before the reel is made.
      media = (await Promise.all(post.mediaIds.map(async (id) => { const m = await this.d.repo.getMedia(id); return m ? this.live(m) : null; }))).filter(
        (m): m is MediaItem => !!m?.sourceId,
      );
    } catch (err) {
      this.log(`media for post ${post.id}: ${(err as Error).message}`);
      return post;
    }
    try {
      const needsReel = needsReelFor(post, media);
      if (!needsReel) {
        if (!media[0]) throw new Error("No usable photo.");
        return await this.d.studio.setMediaRef(post.id, `source:${media[0].sourceId}`);
      }
      const subject = await this.onSubject(media, post);
      media = subject.media;
      const rules = await this.reelRules();
      const reels = this.d.reels;
      const plan = reels ? null : planReel(media, post.body, post.language, rules, post.hook);
      // One voiced reel per set of clips and language, shared by Facebook, TikTok and YouTube posts.
      const key = createHash("sha256")
        .update(JSON.stringify(plan ?? ["marva", media.map((m) => m.id), post.language, post.hook, post.body, rules.hookSeconds]))
        .digest("hex");
      const make = async (): Promise<ReelRender> => {
        if (!plan) {
          let recipe: ReelRenderRecipe | null = null;
          const jobId = await reels!.make({
            media, language: post.language, caption: post.body, hook: post.hook, guide: rules.writingGuide, hookSeconds: rules.hookSeconds,
            standingSeam: subject.standingSeam,
            reuse: (await this.reusePosts()).includes(post.id),
            liveJobs: await this.liveJobs(),
            onRecipe: (rendered) => { recipe = rendered; },
          });
          return { jobId, recipe };
        }
        const first = plan.clips[0]!;
        const opening = media.find((m) => m.sourceId === first.sourceId);
        return {
          jobId: await this.d.renderer.submit(plan),
          recipe: {
            hookStyle: hookStyleOf(plan.captions[0]?.text ?? ""),
            durationSeconds: plan.clips.reduce((seconds, clip) => seconds + clip.end - clip.start, 0),
            cutCount: plan.clips.length - 1,
            openingShot: { mediaId: opening?.id ?? null, kind: opening?.kind ?? null, start: first.start },
            musicTrack: null, voice: null,
          },
        };
      };
      // The promise is stored before awaiting, so posts prepared at the same moment share it.
      let pending = this.renders.get(key);
      const earlier = pending ? (await pending.catch(() => null))?.jobId : null;
      if (!earlier || this.replaced.has(earlier) || (await this.d.renderer.job(earlier).catch(() => null))?.status === "failed") {
        if (earlier) await this.d.reels?.release?.(earlier).catch(() => {});
        if (pending === this.renders.get(key)) {
          if (this.renders.size > 500) this.renders.clear();
          pending = make();
          pending.then(({ jobId }) => this.madeJobs.set(jobId, Date.now()), () => {});
          this.renders.set(key, pending);
        } else pending = this.renders.get(key)!;
      }
      const { jobId, recipe } = await pending!;
      const opening = media.find((m) => m.id === recipe?.openingShot?.mediaId);
      return await this.d.studio.setMediaRef(post.id, `job:${jobId}`, recipe ? {
        ...recipe,
        angle: post.draftAngle ?? null,
        language: post.language,
        roofSystem: opening?.roofSystem ?? media.find((m) => m.roofSystem)?.roofSystem ?? null,
        postingSlot: reelPostingSlot(post.scheduledFor),
      } : null);
    } catch (err) {
      const detail = (err as { detail?: string }).detail;
      this.log(`media for post ${post.id}: ${(err as Error).message}${detail ? ` [${detail}]` : ""}`);
      // A voiced reel costs vidIQ credits: record the failure instead of retrying every minute.
      if (this.d.reels && needsReelFor(post, media)) return this.d.studio.setMediaError(post.id, (err as Error).message).catch(() => post);
      return post;
    }
  }

  /** Throws away a not-yet-approved reel that has no voice over and makes it again (its footage is freed first). */
  private async remakeSilent(post: Post): Promise<Post> {
    const old = post.mediaRef!.slice(4);
    if (!this.replaced.has(old)) await this.d.reels?.release?.(old).catch(() => {});
    this.replaced.add(old);
    this.log(`post ${post.id}: reel had no voice over, making it again`);
    return this.prepareMedia(await this.d.studio.setMediaRef(post.id, null));
  }

  /** Logs what footage is left for reels that failed for lack of it (run at start, to see the real numbers). */
  async footageReport(): Promise<void> {
    const reels = this.d.reels;
    if (!reels?.footage) return;
    const seen = new Set<string>();
    const live = await this.liveJobs();
    for (const p of await this.d.repo.listPosts()) {
      if (p.status === "rejected" || !p.error || !/fresh footage/i.test(p.error)) continue;
      const key = `${p.language}|${p.mediaIds.join(",")}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const media = (await Promise.all(p.mediaIds.map((id) => this.d.repo.getMedia(id)))).filter((m): m is MediaItem => !!m);
      const f = await reels.footage(media, p.language, live);
      this.log(`footage report for post ${p.id}: ${media.length} items (${media.map((m) => `${m.kind}${m.sourceId ? "" : " not on video server"}`).join(", ")}); ${f.detail}`);
    }
  }

  /** Reels some post still uses (or one being made right now). Footage held by any other reel is free. */
  private async liveJobs(): Promise<Set<string>> {
    const live = new Set<string>();
    for (const p of await this.d.repo.listPosts()) if (p.status !== "rejected" && p.mediaRef?.startsWith("job:")) live.add(p.mediaRef.slice(4));
    for (const [id, at] of this.madeJobs) if (Date.now() - at < 10 * 60e3) live.add(id); else this.madeJobs.delete(id);
    return live;
  }

  /** Approval is the human gate. It checks the render really finished, then sends to Metricool. */
  async approveAndSend(postId: string, actor: string, scheduledFor: string | null): Promise<Post> {
    await this.approve(postId, actor, scheduledFor);
    return this.send(postId);
  }

  /** Approves without sending (the posting plan sends later). Locks the reel's clips like any approval. */
  async approve(postId: string, actor: string, scheduledFor: string | null): Promise<Post> {
    const post = await this.d.repo.getPost(postId);
    if (!post) throw new Error("Post not found");
    let durationSeconds: number | undefined;
    // A reel without a voice over never goes out (George, Dec 13 2026).
    if (!this.d.silentReelsOk && isSilentReel(post)) throw new Error(SILENT_REEL);
    if (post.mediaRef?.startsWith("job:")) {
      const job = await this.d.renderer.job(post.mediaRef.slice(4));
      if (job.status !== "done") throw new Error(job.status === "failed" ? `The video failed to render: ${job.error}` : "The video is still rendering.");
      durationSeconds = job.duration;
      // What the app would cover goes on the record of every reel, also when nobody opened the check. Only an ad
      // waits for a person: Autopilot makes regular reels, and those are never held for a warning.
      const review = await this.recordSafeArea(post, actor).catch((err) => (this.log(`safe area ${postId}: ${(err as Error).message}`), post.safeArea ?? null));
      if (needsSafeAreaOk(review)) throw new RuleError(SAFE_AREA_HOLD);
    }
    await this.d.studio.approve(postId, actor, scheduledFor, durationSeconds);
    if (post.mediaRef?.startsWith("job:")) await this.d.reels?.commit?.(post.mediaRef.slice(4)).catch((e) => this.log(`clip usage: ${(e as Error).message}`));
    return (await this.d.repo.getPost(postId))!;
  }

  // ---------------------------------------------------------------- safe areas (George, Dec 22 2026)

  private async measured(post: Post): Promise<MeasuredLayout | null> {
    return (await this.d.renderer.layout?.(post.mediaRef!.slice(4)).catch((err) => (this.log(`safe area ${post.id}: ${(err as Error).message}`), null))) ?? null;
  }

  /** Checks the reel for its chosen destination and saves the result on the post. Null when the post has no reel this covers. */
  private async recordSafeArea(post: Post, actor: string, change: { destination?: SafeDestination; reason?: string } = {}, m?: MeasuredLayout | null): Promise<SafeAreaReview | null> {
    const own = defaultDestination(post.platform);
    if (!own || !post.mediaRef?.startsWith("job:")) return null;
    const destination = change.destination ?? post.safeArea?.destination ?? own;
    const kept = post.safeArea;
    // The same video, destination and numbers give the same answer: nothing new to save.
    if (!change.reason && kept && kept.state !== "not_checked" && kept.mediaRef === post.mediaRef && kept.destination === destination
      && kept.profileVersion === SAFE_PROFILES[destination].version) return kept;
    const at = new Date().toISOString();
    const review = reviewOf(m === undefined ? await this.measured(post) : m, destination, post.mediaRef, at, kept);
    if (change.reason) review.override = { by: actor, at, reason: change.reason };
    await this.d.studio.setSafeArea(post.id, review, actor);
    return review;
  }

  private async reelPost(postId: string): Promise<Post> {
    const post = await this.d.repo.getPost(postId);
    if (!post) throw new NotFoundError("Post");
    if (!defaultDestination(post.platform) || !post.mediaRef?.startsWith("job:")) throw new RuleError("Safe areas are for reels.");
    if ((await this.d.renderer.job(post.mediaRef.slice(4))).status !== "done") throw new RuleError("The video is still being made.");
    return post;
  }

  /** Everything the check page shows. Choosing a destination checks again; a reason keeps the reel as it is on purpose. */
  async safeArea(postId: string, actor: string, change: { destination?: SafeDestination; reason?: string } = {}) {
    const post = await this.reelPost(postId);
    if (change.destination && !destinationsFor(post.platform).includes(change.destination)) throw new RuleError("This post doesn't go there.");
    const m = await this.measured(post);
    const editable = ["needs_fix", "ready_for_review"].includes(post.status);
    if (!editable && (change.destination || change.reason)) throw new RuleError("The safe-area check can't change after approval.");
    const review = editable ? (await this.recordSafeArea(post, actor, change, m))! : post.safeArea ?? null;
    const profile = SAFE_PROFILES[review?.destination ?? defaultDestination(post.platform)!];
    const suggested = m && review?.state === "warnings" ? suggestLayout(m, profile) : null;
    return {
      review, profile, needsOk: needsSafeAreaOk(review), canMove: editable && !!this.d.renderer.relayout && !!m,
      destinations: destinationsFor(post.platform).map((id) => ({ id, label: SAFE_PROFILES[id].label, paid: SAFE_PROFILES[id].paid })),
      items: m?.items ?? [], layout: m ? layoutOf(m) : null, suggested,
      suggestedClears: !!suggested && !checkLayout(moveItems(m!, suggested), profile).length,
    };
  }

  /** What a move would look like, before making the video again. Saves nothing. */
  async tryLayout(postId: string, layout: ReelLayout) {
    const post = await this.reelPost(postId);
    const m = await this.measured(post);
    if (!m) throw new RuleError("The video server can't measure this reel, so its words can't be moved here.");
    const items = moveItems(m, layout);
    return { items, findings: checkLayout(items, SAFE_PROFILES[post.safeArea?.destination ?? defaultDestination(post.platform)!]) };
  }

  /** Makes this post's reel again with its words and logos moved. Same shots, voice and music; only this post changes. */
  async moveReel(postId: string, layout: ReelLayout, actor: string): Promise<Post> {
    const post = await this.reelPost(postId);
    if (!["needs_fix", "ready_for_review"].includes(post.status)) throw new RuleError("Media can't change after approval.");
    if (!this.d.renderer.relayout) throw new RuleError("The video server can't move words yet.");
    const old = post.mediaRef!.slice(4);
    const jobId = await this.d.renderer.relayout(old, layout);
    this.madeJobs.set(jobId, Date.now());
    await this.d.reels?.copyUse?.(old, jobId);
    this.log(`post ${postId}: ${actor} moved the reel's words and logos (${old} -> ${jobId})`);
    return this.d.studio.setMediaRef(postId, `job:${jobId}`, post.reelRecipe ?? null);
  }

  send(postId: string) {
    return sendApproved(
      {
        studio: this.d.studio, repo: this.d.repo, metricool: this.d.metricool, publishMedia: (ref, platform) => this.d.renderer.publishRef(ref, platform === "instagram_post" ? "instagram" : undefined),
        pickYoutubeTitle: this.d.titles ? (p) => this.pickYoutubeTitle(p) : undefined,
        silentReelsOk: this.d.silentReelsOk,
      },
      postId,
    );
  }

  /**
   * vidIQ title pick for a Short, once per post (a retried send reuses it, so credits are spent once).
   * Returns the title's words without " | Marva Roofing", or null to keep the post's own.
   */
  private async pickYoutubeTitle(post: Post): Promise<string | null> {
    const key = `yt_title:${post.id}`;
    const saved = (await this.d.repo.getSetting(key)) as { title: string } | null;
    if (saved?.title) return saved.title;
    const t = this.d.titles!;
    const currentFull = youtubeTitle(post.body, post.hook, post.title);
    const [score, ideas] = await Promise.all([
      t.score(currentFull),
      t.suggest({ title: currentFull.replace(/\s*\|\s*Marva Roofing$/i, ""), description: post.body, language: post.language }),
    ]);
    const pick = pickTitle({ title: currentFull, score }, ideas, post.language);
    const words = pick.title.replace(/\s*\|\s*Marva Roofing$/i, "");
    await this.d.repo.setSetting(key, { title: words, score: pick.score, from: pick.from, was: score }, "system");
    this.log(`[vidiq] title for ${post.id}: "${pick.title}" ${pick.score} (${pick.from}; was ${score})`);
    return words;
  }

  /** Background work. Never overlaps itself; one failing step doesn't stop the others. */
  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const steps: [string, () => Promise<unknown>][] = [
        ["intake", () => this.intake()],
        ["analyze", async () => {
          await this.failStuck();
          if (this.d.renderer.ready && !(await this.d.renderer.ready())) return this.log("analyze: waiting for renderer v2");
          return this.analyzePending();
        }],
        ["drafts", () => this.failStuckDrafts()],
        ["edits", () => this.recheckEdits()],
        ["similar", () => this.fingerprintSome()],
        ["quality", () => this.recheckLibrary()],
        ["footage", () => this.lookSome()],
        ["renders", async () => {
          for (const status of ["ready_for_review", "needs_fix"] as const)
            for (const p of await this.d.repo.listPosts(status)) {
              if (p.draftAngle === STORY_ANGLE) continue;
              if (!p.mediaRef && !p.error) await this.prepareMedia(p);
              // A reel made without a voice over (Dec 11-13 2026) and not sent yet is made again with the voice.
              else if (!this.d.silentReelsOk && this.d.reels && isSilentReel(p)) await this.remakeSilent(p);
            }
        }],
        ["metricool", () => syncStatuses({ studio: this.d.studio, repo: this.d.repo, metricool: this.d.metricool })],
      ];
      for (const [name, step] of steps) {
        try {
          await step();
        } catch (err) {
          this.log(`${name}: ${(err as Error).message}`);
        }
      }
    } finally {
      this.running = false;
    }
  }
}
