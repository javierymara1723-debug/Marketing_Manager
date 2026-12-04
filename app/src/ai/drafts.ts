import { z } from "zod";
import type { Repository } from "../db/repository.ts";
import type { Studio } from "../domain/studio.ts";
import type { Post } from "../domain/types.ts";
import {
  checkPost, composePost, isBlocking, PLATFORM_INFO, RULES_FOR_PROMPT,
  type Language, type Platform, type Violation,
} from "../domain/rules.ts";

export const DraftSchema = z.object({
  body: z.string().describe("The post body only: 2 to 4 short sentences. No phone, links, sign-off or hashtags."),
  topicTag: z.string().describe("Exactly one topic hashtag in the post's language, e.g. RoofVentilation or VentilaciónDelTecho."),
  sitePath: z
    .string()
    .nullable()
    .describe("Google Business only: the marvaroofing.com page path that matches the topic, e.g. /roof-repair-mcallen/. Null otherwise."),
});
export type Draft = z.infer<typeof DraftSchema>;

export interface DraftRequest {
  platform: Platform;
  language: Language;
  /** What the selection step saw in each photo or video. The only facts the post may use. */
  mediaFacts: string[];
  /** Optional angle from the strategist or a person, e.g. "hail season". */
  angle: string | null;
  /** Set on the second attempt: what the rule check found in the first. */
  fixThese: Violation[] | null;
  previousBody: string | null;
}

export interface DraftWriter {
  write(req: DraftRequest): Promise<Draft>;
}

export const DRAFT_SYSTEM = `You write social posts for Marva Roofing, a family- and veteran-owned roofer in Edinburg, Texas, serving the Rio Grande Valley.

${RULES_FOR_PROMPT}

Your text is checked automatically after you write it. A post that breaks a rule is sent back to you once with the problems listed; after that a person fixes it by hand.`;

export function draftPrompt(req: DraftRequest): string {
  const info = PLATFORM_INFO[req.platform];
  const lines = [
    `Platform: ${info.label}${info.video ? " (vertical video; the caption sits under the video)" : ""}.`,
    `Language: ${req.language === "es" ? "Spanish (tú)" : "English"}.`,
    `Room for the body: about ${Math.max(150, Math.min(600, info.maxChars - 250))} characters.`,
    "",
    "What the photos or video show (use only these facts):",
    ...req.mediaFacts.map((f, i) => `${i + 1}. ${f}`),
  ];
  if (req.angle) lines.push("", `Angle: ${req.angle}`);
  if (req.fixThese?.length) {
    lines.push("", "Your previous body was:", req.previousBody ?? "", "", "The rule check found these problems. Rewrite so none of them remain:");
    lines.push(...req.fixThese.map((v) => `- ${v.message}`));
  }
  return lines.join("\n");
}

export class ClaudeDraftWriter implements DraftWriter {
  private claude: { structured: (o: { system: string; prompt: string; schema: typeof DraftSchema }) => Promise<Draft> };
  constructor(claude: ClaudeDraftWriter["claude"]) {
    this.claude = claude;
  }
  write(req: DraftRequest) {
    return this.claude.structured({ system: DRAFT_SYSTEM, prompt: draftPrompt(req), schema: DraftSchema });
  }
}

function check(post: Post, d: Draft): Violation[] {
  const input = { platform: post.platform, language: post.language, body: d.body, topicTag: d.topicTag, sitePath: d.sitePath ?? undefined };
  return checkPost({ ...input, text: composePost(input) });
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
): Promise<Post> {
  const post = await deps.repo.getPost(postId);
  if (!post) throw new Error("Post not found");
  const media = await Promise.all(post.mediaIds.map((id) => deps.repo.getMedia(id)));
  const mediaFacts = media.map((m) => m?.description).filter((d): d is string => !!d);
  try {
    if (mediaFacts.length === 0) throw new Error("The selected media has no description to write from.");
    const base = { platform: post.platform, language: post.language, mediaFacts, angle };
    let draft = await deps.writer.write({ ...base, fixThese: null, previousBody: null });
    const problems = check(post, draft);
    if (isBlocking(problems)) {
      draft = await deps.writer.write({
        ...base,
        fixThese: problems.filter((v) => v.severity === "block"),
        previousBody: draft.body,
      });
    }
    return await deps.studio.applyDraft(postId, draft);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return deps.studio.failDraft(postId, message);
  }
}
