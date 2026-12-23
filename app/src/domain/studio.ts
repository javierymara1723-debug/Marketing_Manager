import { applySpanishGlossary } from "./glossary.ts";
import { randomUUID } from "node:crypto";
import type { Repository } from "../db/repository.ts";
import type { MediaItem, MediaKind, Post } from "./types.ts";
import { assertMediaMove, assertPostMove, type MediaStatus, type PostStatus } from "./status.ts";
import { captionFingerprint, checkPlatformMedia, PLATFORM_RULES } from "./platformRules.ts";
import { checkPost, checkBody, composePost, isBlocking, withoutRoofClimbing, PLATFORM_INFO, type Language, type Platform } from "./rules.ts";
import { reelPostingSlot, type ReelRecipe } from "./reelRecipe.ts";
import { SAFE_PROFILES, type SafeAreaReview } from "./safeArea.ts";

export class ConflictError extends Error {
  constructor(message = "Someone else changed this item. Reload and try again.") {
    super(message);
    this.name = "ConflictError";
  }
}

export class NotFoundError extends Error {
  constructor(what: string) {
    super(`${what} not found.`);
    this.name = "NotFoundError";
  }
}

export class RuleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RuleError";
  }
}

export interface DraftContent {
  body: string;
  topicTag: string;
  sitePath?: string | null;
  hook?: string;
  title?: string;
  angle?: string | null;
}

/**
 * All status changes go through this class, so every change is checked
 * against the allowed transitions, written atomically, and logged.
 */
export class Studio {
  private repo: Repository;
  private now: () => Date;

  constructor(repo: Repository, now: () => Date = () => new Date()) {
    this.repo = repo;
    this.now = now;
  }

  private stamp() {
    return this.now().toISOString();
  }

  // ---------- media ----------

  /** Registers a Drive file once; calling again with the same file returns the existing item. */
  async registerMedia(file: { driveFileId: string; name: string; mimeType: string; roofSystem?: string | null }): Promise<MediaItem> {
    const existing = await this.repo.getMediaByDriveId(file.driveFileId);
    if (existing) return existing;
    const kind: MediaKind | null = file.mimeType.startsWith("image/")
      ? "photo"
      : file.mimeType.startsWith("video/")
        ? "video"
        : null;
    if (!kind) throw new RuleError(`Unsupported file type: ${file.mimeType}`);
    const at = this.stamp();
    const item: MediaItem = {
      id: randomUUID(),
      driveFileId: file.driveFileId,
      name: file.name,
      kind,
      mimeType: file.mimeType,
      status: "new",
      score: null,
      description: null,
      roofSystem: file.roofSystem ?? null,
      rejectReason: null,
      sourceId: null,
      duration: null,
      createdAt: at,
      updatedAt: at,
    };
    await this.repo.insertMedia(item);
    await this.log("media", item.id, null, "new", "system", null);
    return item;
  }

  private async moveMedia(
    id: string,
    to: MediaStatus,
    actor: string,
    change: (m: MediaItem) => void = () => {},
    note: string | null = null,
  ): Promise<MediaItem> {
    const item = await this.repo.getMedia(id);
    if (!item) throw new NotFoundError("Media");
    const from = item.status;
    assertMediaMove(from, to);
    change(item);
    item.status = to;
    item.updatedAt = this.stamp();
    if (!(await this.repo.updateMedia(item, from))) throw new ConflictError();
    await this.log("media", id, from, to, actor, note);
    return item;
  }

  startAnalysis(id: string, retryReview = false) {
    return this.moveMedia(id, "analyzing", "system", (m) => {
      if (m.status === "rejected" && !retryReview) throw new RuleError("This file needs an individual review.");
      m.rejectReason = null;
    });
  }

  /** Records where the renderer keeps its copy. Only while analyzing. */
  async setMediaSource(id: string, sourceId: string, duration: number): Promise<MediaItem> {
    const item = await this.repo.getMedia(id);
    if (!item) throw new NotFoundError("Media");
    if (item.status !== "analyzing") throw new ConflictError();
    item.sourceId = sourceId;
    item.duration = duration;
    item.updatedAt = this.stamp();
    if (!(await this.repo.updateMedia(item, "analyzing"))) throw new ConflictError();
    return item;
  }

  finishAnalysis(
    id: string,
    result: { keep: boolean; score: number; description: string; roofSystem: string | null; reason: string | null },
  ) {
    return this.moveMedia(
      id,
      result.keep ? "selected" : "rejected",
      "system",
      (m) => {
        m.score = Math.max(0, Math.min(100, Math.round(result.score)));
        m.description = result.description;
        m.roofSystem = result.roofSystem;
        m.rejectReason = result.keep ? null : result.reason;
      },
      result.reason,
    );
  }

  failAnalysis(id: string, error: string) {
    return this.moveMedia(id, "failed", "system", (m) => { m.rejectReason = error.slice(0, 300); }, error);
  }

  /** Library measurements for a file a person kept after an automatic rejection. */
  async describeMedia(id: string, d: { score: number; description: string }): Promise<MediaItem> {
    const item = await this.repo.getMedia(id);
    if (!item) throw new NotFoundError("Media");
    if (item.status !== "selected") throw new ConflictError();
    item.score = Math.max(0, Math.min(100, Math.round(d.score)));
    item.description = d.description;
    item.updatedAt = this.stamp();
    if (!(await this.repo.updateMedia(item, "selected"))) throw new ConflictError();
    return item;
  }

  /** A person corrects a label after the file has been sorted. */
  async setRoofSystem(id: string, roofSystem: string | null, actor: string): Promise<MediaItem> {
    const item = await this.repo.getMedia(id);
    if (!item) throw new NotFoundError("Media");
    if (item.status !== "selected" && item.status !== "rejected") throw new RuleError("Wait until the Studio finishes checking this file.");
    if (item.roofSystem === roofSystem) return item;
    const status = item.status;
    item.roofSystem = roofSystem;
    item.updatedAt = this.stamp();
    if (!(await this.repo.updateMedia(item, status))) throw new ConflictError();
    await this.log("media", id, status, status, actor, roofSystem ? `roof system set to ${roofSystem}` : "roof system cleared");
    return item;
  }

  /** A person (or a later check) decides. The reason stays with the file, so it is never picked again. */
  overrideMedia(id: string, keep: boolean, actor: string, reason: string | null = null, source?: { id: string; duration: number }) {
    const why = reason?.trim().slice(0, 200) || "Rejected by a person";
    return this.moveMedia(id, keep ? "selected" : "rejected", actor, (m) => {
      m.rejectReason = keep ? null : why;
      if (keep && source) {
        m.sourceId = source.id;
        m.duration = source.duration;
      }
    }, keep ? null : why);
  }

  // ---------- posts ----------

  async createPost(input: { mediaIds: string[]; platform: Platform; language: Language }): Promise<Post> {
    if (input.mediaIds.length === 0) throw new RuleError("A post needs at least one photo or video.");
    for (const id of input.mediaIds) {
      const m = await this.repo.getMedia(id);
      if (!m) throw new NotFoundError("Media");
      if (m.status !== "selected") throw new RuleError(`"${m.name}" has not been selected for use.`);
      // Checked when the post is made, not only when it's sent (George, Dec 7: Google Business posts
      // made from a video could never be sent).
      if (PLATFORM_RULES[input.platform].media === "photo" && m.kind === "video")
        throw new RuleError(`${PLATFORM_RULES[input.platform].label} needs a photo; videos can't be attached to it. Leave it out for videos.`);
    }
    const at = this.stamp();
    const post: Post = {
      id: randomUUID(),
      mediaIds: [...input.mediaIds],
      platform: input.platform,
      language: input.language,
      status: "drafting",
      body: "",
      topicTag: "",
      sitePath: null,
      hook: "",
      title: "",
      text: "",
      violations: [],
      mediaRef: null,
      mediaUrl: null,
      scheduledFor: null,
      approvedBy: null,
      approvedAt: null,
      metricoolPostId: null,
      error: null,
      createdAt: at,
      updatedAt: at,
    };
    await this.repo.insertPost(post);
    await this.log("post", post.id, null, "drafting", "system", null);
    return post;
  }

  private async movePost(
    id: string,
    to: PostStatus,
    actor: string,
    change: (p: Post) => void = () => {},
    note: string | null = null,
    expected?: PostStatus,
  ): Promise<Post> {
    const post = await this.repo.getPost(id);
    if (!post) throw new NotFoundError("Post");
    const from = post.status;
    if (expected && from !== expected) throw new ConflictError();
    assertPostMove(from, to);
    change(post);
    post.status = to;
    post.updatedAt = this.stamp();
    if (!(await this.repo.updatePost(post, from))) throw new ConflictError();
    await this.log("post", id, from, to, actor, note);
    return post;
  }

  private applyContent(p: Post, content: DraftContent) {
    // Marva's Spanish words (e.g. "papel sintético"), whoever wrote the text.
    if (p.language === "es")
      content = { ...content, body: applySpanishGlossary(content.body), ...(content.hook !== undefined ? { hook: applySpanishGlossary(content.hook) } : {}),
        ...(content.title !== undefined ? { title: applySpanishGlossary(content.title) } : {}) };
    p.body = content.body.trim();
    p.topicTag = content.topicTag.trim();
    if (content.sitePath !== undefined) p.sitePath = content.sitePath;
    if (content.hook !== undefined) p.hook = content.hook.trim().slice(0, 120);
    if (content.title !== undefined) p.title = content.title.replace(/\s*\|\s*Marva Roofing\s*$/i, "").trim().slice(0, 100);
    if (content.angle !== undefined) p.draftAngle = content.angle?.trim().slice(0, 1000) || null;
    const compose = {
      postId: p.id,
      platform: p.platform,
      language: p.language,
      body: p.body,
      topicTag: p.topicTag,
      sitePath: p.sitePath ?? undefined,
    };
    p.text = composePost(compose);
    p.violations = checkPost({ ...compose, text: p.text, hook: p.hook, title: p.title });
    // The on-screen hook is burned into the video, so it gets the same honesty and insurance checks.
    if (p.hook && PLATFORM_INFO[p.platform].video)
      p.violations.push(
        ...checkBody(p.hook, p.language)
          .filter((v) => v.severity === "block")
          .map((v) => ({ ...v, message: `On-screen hook: ${v.message}` })),
      );
    // A reel has the text burned in, so new text means a new render.
    if (PLATFORM_INFO[p.platform].video || p.mediaRef?.startsWith("job:")) {
      p.mediaRef = null;
      p.reelRecipe = null;
    }
    // Any content change voids an earlier approval.
    p.approvedBy = null;
    p.approvedAt = null;
  }

  /** Stores AI-written content and runs the rule checks. */
  async applyDraft(id: string, content: DraftContent): Promise<Post> {
    const post = await this.repo.getPost(id);
    if (!post) throw new NotFoundError("Post");
    // Safety (George, Dec 9): AI text that tells people to go up on a roof is never saved, not even held back.
    content = {
      ...content,
      body: withoutRoofClimbing(content.body),
      ...(content.hook !== undefined ? { hook: withoutRoofClimbing(content.hook) } : {}),
      ...(content.title !== undefined ? { title: withoutRoofClimbing(content.title) } : {}),
    };
    if (!content.body.trim()) return this.failDraft(id, "The writer kept telling people to go up on the roof, so nothing was saved. Try again.");
    const draft = { ...post };
    this.applyContent(draft, content);
    const to: PostStatus = isBlocking(draft.violations) ? "needs_fix" : "ready_for_review";
    return this.movePost(id, to, "ai", (p) => this.applyContent(p, content), null, "drafting");
  }

  failDraft(id: string, error: string) {
    return this.movePost(id, "failed", "system", (p) => (p.error = error), error);
  }

  /** A person edits the text. Approval is cleared and checks run again. */
  async editPost(id: string, content: DraftContent, actor: string): Promise<Post> {
    const post = await this.repo.getPost(id);
    if (!post) throw new NotFoundError("Post");
    if (!["needs_fix", "ready_for_review", "approved"].includes(post.status))
      throw new RuleError(`A post that is "${post.status}" can't be edited.`);
    const draft = { ...post };
    this.applyContent(draft, content);
    const to: PostStatus = isBlocking(draft.violations) ? "needs_fix" : "ready_for_review";
    if (to === post.status) {
      // Same status: write the new content without a status change.
      this.applyContent(post, content);
      post.updatedAt = this.stamp();
      if (!(await this.repo.updatePost(post, post.status))) throw new ConflictError();
      await this.log("post", id, post.status, post.status, actor, "edited");
      return post;
    }
    return this.movePost(id, to, actor, (p) => this.applyContent(p, content), "edited");
  }

  /** The finished (private) reel or photo is ready for review. */
  setMediaRef(id: string, ref: string | null, recipe: ReelRecipe | null = null) {
    return this.updateInPlace(id, (p) => {
      if (ref !== null && !/^(job|source):[A-Za-z0-9_-]{16,64}$/.test(ref)) throw new RuleError("Bad media reference.");
      if (["approved", "sending", "scheduled", "published"].includes(p.status))
        throw new RuleError("Media can't change after approval.");
      p.mediaRef = ref;
      p.reelRecipe = ref?.startsWith("job:") ? recipe : null;
    });
  }

  /** The latest safe-area check of a post's reel. A change of destination, or a person's OK, also goes in the post's history. */
  async setSafeArea(id: string, review: SafeAreaReview, actor: string): Promise<Post> {
    let before: SafeAreaReview | null = null;
    const post = await this.updateInPlace(id, (p) => {
      if (p.mediaRef !== review.mediaRef) throw new RuleError("The video changed. Look at the new one first.");
      if (!["needs_fix", "ready_for_review"].includes(p.status)) throw new RuleError("The safe-area check can't change after approval.");
      before = p.safeArea ?? null;
      p.safeArea = review;
    });
    const was = before as SafeAreaReview | null;
    const label = SAFE_PROFILES[review.destination].label;
    if (review.override && review.override.at !== was?.override?.at)
      await this.log("post", id, post.status, post.status, actor, `safe area (${label}): kept as is. ${review.override.reason}`);
    else if (was && was.destination !== review.destination) await this.log("post", id, post.status, post.status, actor, `safe area: now checked for ${label}`);
    return post;
  }

  /** Search title chosen at send time (vidIQ pick for YouTube Shorts). */
  setTitleWhileSending(id: string, title: string) {
    return this.updateInPlace(id, (p) => {
      if (p.status !== "sending") throw new RuleError("The title is picked only while the post is being sent.");
      p.title = title.replace(/[<>]/g, "").trim().slice(0, 100);
    });
  }

  /** Public URL, set only while sending an approved post. */
  setMediaUrl(id: string, url: string) {
    return this.updateInPlace(id, (p) => {
      if (p.status !== "sending") throw new RuleError("A public link is made only when an approved post is sent.");
      if (!/^https:\/\//.test(url)) throw new RuleError("Media must be an https URL.");
      p.mediaUrl = url;
    });
  }

  /** New clips for a post whose video failed, before it is made again. */
  async setMediaIds(id: string, mediaIds: string[]): Promise<Post> {
    if (!mediaIds.length) throw new RuleError("A post needs at least one photo or video.");
    for (const m of mediaIds) {
      const item = await this.repo.getMedia(m);
      if (!item) throw new NotFoundError("Media");
      if (item.status !== "selected") throw new RuleError(`"${item.name}" has not been selected for use.`);
    }
    return this.updateInPlace(id, (p) => {
      if (p.mediaRef) throw new RuleError("This post already has its video.");
      if (["approved", "sending", "scheduled", "published"].includes(p.status)) throw new RuleError("Clips can't change after approval.");
      p.mediaIds = [...mediaIds];
    });
  }

  /** The video for a post could not be made; kept on the post so it isn't retried (and charged) again on its own. */
  setMediaError(id: string, error: string | null) {
    return this.updateInPlace(id, (p) => {
      p.error = error;
    });
  }

  private async updateInPlace(id: string, change: (p: Post) => void): Promise<Post> {
    const post = await this.repo.getPost(id);
    if (!post) throw new NotFoundError("Post");
    change(post);
    post.updatedAt = this.stamp();
    if (!(await this.repo.updatePost(post, post.status))) throw new ConflictError();
    return post;
  }

  /** Approval is refused while any blocking rule fails or media is missing. */
  async approve(id: string, actor: string, scheduledFor: string | null = null, durationSeconds?: number): Promise<Post> {
    const post = await this.repo.getPost(id);
    if (!post) throw new NotFoundError("Post");
    if (isBlocking(post.violations)) throw new RuleError("Fix the rule problems before approving.");
    if (!post.mediaRef) throw new RuleError("This post has no finished photo or video yet.");
    if (scheduledFor && new Date(scheduledFor).getTime() <= this.now().getTime())
      throw new RuleError("The scheduled time must be in the future.");
    // Each platform's own length limits (Facebook Reels: 90 seconds), now that the finished length is known.
    if (post.mediaRef.startsWith("job:")) {
      const tooLong = checkPlatformMedia(post.platform, { kind: "video", seconds: durationSeconds ?? null }).filter((v) => v.rule === "video-length");
      if (tooLong.length) throw new RuleError(tooLong.map((v) => v.message).join(" "));
    }
    await this.checkSchedule(post, scheduledFor);
    const at = this.stamp();
    return this.movePost(
      id,
      "approved",
      actor,
      (p) => {
        p.approvedBy = actor;
        p.approvedAt = at;
        p.scheduledFor = scheduledFor;
        if (p.reelRecipe) {
          p.reelRecipe.postingSlot = reelPostingSlot(scheduledFor);
          if (durationSeconds && Number.isFinite(durationSeconds) && durationSeconds > 0) p.reelRecipe.durationSeconds = durationSeconds;
        }
      },
      null,
      "ready_for_review",
    );
  }

  /**
   * Platform spam rules that depend on other posts: no caption reused on the same platform
   * within 90 days, the platform's daily cap, and TikTok's minimum gap between posts.
   */
  private async checkSchedule(post: Post, scheduledFor: string | null) {
    const rule = PLATFORM_RULES[post.platform];
    const live = (await this.repo.listPosts()).filter(
      (p) => p.id !== post.id && p.platform === post.platform && ["approved", "sending", "scheduled", "published"].includes(p.status),
    );
    const mine = captionFingerprint(post.text);
    const since = this.now().getTime() - 90 * 24 * 3600e3;
    if (mine && live.some((p) => captionFingerprint(p.text) === mine && new Date(p.approvedAt ?? p.createdAt).getTime() >= since))
      throw new RuleError(`The same ${rule.label} text was already used in the last 90 days. Platforms hide repeated posts; write it fresh.`);
    if (!scheduledFor) return;
    const at = new Date(scheduledFor).getTime();
    const day = (t: number) => new Date(t).toLocaleDateString("en-US", { timeZone: "America/Chicago" });
    const timed = live.filter((p) => p.scheduledFor).map((p) => new Date(p.scheduledFor!).getTime());
    if (timed.filter((t) => day(t) === day(at)).length >= rule.maxPerDay)
      throw new RuleError(`${rule.label} already has ${rule.maxPerDay} posts that day, the safe daily limit. Pick another day.`);
    const gap = rule.minGapMinutes ?? 0;
    if (gap && timed.some((t) => Math.abs(t - at) < gap * 60e3))
      throw new RuleError(`${rule.label} posts need at least ${gap} minutes between them. Pick another time.`);
  }

  /** Why "Fix and try again" didn't work, kept on the post so the card shows the real reason. */
  noteError(id: string, error: string) {
    return this.updateInPlace(id, (p) => {
      if (!["failed", "needs_fix"].includes(p.status)) return;
      p.error = error.slice(0, 500);
    });
  }

  reject(id: string, actor: string, reason: string) {
    return this.movePost(id, "rejected", actor, () => {}, reason);
  }

  /** Claims an approved post for sending; only one sender can win. */
  /** The posting plan moves an approved, unsent post to another slot. */
  async reschedule(id: string, actor: string, scheduledFor: string): Promise<Post> {
    if (new Date(scheduledFor).getTime() <= this.now().getTime()) throw new RuleError("The scheduled time must be in the future.");
    const post = await this.updateInPlace(id, (p) => {
      if (p.status !== "approved") throw new RuleError(`A post that is "${p.status}" can't be moved in the plan.`);
      p.scheduledFor = scheduledFor;
      if (p.reelRecipe) p.reelRecipe.postingSlot = reelPostingSlot(scheduledFor);
    });
    await this.log("post", id, post.status, post.status, actor, `planned for ${scheduledFor}`);
    return post;
  }

  /** A post already in Metricool was moved there by the posting plan: new time, and Metricool's new id (it changes on edit). */
  async movedInMetricool(id: string, actor: string, metricoolPostId: string, scheduledFor: string): Promise<Post> {
    const post = await this.updateInPlace(id, (p) => {
      if (p.status !== "scheduled") throw new RuleError(`A post that is "${p.status}" can't be moved in Metricool.`);
      p.scheduledFor = scheduledFor;
      if (p.reelRecipe) p.reelRecipe.postingSlot = reelPostingSlot(scheduledFor);
      p.metricoolPostId = metricoolPostId;
    });
    await this.log("post", id, post.status, post.status, actor, `moved in Metricool to ${scheduledFor}`);
    return post;
  }

  /** Taken out of the posting plan before it was sent: back to waiting for an OK. */
  unapprove(id: string, actor: string) {
    return this.movePost(id, "ready_for_review", actor, (p) => {
      p.approvedBy = null;
      p.approvedAt = null;
      p.scheduledFor = null;
      if (p.reelRecipe) p.reelRecipe.postingSlot = null;
    }, "removed from the posting plan", "approved");
  }

  markSending(id: string) {
    return this.movePost(id, "sending", "system", (p) => {
      p.error = null;
      if (p.platform === "facebook_reel" || p.platform === "youtube_short") {
        // Upgrade the Studio's own contact link on drafts made before reel tracking was added.
        const compose = { platform: p.platform, language: p.language, body: p.body, topicTag: p.topicTag, sitePath: p.sitePath ?? undefined };
        const bareText = composePost(compose);
        if (p.text === bareText) {
          const tracked = composePost({ ...compose, postId: p.id });
          if (!isBlocking(checkPost({ ...compose, text: tracked, hook: p.hook, title: p.title }))) p.text = tracked;
        }
      }
    }, null, "approved");
  }

  markScheduled(id: string, metricoolPostId: string) {
    if (!metricoolPostId) throw new RuleError("Metricool did not return a post id.");
    return this.movePost(id, "scheduled", "metricool", (p) => (p.metricoolPostId = metricoolPostId), null, "sending");
  }

  markSendFailed(id: string, error: string) {
    return this.movePost(id, "failed", "metricool", (p) => (p.error = error), error);
  }

  /** After a failure a person can put the post back to approved and retry. */
  async retry(id: string, actor: string) {
    const post = await this.repo.getPost(id);
    if (!post) throw new NotFoundError("Post");
    // Approved before (it has a time, or someone's OK): pressing "try again" is the person's OK again.
    if (!post.approvedBy && !post.scheduledFor) throw new RuleError("Only a post that was approved can be resent.");
    // A reel whose render reference was lost gets it back from its twin: the same words and clips in the
    // same language on another platform share one video.
    let mediaRef = post.mediaRef;
    let recipe = post.reelRecipe ?? null;
    if (!mediaRef && PLATFORM_INFO[post.platform].video) {
      const twins = (await this.repo.listPosts()).filter((o) =>
        o.id !== post.id && o.language === post.language && o.mediaIds.join(",") === post.mediaIds.join(",") &&
        o.mediaRef?.startsWith("job:") && Math.abs(Date.parse(o.createdAt) - Date.parse(post.createdAt)) < 15 * 60e3);
      const twin = twins.find((o) => o.body === post.body && o.hook === post.hook) ?? twins[0];
      mediaRef = twin?.mediaRef ?? null;
      if (twin?.reelRecipe) recipe = { ...twin.reelRecipe, angle: post.draftAngle ?? null, postingSlot: reelPostingSlot(post.scheduledFor) };
    }
    if (!mediaRef) throw new RuleError("This post's video is gone. Make it again from Make a post.");
    const kind = mediaRef.startsWith("job:") ? "video" : "photo";
    const media = checkPlatformMedia(post.platform, { kind }).filter((v) => v.severity === "block");
    if (media.length) throw new RuleError(`This one can't be fixed: ${media.map((v) => v.message).join(" ")} Take it off the list.`);
    // Only the text is built again with today's rules (e.g. a missing hashtag); the video stays as it is.
    return this.movePost(id, "approved", actor, (p) => {
      p.error = null;
      p.mediaRef = mediaRef;
      p.reelRecipe = recipe;
      p.approvedBy ??= actor;
      p.approvedAt ??= this.stamp();
      const compose = { postId: p.id, platform: p.platform, language: p.language, body: p.body, topicTag: p.topicTag, sitePath: p.sitePath ?? undefined };
      p.text = composePost(compose);
      p.violations = checkPost({ ...compose, text: p.text, hook: p.hook, title: p.title });
    }, "retry", "failed");
  }

  markPublished(id: string) {
    return this.movePost(id, "published", "metricool", () => {}, null, "scheduled");
  }

  private log(subject: "media" | "post", subjectId: string, from: string | null, to: string, actor: string, note: string | null) {
    return this.repo.addEvent({ subject, subjectId, from, to, actor, note, at: this.stamp() });
  }
}
