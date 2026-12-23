// Metricool is the only publisher. Posts always arrive as drafts unless a
// person approved a time; Metricool then publishes at that time.
// API: https://app.metricool.com/api (Advanced or Custom plan), header X-Mc-Auth.
import type { Studio } from "../domain/studio.ts";
import type { Post } from "../domain/types.ts";
import type { Repository } from "../db/repository.ts";
import { checkPost, videoTitle, youtubeTitle, type Platform } from "../domain/rules.ts";
import { checkPlatformMedia, PLATFORM_RULES } from "../domain/platformRules.ts";
import { dayOf, zonedTime } from "../domain/planner.ts";
import { isSilentReel, SILENT_REEL } from "../domain/reelRecipe.ts";
import { statRequests, type StatRow } from "./metricoolStats.ts";
import { boardFor, pinLink, pinTitle, type PinBoard } from "../domain/pinterest.ts";
import { topicFromText, type Topic } from "../domain/planner.ts";

export const TIMEZONE = "America/Chicago";

export interface MetricoolConfig {
  token: string;
  userId: string;
  blogId: string;
  baseUrl?: string;
}

// Per-network settings. Field names come from Metricool's own API description (its MCP
// createScheduledPost schema) and from posts already live on Marva's accounts.
const NETWORK: Record<Platform, (p: Post) => Record<string, unknown>> = {
  facebook_post: () => ({ facebookData: { type: "POST" } }),
  facebook_reel: (p) => ({ facebookData: { type: "REEL", title: videoTitle(p.body, p.hook, p.title) } }),
  facebook_story: () => ({ facebookData: { type: "STORY" } }),
  instagram_post: () => ({ instagramData: { type: "POST", isAiGenerated: false } }),
  // Stories (George, Dec 14 2026) are real job photos with music and words: nothing made by AI to label.
  // Stories carry the AI voice, so they are marked like reels.
  instagram_story: () => ({ instagramData: { type: "STORY", isAiGenerated: true } }),
  // Reels carry an AI voiceover: Meta asks for its "AI info" label on realistic AI audio (same as TikTok's isAigc).
  // One language a day goes out as a Trial Reel (shown to non-followers first), so followers don't see
  // the English and Spanish versions of the same clips back to back, and each reel tests new reach.
  instagram_reel: (p) => ({ instagramData: { type: isTrialReel(p) ? "TRIAL_REEL" : "REEL", showReelOnFeed: true, isAiGenerated: true } }),
  tiktok_video: () => ({
    tiktokData: {
      privacyOption: "PUBLIC_TO_EVERYONE",
      // TikTok requires the "Your brand" disclosure when a business promotes itself.
      commercialContentOwnBrand: true,
      commercialContentThirdParty: false,
      // Reels use an AI voiceover; TikTok requires a label on realistic AI audio.
      isAigc: true,
      autoAddMusic: false,
      disableComment: false,
      disableDuet: false,
      disableStitch: false,
    },
  }),
  youtube_short: (p) => ({
    youtubeData: {
      type: "short",
      // Shorts go up Private; the finishing task fixes title/description/tags, then makes them Public.
      privacy: "private",
      title: youtubeTitle(p.body, p.hook, p.title),
      madeForKids: false,
      // George (Dec 6): Shorts are Entertainment.
      category: "ENTERTAINMENT",
      tags: YOUTUBE_TAGS,
      // Real job footage with an AI narrator isn't "realistic altered content" under YouTube's rules.
      isAiGeneratedContent: false,
    },
  }),
  // "publication" = a Business Profile update. The page URL alone on the last line becomes Learn more.
  gbp_post: () => ({ gmbData: { type: "publication" } }),
  // Marva's LinkedIn company page. No link preview: the text carries no links anyway.
  linkedin_post: () => ({ linkedinData: { type: "post", previewIncluded: false } }),
  // Board, title and link come from sendApproved (pinterest.ts); without a board it never gets here.
  pinterest_pin: () => ({ pinterestData: {} }),
};

/** Pinterest's own fields: the board for the roof system, a search title and the tracked page link. */
export interface PinFields {
  boardId: string;
  pinTitle: string;
  pinLink: string;
}

/** The language that goes out as an Instagram Trial Reel on a day: English on odd days, Spanish on even. */
export function trialLanguage(day: string): "en" | "es" {
  return Number(day.slice(-2)) % 2 === 1 ? "en" : "es";
}

/** Only reels with a set time (not Metricool drafts) can be Trial Reels. */
export function isTrialReel(p: Post): boolean {
  return p.platform === "instagram_reel" && !!p.scheduledFor && p.language === trialLanguage(dayOf(Date.parse(p.scheduledFor)));
}

/** Places that post every photo of a post (a carousel), up to this many. */
export const CAROUSEL_MAX: Partial<Record<Platform, number>> = { instagram_post: 10, facebook_post: 10 };

/** Instagram's alt text: plain words about the photo, kept short. */
export function altText(description: string | null | undefined, max = 100): string {
  const d = (description ?? "").replace(/\s+/g, " ").trim();
  if (d.length <= max) return d;
  return d.slice(0, max - 1).replace(/\s+\S*$/, "").replace(/[,;:]$/, "") + "…";
}

/**
 * The keyword set from Marva's Shorts that scored 100% in vidIQ (Nov 22-24 2026), used on every
 * Short as George asked (Dec 4). It fills YouTube's 500-character tag limit (496 by YouTube's count).
 */
export const YOUTUBE_TAGS: readonly string[] = [
  "Marva Roofing", "construction", "contractors", "everything explained", "flat roof installation",
  "home improvement", "home renovation", "home repair", "homeowner", "how to install", "how to shingle a roof",
  "metal roofing", "renovation", "repair", "roof", "roof inspection", "roof leak repair", "roof repair",
  "roof replacement", "roofer", "roofers", "roofing", "roofing business", "roofing companies", "roofing company",
  "roofing contractor", "roofing contractors", "roofing insights", "roofing sales", "roofing tips", "roofs",
  "room renovation",
];

/** YouTube counts tag length with commas between tags and quotes around tags that have spaces. */
export function youtubeTagChars(tags: readonly string[]): number {
  return tags.reduce((n, t) => n + t.length + (t.includes(" ") ? 2 : 0), 0) + Math.max(0, tags.length - 1);
}

export { youtubeTitle };

/** The last check before anything goes to Metricool. Throws a plain-language reason. */
export function assertSendable(post: Post) {
  const problems = checkPost({
    platform: post.platform, language: post.language, body: post.body, topicTag: post.topicTag,
    sitePath: post.sitePath ?? undefined, text: post.text, hook: post.hook, title: post.title,
  }).filter((v) => v.severity === "block");
  // "job:" is a finished reel, "source:" a photo (see Post.mediaRef).
  const kind = post.mediaRef?.startsWith("job:") ? "video" : post.mediaRef?.startsWith("source:") ? "photo" : null;
  problems.push(...checkPlatformMedia(post.platform, { kind, seconds: kind === "video" ? post.reelRecipe?.durationSeconds : null }).filter((v) => v.severity === "block"));
  if (problems.length) throw new Error(`Not sent. Platform rules: ${problems.map((v) => v.message).join(" ")}`);
}

/** Metricool wants local wall-clock time plus a timezone name. */
export function toLocalDateTime(iso: string, timeZone = TIMEZONE): string {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone, year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
    }).formatToParts(new Date(iso)).map((x) => [x.type, x.value]),
  );
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}`;
}

/** Metricool's wall-clock time in a timezone, back to an ISO moment. */
export function localToIso(local: string | undefined, timeZone = TIMEZONE): string {
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/.exec(local ?? "");
  return m ? new Date(zonedTime(m[1], m[2], timeZone)).toISOString() : "";
}

export interface MetricoolScheduled {
  id: string;
  /** Stays the same when the post is edited (the id changes). */
  uuid: string;
  at: string;
  text: string;
  networks: string[];
  facebookType: string | null;
  instagramType?: string | null;
  draft: boolean;
}

/** extra: more photos after the first (carousels) and alt text per photo (Instagram). */
/** Reels whose cover Metricool can set (videoCoverMilliseconds): otherwise the platform shows the very first frame. */
export const COVER_PLATFORMS: readonly Platform[] = ["tiktok_video", "instagram_reel", "facebook_reel", "youtube_short"];

/**
 * Where a reel's cover is taken from: just after the "¡Qué dice mi gente!" intro, on the first roof shot
 * with the hook on screen (George, Dec 9: TikTok showed blank white covers from the intro's first frame).
 */
export function reelCoverMs(introSeconds: number | null | undefined, platform?: Platform): number {
  const intro = introSeconds && introSeconds > 0 && introSeconds < 10 ? introSeconds : 2;
  // George (Dec 9): posts must not all show the same frame. Each platform takes its cover from a
  // different shot (cuts are about 2 s apart), so the same reel doesn't look identical across feeds.
  return Math.round((intro + (COVER_STEP[platform ?? "tiktok_video"] ?? 0.8)) * 1000);
}
const COVER_STEP: Partial<Record<Platform, number>> = { tiktok_video: 0.8, youtube_short: 3.0, facebook_reel: 5.2, instagram_reel: 7.4 };

export function buildPayload(post: Post, now: Date, extra: { media?: string[]; altText?: string[]; coverMs?: number; pin?: PinFields } = {}): Record<string, unknown> {
  if (post.platform === "pinterest_pin" && !extra.pin) throw new Error("Not sent. Pinterest needs a board for this roof system.");
  if (!post.mediaUrl) throw new Error("Post has no media URL.");
  assertSendable(post);
  const when = post.scheduledFor ?? new Date(now.getTime() + 24 * 3600e3).toISOString();
  return {
    publicationDate: { dateTime: toLocalDateTime(when), timezone: TIMEZONE },
    text: post.text,
    providers: [{ network: PLATFORM_RULES[post.platform].network }],
    media: [post.mediaUrl, ...(extra.media ?? [])],
    ...(extra.altText?.some(Boolean) ? { mediaAltText: extra.altText } : {}),
    ...(extra.coverMs && post.mediaRef?.startsWith("job:") && COVER_PLATFORMS.includes(post.platform) ? { videoCoverMilliseconds: extra.coverMs } : {}),
    saveExternalMediaFiles: true,
    // No approved time means "draft in Metricool": nothing goes live by itself.
    draft: post.scheduledFor === null,
    autoPublish: post.scheduledFor !== null,
    ...NETWORK[post.platform](post),
    // Real job photos: nothing made by AI to declare.
    ...(post.platform === "pinterest_pin" && extra.pin ? { pinterestData: { ...extra.pin, pinNewFormat: true, isAiGenerated: false } } : {}),
  };
}

const KNOWN_NETWORKS = ["facebook", "instagram", "tiktok", "youtube", "gmb", "linkedin", "pinterest", "twitter", "threads", "bluesky"];

/** Connected networks from a Metricool brand object (flat fields or a networksData block). */
export function networksOf(brand: Record<string, unknown>): string[] {
  const flat = { ...brand, ...((brand.networksData as Record<string, unknown> | undefined) ?? {}) };
  const has = (v: unknown) => v !== null && v !== undefined && v !== "" && v !== false && !(Array.isArray(v) && !v.length);
  return KNOWN_NETWORKS.filter((n) =>
    [n, `${n}Data`, n === "gmb" ? "gbpData" : "", n === "instagram" ? "instagramBusiness" : ""].some((k) => k && has(flat[k])),
  );
}

export class MetricoolError extends Error {
  /** True when we can't tell whether Metricool created the post (timeout, 5xx). */
  readonly ambiguous: boolean;
  constructor(message: string, ambiguous: boolean) {
    super(message);
    this.name = "MetricoolError";
    this.ambiguous = ambiguous;
  }
}

export class MetricoolClient {
  private cfg: MetricoolConfig;
  private fetch: typeof fetch;
  constructor(cfg: MetricoolConfig, fetchImpl: typeof fetch = fetch) {
    this.cfg = cfg;
    this.fetch = fetchImpl;
  }

  private url(path: string) {
    const u = new URL(`${this.cfg.baseUrl ?? "https://app.metricool.com/api"}${path}`);
    u.searchParams.set("userId", this.cfg.userId);
    u.searchParams.set("blogId", this.cfg.blogId);
    return u;
  }

  private async call(method: string, path: string, body?: unknown): Promise<any> {
    let res: Response;
    try {
      res = await this.fetch(this.url(path), {
        method,
        headers: { "X-Mc-Auth": this.cfg.token, "Content-Type": "application/json", Accept: "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(30_000),
      });
    } catch (err) {
      throw new MetricoolError(`Could not reach Metricool: ${(err as Error).message}`, true);
    }
    const text = await res.text();
    if (!res.ok) throw new MetricoolError(`Metricool ${res.status}: ${text.slice(0, 300)}`, res.status >= 500);
    return text ? JSON.parse(text) : null;
  }

  private boards: { at: number; list: PinBoard[] } | null = null;

  /** Marva's Pinterest boards (read-only), kept 10 minutes. */
  async pinterestBoards(): Promise<PinBoard[]> {
    if (this.boards && Date.now() - this.boards.at < 10 * 60e3) return this.boards.list;
    const data = await this.call("GET", "/v2/scheduler/boards/pinterest");
    const list = parseBoards(data);
    this.boards = { at: Date.now(), list };
    return list;
  }

  async createPost(payload: Record<string, unknown>): Promise<string> {
    const data = await this.call("POST", "/v2/scheduler/posts", payload);
    const id = data?.data?.id ?? data?.id;
    if (id === undefined || id === null) throw new MetricoolError("Metricool did not return a post id.", true);
    return String(id);
  }

  /** Read-only check that the token, user and brand work. Never creates anything. */
  async check(): Promise<{ ok: boolean; detail: string }> {
    try {
      const data = await this.call("GET", "/admin/simpleProfiles");
      const brands = Array.isArray(data) ? data : (data?.data ?? []);
      const found = brands.some((b: any) => String(b?.id ?? b?.blogId) === this.cfg.blogId);
      return { ok: true, detail: found ? "connected, brand found" : `connected (${brands.length} brands)` };
    } catch (err) {
      return { ok: false, detail: (err as Error).message.slice(0, 200) };
    }
  }

  /**
   * Networks connected to the brand (e.g. "instagram"), read-only. Metricool's brand list names each
   * connected account in a field per network (instagram, facebook...); empty or missing = not connected.
   */
  async connectedNetworks(): Promise<string[]> {
    const data = await this.call("GET", "/admin/simpleProfiles");
    const brands: any[] = Array.isArray(data) ? data : (data?.data ?? []);
    const brand = brands.find((b: any) => String(b?.id ?? b?.blogId) === this.cfg.blogId);
    if (!brand) throw new MetricoolError("Metricool brand not found.", false);
    return networksOf(brand);
  }

  /** Everything on Metricool's calendar between two moments (drafts included), read-only. */
  async listScheduled(from: Date, to: Date): Promise<MetricoolScheduled[]> {
    const q = new URLSearchParams({ start: toLocalDateTime(from.toISOString()), end: toLocalDateTime(to.toISOString()), timezone: TIMEZONE });
    const data = await this.call("GET", `/v2/scheduler/posts?${q}`);
    const rows: any[] = Array.isArray(data) ? data : (data?.data ?? []);
    return rows.map((r) => ({
      id: String(r.id),
      uuid: String(r.uuid ?? r.id),
      at: localToIso(r.publicationDate?.dateTime, r.publicationDate?.timezone ?? TIMEZONE),
      text: String(r.text ?? ""),
      networks: (r.providers ?? []).map((p: any) => String(p.network)),
      facebookType: r.facebookData?.type ?? null,
      instagramType: r.instagramData?.type ?? null,
      draft: Boolean(r.draft),
    })).filter((r) => r.at);
  }

  /**
   * Moves a post on Metricool's calendar to a new time, keeping everything else as it is.
   * Metricool replaces the whole post on update, so the full original is sent back.
   */
  async moveScheduled(id: string, iso: string): Promise<string> {
    const got = await this.call("GET", `/v2/scheduler/posts/${encodeURIComponent(id)}`);
    const post = got?.data ?? got;
    if (!post?.uuid) throw new MetricoolError("Metricool didn't return that post.", false);
    const body = { ...post, publicationDate: { dateTime: toLocalDateTime(iso), timezone: post.publicationDate?.timezone ?? TIMEZONE } };
    const data = await this.call("PUT", `/v2/scheduler/posts/${encodeURIComponent(id)}`, body);
    return String(data?.data?.id ?? data?.id ?? id);
  }

  /** Per-post numbers for everything published in the range (read-only). Errors are per network. */
  async stats(fromIso: string, toIso: string): Promise<{ rows: StatRow[]; errors: string[] }> {
    const fetchedAt = new Date().toISOString();
    const rows: StatRow[] = [];
    const errors: string[] = [];
    for (const r of statRequests(fromIso, toIso)) {
      try {
        rows.push(...r.parse(await this.call("GET", r.path), fetchedAt));
      } catch (err) {
        errors.push(`${r.name}: ${(err as Error).message.slice(0, 160)}`);
      }
    }
    return { rows, errors };
  }

  async getStatus(id: string): Promise<string | null> {
    const data = await this.call("GET", `/v2/scheduler/posts/${encodeURIComponent(id)}`);
    const providers = data?.data?.providers ?? data?.providers ?? [];
    return providers[0]?.status ?? null;
  }
}

/** Board list from Metricool, whatever the wrapper ({data: [...]}, a bare array, or {boards: [...]}). */
export function parseBoards(data: unknown): PinBoard[] {
  const d = data as any;
  const rows: any[] = Array.isArray(d) ? d : Array.isArray(d?.data) ? d.data : Array.isArray(d?.boards) ? d.boards : Array.isArray(d?.data?.boards) ? d.data.boards : Array.isArray(d?.items) ? d.items : [];
  return rows
    .map((b) => ({ id: String(b?.id ?? b?.boardId ?? b?.board_id ?? ""), name: String(b?.name ?? b?.boardName ?? b?.title ?? "") }))
    .filter((b) => b.id && b.name);
}

/** The roof system a post is about: its photo's sorted roof system, else the words in it. */
async function topicOfPost(repo: Repository, post: Post): Promise<Topic | null> {
  for (const id of post.mediaIds) {
    const sys = (await repo.getMedia(id).catch(() => null))?.roofSystem;
    if (sys && sys !== "other") return sys as Topic;
  }
  return topicFromText(`${post.topicTag} ${post.body}`);
}

/** Board, title and link for a pin. Throws a plain reason when Marva has no board for that roof system. */
export async function pinFields(repo: Repository, boards: () => Promise<PinBoard[]>, post: Post): Promise<PinFields> {
  const topic = await topicOfPost(repo, post);
  const board = boardFor(topic, await boards());
  if (!board) throw new Error(`No Pinterest board for ${topic ?? "this kind of"} roofs yet. Make one on Pinterest (for example "Flat & TPO Roof System") and send it again.`);
  return { boardId: board.id, pinTitle: pinTitle(topic, post.language, post.body), pinLink: pinLink(topic, post.language) };
}

/** Sends one approved post. Only one sender can claim it (see Studio.markSending). */
export async function sendApproved(
  deps: {
    studio: Studio;
    repo: Repository;
    metricool: Pick<MetricoolClient, "createPost"> & Partial<Pick<MetricoolClient, "pinterestBoards">>;
    /** Makes the approved media public and returns its URL (renderer publish). */
    publishMedia: (mediaRef: string, platform?: Platform) => Promise<string>;
    /** YouTube Shorts only: the vidIQ-picked title (core words, no suffix), or null to keep the post's own. Never blocks a send. */
    pickYoutubeTitle?: (post: Post) => Promise<string | null>;
    /** Demo and tests only. In production a reel without a voice over is never sent. */
    silentReelsOk?: boolean;
    now?: () => Date;
  },
  postId: string,
): Promise<Post> {
  const claimed = await deps.studio.markSending(postId);
  try {
    if (!claimed.mediaRef) throw new Error("This post has no finished media.");
    // A reel without a voice over never goes out (George, Dec 13 2026): last check before Metricool.
    if (!deps.silentReelsOk && isSilentReel(claimed)) throw new Error(SILENT_REEL);
    let ready = await deps.studio.setMediaUrl(postId, await deps.publishMedia(claimed.mediaRef, claimed.platform));
    const extra: Parameters<typeof buildPayload>[2] = await carouselAndAlt(deps, ready);
    if (ready.platform === "pinterest_pin") {
      if (!deps.metricool.pinterestBoards) throw new Error("Pinterest boards can't be read.");
      extra.pin = await pinFields(deps.repo, () => deps.metricool.pinterestBoards!(), ready);
    }
    if (ready.platform === "youtube_short" && deps.pickYoutubeTitle) {
      const picked = await deps.pickYoutubeTitle(ready).catch(() => null);
      if (picked && picked !== ready.title) ready = await deps.studio.setTitleWhileSending(postId, picked).catch(() => ready);
    }
    const now = (deps.now ?? (() => new Date()))();
    const cover = ready.mediaRef?.startsWith("job:") && COVER_PLATFORMS.includes(ready.platform)
      ? reelCoverMs(((await deps.repo.getSetting("reel_kit").catch(() => null)) as { intro?: { seconds?: number } } | null)?.intro?.seconds, ready.platform)
      : undefined;
    let id: string;
    try {
      id = await deps.metricool.createPost(buildPayload(ready, now, { ...extra, coverMs: cover }));
    } catch (err) {
      // A cover Metricool refuses must never stop the reel: send it again without one.
      if (!cover || !(err instanceof MetricoolError) || err.ambiguous || !/thumbnail|cover/i.test(err.message)) throw err;
      id = await deps.metricool.createPost(buildPayload(ready, now, extra));
    }
    return await deps.studio.markScheduled(postId, id);
  } catch (err) {
    const e = err as Error;
    const note =
      e instanceof MetricoolError && e.ambiguous
        ? `${e.message} Check Metricool's calendar before retrying, it may already be there.`
        : e.message;
    return deps.studio.markSendFailed(postId, note);
  }
}

/**
 * Photo posts on Instagram and Facebook carry every photo picked (a carousel), the first one being the
 * post's own. Instagram photos also get alt text from what the AI saw in each one.
 */
async function carouselAndAlt(deps: { repo: Repository; publishMedia: (ref: string, platform?: Platform) => Promise<string> }, post: Post) {
  const instagram = post.platform === "instagram_post";
  const max = CAROUSEL_MAX[post.platform] ?? 1;
  const items = (await Promise.all(post.mediaIds.map((id) => deps.repo.getMedia(id)))).filter((m) => !!m);
  const first = post.mediaRef?.startsWith("source:") ? post.mediaRef.slice(7) : null;
  const more = max > 1 && first ? items.filter((m) => m.kind === "photo" && m.sourceId && m.sourceId !== first).slice(0, max - 1) : [];
  const media = await Promise.all(more.map((m) => deps.publishMedia(`source:${m.sourceId}`, post.platform)));
  if (!instagram) return { media };
  const firstItem = items.find((m) => m.sourceId === first) ?? items[0];
  return { media, altText: [firstItem, ...more].map((m) => altText(m?.description)) };
}

/** Polls Metricool for scheduled posts and records published or failed ones. */
export async function syncStatuses(deps: { studio: Studio; repo: Repository; metricool: Pick<MetricoolClient, "getStatus"> }) {
  for (const post of await deps.repo.listPosts("scheduled")) {
    if (!post.metricoolPostId) continue;
    const status = await deps.metricool.getStatus(post.metricoolPostId).catch(() => null);
    if (status === "PUBLISHED") await deps.studio.markPublished(post.id);
    else if (status === "ERROR") await deps.studio.markSendFailed(post.id, "Metricool reported a publishing error.");
  }
}
