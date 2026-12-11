import { SPANISH_GLOSSARY } from "../domain/glossary.ts";
import { SCRIPT_SYSTEM, ScriptSchema, scriptPrompt, type Script, type ScriptRequest } from "../reels/marvaReel.ts";
import { z } from "zod";
import type { Repository } from "../db/repository.ts";
import type { Studio } from "../domain/studio.ts";
import type { MediaItem, Post } from "../domain/types.ts";
import { topicFromSystems } from "../domain/planner.ts";
import {
  checkPost, composePost, isBlocking, PLATFORM_INFO, RULES_FOR_PROMPT, TITLE_RULES,
  type Language, type Platform, type Violation,
} from "../domain/rules.ts";
import { PLATFORM_RULES } from "../domain/platformRules.ts";

export const DraftSchema = z.object({
  body: z.string().describe("The post body only: 2 to 4 short sentences. No phone, links, sign-off or hashtags."),
  topicTag: z.string().describe("Exactly one topic hashtag in the post's language, e.g. RoofVentilation or VentilaciónDelTecho."),
  sitePath: z
    .string()
    .nullable()
    .describe("Google Business only: the marvaroofing.com page path that matches the topic, e.g. /roof-repair-mcallen/. Null otherwise."),
  title: z
    .string()
    .describe("Video platforms only: the search title, at most 43 characters, following the video title rules. Empty for other platforms."),
});
export type Draft = z.infer<typeof DraftSchema> & { hook?: string };

export interface DraftHistoryEntry {
  body: string;
  language: Language;
  topicTag: string;
}

interface DraftMetadata {
  roofSystem?: string | null;
  mediaKey?: string;
  history?: readonly DraftHistoryEntry[];
}

export interface DraftRequest extends DraftMetadata {
  platform: Platform;
  language: Language;
  /** What the selection step saw in each photo or video. The only facts the post may use. */
  mediaFacts: string[];
  /** Optional angle from the strategist or a person, e.g. "hail season". */
  angle: string | null;
  /** Set on the second attempt: what the rule check found in the first. */
  fixThese: Violation[] | null;
  previousBody: string | null;
  /** Marva's own writing guide from the Reel rules page. */
  guide?: string | null;
  /** Other places the same text will post (one draft is shared across them). */
  alsoFor?: Platform[];
}

export interface DraftWriter {
  readonly usesRoofMetadata?: boolean;
  write(req: DraftRequest): Promise<Draft>;
  /** Everything for one set of photos in one call, the way Marva Post Studio does it. */
  writeBatch?(req: BatchRequest): Promise<Batch>;
}

const Pair = z.object({ en: z.string(), es: z.string() });
export const BatchSchema = z.object({
  tags: Pair.describe("One topic hashtag per language, CamelCase, no accents, e.g. MetalRoofing / TechosMetalicos."),
  link: z.string().describe("The ONE marvaroofing.com page path from the list that best matches the post, e.g. /roof-ventilation-mcallen/."),
  body: z.object({
    facebook: Pair.describe("Facebook post body. Empty strings if not requested."),
    google: Pair.describe("Google Business post body. Empty strings if not requested."),
    reel: Pair.describe("Reel caption body. Empty strings if not requested."),
    linkedin: Pair.describe("LinkedIn company page post body. Empty strings if not requested.").optional(),
  }),
  titles: Pair.describe("Search title for the video in each language, at most 43 characters, following the video title rules. Empty strings if no reel was requested."),
  hooks: z
    .array(z.object({ text: z.string(), say: z.string(), textEs: z.string(), sayEs: z.string() }))
    .describe("3 video hooks: on-screen text (short, can be caps) and a spoken first line or first-image direction, in both languages. Best one first."),
});
export type Batch = z.infer<typeof BatchSchema>;
export type BodyKind = "facebook" | "google" | "reel" | "linkedin";
export const kindOf = (p: Platform): BodyKind =>
  PLATFORM_INFO[p].video ? "reel" : p === "gbp_post" ? "google" : p === "linkedin_post" ? "linkedin" : "facebook";

export interface BatchRequest extends DraftMetadata {
  kinds: BodyKind[];
  languages: Language[];
  mediaFacts: string[];
  angle: string | null;
  guide: string | null;
  sitePages: readonly string[];
  /** Recent captions on the same roof system: say something different (George, Dec 8). */
  recent?: string[];
}

/** Adapted from Marva Post Studio's writing prompt. */
export function batchPrompt(r: BatchRequest): string {
  const want = (k: BodyKind) => r.kinds.includes(k);
  const langs = r.languages.map((l) => (l === "en" ? "English (en)" : "natural Valley Spanish (es) using \"tú\"")).join(" and ");
  return [
    r.guide?.trim() ? `FOLLOW EVERY ONE OF THESE MARVA RULES (the posting rules in the system prompt still win if they conflict):\n${r.guide.trim()}` : "",
    "",
    "What the photos or video show (use only these facts; never invent damage, findings or numbers):",
    ...r.mediaFacts.map((f, i) => `${i + 1}. ${f}`),
    r.angle ? `\nIdea from the owner: """${r.angle}"""` : "",
    r.recent?.length
      ? `\nMarva already posted these on the same kind of roof recently. Make a DIFFERENT main point with different wording and a different opening; do not repeat their tip (for example, don't explain install order again if one of them did):\n${r.recent.map((t) => `- ${t}`).join("\n")}`
      : "",
    "",
    "Write ONLY the post BODY text. Do NOT write the brand line, phone, website, \"Comment ROOF/Comenta TECHO\" or any hashtags: the app adds those automatically.",
    want("facebook") ? `- facebook: one caption shared by Facebook and Instagram photo posts. ${PLATFORM_RULES.facebook_post.writing} End with what a homeowner should ask or check.` : "- facebook: leave both empty.",
    want("google") ? `- google: ${PLATFORM_RULES.gbp_post.writing}` : "- google: leave both empty.",
    want("linkedin") ? `- linkedin: ${PLATFORM_RULES.linkedin_post.writing}` : "- linkedin: leave both empty.",
    want("reel")
      ? `- reel: one caption shared by Facebook Reels, Instagram Reels, TikTok and YouTube Shorts: 1 to 2 punchy sentences, under ${PLATFORM_RULES.tiktok_video.bodyTarget.maxChars} characters, no links, no "comment" requests.`
      : "- reel: leave both empty.",
    `Write each in ${langs}. ${r.languages.length > 1 ? "Spanish is written fresh, not a word-for-word translation. " : ""}Leave any language not listed empty.`,
    `Also pick "link": the ONE page from Marva's site below that best matches this post (exact path from the list). Prefer a specific article or service page over the home page.`,
    `Site pages: ${r.sitePages.join(" ")}`,
    "",
    want("reel") ? `Also give "titles" for the video. ${TITLE_RULES}` : "",
    "Also give one topic hashtag in English and one in Spanish, and 3 video hooks. Every video hook has three layers in the first second: big on-screen text, a spoken first line and a strong first image.",
  ].filter((l) => l !== "").join("\n");
}

export const DRAFT_SYSTEM = `You write social posts for Marva Roofing, a family- and veteran-owned roofer in Edinburg, Texas, serving the Rio Grande Valley.

${RULES_FOR_PROMPT}

${SPANISH_GLOSSARY}

Your text is checked automatically after you write it. A post that breaks a rule is sent back to you once with the problems listed; after that a person fixes it by hand.`;

export function draftPrompt(req: DraftRequest): string {
  const info = PLATFORM_INFO[req.platform];
  const all = [req.platform, ...(req.alsoFor ?? [])];
  const room = Math.min(...all.map((p) => PLATFORM_RULES[p].bodyTarget.maxChars).filter((n) => n > 0));
  const lines = [
    all.length > 1
      ? `Platforms (the same text posts on all of them): ${all.map((p) => PLATFORM_INFO[p].label).join(", ")}.`
      : `Platform: ${info.label}${info.video ? " (vertical video; the caption sits under the video)" : ""}.`,
    `Language: ${req.language === "es" ? "Spanish (tú)" : "English"}.`,
    `Room for the body: at most ${Number.isFinite(room) ? room : 300} characters.`,
    ...all.map((p) => `Platform rule: ${PLATFORM_RULES[p].writing}`),
    "",
    "What the photos or video show (use only these facts):",
    ...req.mediaFacts.map((f, i) => `${i + 1}. ${f}`),
  ];
  if (req.angle) lines.push("", `Angle: ${req.angle}`);
  if (req.guide?.trim())
    lines.push("", "Marva's own writing guide. Follow it, except where it conflicts with the posting rules, which always win:", req.guide.trim());
  if (req.fixThese?.length) {
    lines.push("", "Your previous body was:", req.previousBody ?? "", "", "The rule check found these problems. Rewrite so none of them remain:");
    lines.push(...req.fixThese.map((v) => `- ${v.message}`));
  }
  return lines.join("\n");
}

export class ClaudeDraftWriter implements DraftWriter {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private claude: { structured: (o: { system: string; prompt: string; schema: any; effort: "low"; maxTokens: number }) => Promise<any> };
  constructor(claude: ClaudeDraftWriter["claude"]) {
    this.claude = claude;
  }
  write(req: DraftRequest) {
    // Low effort: a short post needs little thinking, and people are waiting on the screen.
    return this.claude.structured({ system: DRAFT_SYSTEM, prompt: draftPrompt(req), schema: DraftSchema, effort: "low", maxTokens: 3000 }) as Promise<Draft>;
  }
  writeBatch(req: BatchRequest) {
    return this.claude.structured({ system: DRAFT_SYSTEM, prompt: batchPrompt(req), schema: BatchSchema, effort: "low", maxTokens: 6000 }) as Promise<Batch>;
  }
}

function check(post: Post, d: Draft): Violation[] {
  const input = { postId: post.id, platform: post.platform, language: post.language, body: d.body, topicTag: d.topicTag, sitePath: d.sitePath ?? undefined };
  return checkPost({ ...input, text: composePost(input), hook: d.hook, title: d.title });
}

async function draftMetadata(repo: Repository, writer: DraftWriter, media: readonly (MediaItem | null)[], posts: readonly Post[]): Promise<DraftMetadata> {
  if (!writer.usesRoofMetadata) return {};
  const ids = new Set(posts.map((post) => post.id));
  const newest = Math.max(...posts.map((post) => Date.parse(post.createdAt)));
  const since = newest - 90 * 86400e3;
  const history = (await repo.listPosts())
    .filter((post) => post.body && !ids.has(post.id) && post.status !== "rejected" && Date.parse(post.approvedAt ?? post.createdAt) >= since)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .map(({ body, language, topicTag }) => ({ body, language, topicTag }));
  return {
    roofSystem: topicFromSystems(media.map((item) => item?.roofSystem ?? null)),
    mediaKey: media.map((item) => item?.driveFileId ?? "").sort().join(":"),
    history,
  };
}

/**
 * Writes one post. If the first draft breaks a blocking rule, Claude gets one
 * more try with the problems listed. Whatever comes back is stored; a post that
 * still breaks a rule lands in "needs_fix" for a person, never in the queue.
 */
export async function draftPost(
  deps: { studio: Studio; repo: Repository; writer: DraftWriter },
  postId: string,
  angle: string | null = null,
  guide: string | null = null,
): Promise<Post> {
  const post = await deps.repo.getPost(postId);
  if (!post) throw new Error("Post not found");
  const media = await Promise.all(post.mediaIds.map((id) => deps.repo.getMedia(id)));
  const mediaFacts = media.map((m) => m?.description).filter((d): d is string => !!d);
  try {
    if (mediaFacts.length === 0 && !deps.writer.usesRoofMetadata) throw new Error("The selected media has no description to write from.");
    const metadata = await draftMetadata(deps.repo, deps.writer, media, [post]);
    const base = { platform: post.platform, language: post.language, mediaFacts, angle, guide, ...metadata };
    let draft = await deps.writer.write({ ...base, fixThese: null, previousBody: null });
    // One retry for any broken rule; a second one only for roof-climbing advice, which must never be saved.
    for (let tries = 0; tries < 2; tries++) {
      const problems = check(post, draft);
      if (!isBlocking(problems)) break;
      if (tries === 1 && !problems.some((v) => v.rule === "no-roof-climbing")) break;
      draft = await deps.writer.write({
        ...base,
        fixThese: problems.filter((v) => v.severity === "block"),
        previousBody: draft.body,
      });
    }
    return await deps.studio.applyDraft(postId, { ...draft, angle });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return deps.studio.failDraft(postId, message);
  }
}

/**
 * Writes one draft for several posts in the same language (one Claude call instead of one
 * per platform). Each post is still checked against its own platform's rules; a post the
 * shared text doesn't fit gets its own draft.
 */
export async function draftGroup(
  deps: { studio: Studio; repo: Repository; writer: DraftWriter },
  postIds: string[],
  angle: string | null = null,
  guide: string | null = null,
): Promise<Post[]> {
  const posts = (await Promise.all(postIds.map((id) => deps.repo.getPost(id)))).filter((p): p is Post => !!p);
  if (posts.length <= 1) return Promise.all(posts.map((p) => draftPost(deps, p.id, angle, guide)));
  const media = await Promise.all(posts[0]!.mediaIds.map((id) => deps.repo.getMedia(id)));
  const mediaFacts = media.map((m) => m?.description).filter((d): d is string => !!d);
  let draft: Draft;
  try {
    if (mediaFacts.length === 0 && !deps.writer.usesRoofMetadata) throw new Error("The selected media has no description to write from.");
    // Stories carry no caption, so they don't shape the shared text.
    const writers = posts.filter((p) => PLATFORM_INFO[p.platform].maxChars > 0);
    const [lead, ...rest] = writers.length ? writers : posts;
    draft = await deps.writer.write({
      platform: lead!.platform, alsoFor: rest.map((p) => p.platform), language: lead!.language,
      mediaFacts, angle, guide, fixThese: null, previousBody: null, ...await draftMetadata(deps.repo, deps.writer, media, posts),
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return Promise.all(posts.map((p) => deps.studio.failDraft(p.id, message)));
  }
  return Promise.all(
    posts.map((p) => (isBlocking(check(p, draft)) ? draftPost(deps, p.id, angle, guide) : deps.studio.applyDraft(p.id, { ...draft, angle }))),
  );
}

/**
 * One Claude call for every post made from the same photos (all places, both languages),
 * like Marva Post Studio. Each post is then checked on its own; one that breaks a rule
 * gets one more try by itself.
 */
/** The first sentences of the last few English posts about the same roof system (21 days). */
export async function recentOnSameSystem(repo: Repository, roofSystem: string | null, skip: Set<string>, days = 21, max = 6): Promise<string[]> {
  if (!roofSystem) return [];
  const since = Date.now() - days * 86400e3;
  const posts = (await repo.listPosts())
    .filter((p) => p.language === "en" && p.body && !skip.has(p.id) && p.status !== "rejected" && Date.parse(p.createdAt) >= since)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const out: string[] = [];
  const seen = new Set<string>();
  const systemOf = new Map<string, string | null>();
  for (const p of posts) {
    if (out.length >= max) break;
    const first = p.mediaIds[0];
    if (!first) continue;
    if (!systemOf.has(first)) systemOf.set(first, (await repo.getMedia(first))?.roofSystem ?? null);
    if (systemOf.get(first) !== roofSystem) continue;
    const line = p.body.split(/(?<=[.!?])\s/).slice(0, 2).join(" ").slice(0, 200);
    const key = line.slice(0, 60).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(line);
  }
  return out;
}

export async function draftBatch(
  deps: { studio: Studio; repo: Repository; writer: DraftWriter },
  postIds: string[],
  angle: string | null,
  guide: string | null,
  sitePages: readonly string[],
): Promise<Post[]> {
  const posts = (await Promise.all(postIds.map((id) => deps.repo.getPost(id)))).filter((p): p is Post => !!p);
  if (!deps.writer.writeBatch || posts.length === 0) return Promise.all(posts.map((p) => draftPost(deps, p.id, angle, guide)));
  const media = await Promise.all(posts[0]!.mediaIds.map((id) => deps.repo.getMedia(id)));
  const mediaFacts = media.map((m) => m?.description).filter((d): d is string => !!d);
  let batch: Batch;
  try {
    if (mediaFacts.length === 0 && !deps.writer.usesRoofMetadata) throw new Error("The selected media has no description to write from.");
    const recent = deps.writer.usesRoofMetadata ? undefined : await recentOnSameSystem(deps.repo, media[0]?.roofSystem ?? null, new Set(postIds)).catch(() => []);
    batch = await deps.writer.writeBatch({
      kinds: [...new Set(posts.map((p) => kindOf(p.platform)))],
      languages: [...new Set(posts.map((p) => p.language))],
      mediaFacts, angle, guide, sitePages, recent, ...await draftMetadata(deps.repo, deps.writer, media, posts),
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return Promise.all(posts.map((p) => deps.studio.failDraft(p.id, message)));
  }
  const path = (x: string) => {
    let v = x.trim().replace(/^https?:\/\/(www\.)?marvaroofing\.com/i, "");
    if (v && !v.startsWith("/")) v = "/" + v;
    if (v && !v.endsWith("/")) v += "/";
    return sitePages.includes(v) ? v : "/free-roof-inspection-mcallen/";
  };
  return Promise.all(
    posts.map(async (p) => {
      const kind = kindOf(p.platform);
      const hook = batch.hooks[0];
      const draft = {
        // LinkedIn is written for business readers; it never borrows a homeowner caption.
        body: (kind === "linkedin"
          ? batch.body.linkedin?.[p.language] ?? ""
          : batch.body[kind]?.[p.language] || batch.body.reel[p.language] || batch.body.facebook[p.language] || ""
        ).trim(),
        topicTag: batch.tags[p.language].replace(/^#/, ""),
        sitePath: p.platform === "gbp_post" ? path(batch.link) : null,
        hook: PLATFORM_INFO[p.platform].video && hook ? (p.language === "es" ? hook.textEs : hook.text) : "",
        title: PLATFORM_INFO[p.platform].video ? (batch.titles?.[p.language] ?? "") : "",
        angle,
      };
      if (!draft.body || isBlocking(check(p, draft))) return draftPost(deps, p.id, angle, guide);
      return deps.studio.applyDraft(p.id, draft);
    }),
  );
}

/** Reel voiceover scripts (see reels/marvaReel.ts). */
export class ClaudeScriptWriter {
  private claude: ClaudeDraftWriter["claude"];
  constructor(claude: ClaudeDraftWriter["claude"]) {
    this.claude = claude;
  }
  script(req: ScriptRequest) {
    return this.claude.structured({ system: SCRIPT_SYSTEM, prompt: scriptPrompt(req), schema: ScriptSchema, effort: "low", maxTokens: 3000 }) as Promise<Script>;
  }
}
