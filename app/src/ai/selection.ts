import { z } from "zod";
import type { Studio } from "../domain/studio.ts";
import type { MediaItem } from "../domain/types.ts";
import type { ImageInput } from "./claude.ts";

export const VerdictSchema = z.object({
  keep: z.boolean().describe("True if this is usable for Marva's social media."),
  score: z.number().describe("0 to 100. 80+ means a strong post on its own."),
  description: z
    .string()
    .describe("Plain, factual description of what is visible: roof type, materials, work stage, damage. Only what you can see."),
  roofSystem: z.enum(["shingles", "metal", "tile", "flat", "other", "unknown"]),
  reason: z.string().nullable().describe("If keep is false, why in one short sentence."),
  privacyConcern: z
    .boolean()
    .describe("True if a house number, street sign, license plate or a person's face is clearly readable."),
  bakedInEdits: z
    .boolean()
    .describe("True if this is already an edited post: captions or subtitles, text overlays, stickers, emojis, a watermark or app logo (TikTok, CapCut, InShot, Instagram), a frame or border, or a finished ad."),
});
export type Verdict = z.infer<typeof VerdictSchema>;

export const SELECTION_SYSTEM = `You pick photos and video frames for Marva Roofing's social media (Rio Grande Valley, Texas).
Keep: sharp, well-lit roof work, before/after, crew working safely with gear, clear damage that homeowners can learn from, finished roofs.
Reject: blurry, dark, duplicates of a better shot, screenshots, documents, receipts, people without safety gear on a roof, anything embarrassing or unsafe.
Reject anything already edited: captions, subtitles, text on screen, stickers, emojis, watermarks or app logos (TikTok, CapCut, InShot, Instagram), borders, or a finished ad. Only raw camera footage is used.
Describe only what you can see. Never guess the city, the customer or the cause of damage.`;

export const EditCheckSchema = z.object({
  bakedInEdits: VerdictSchema.shape.bakedInEdits,
});

export interface MediaJudge {
  judge(input: { item: MediaItem; images: ImageInput[] }): Promise<Verdict>;
  /** A cheaper second look at files picked before the edit rule existed. */
  edited?(images: ImageInput[]): Promise<boolean>;
}

export class ClaudeMediaJudge implements MediaJudge {
  private claude: { structured: <T>(o: { system: string; prompt: string; schema: z.ZodType<T>; images: ImageInput[]; effort: "low" }) => Promise<T> };
  constructor(claude: ClaudeMediaJudge["claude"]) {
    this.claude = claude;
  }
  judge({ item, images }: { item: MediaItem; images: ImageInput[] }) {
    const what = item.kind === "video" ? `${images.length} frames from a video` : "a photo";
    return this.claude.structured({
      system: SELECTION_SYSTEM,
      prompt: `This is ${what} named "${item.name}". Judge it.`,
      schema: VerdictSchema,
      images,
      effort: "low",
    });
  }
  async edited(images: ImageInput[]) {
    const r = await this.claude.structured({
      system: SELECTION_SYSTEM,
      prompt: "Is this already an edited post (captions, text on screen, stickers, a watermark or app logo, a border)? Raw camera footage is false.",
      schema: EditCheckSchema,
      images,
      effort: "low",
    });
    return r.bakedInEdits;
  }
}

/** Export names from editing apps and downloaders: these files already have music, captions or a watermark. */
export const EDITED_NAME = /capcut|inshot|snaptik|ssstik|snaptick|musicaldown|tiktok|videoleap|splice|vllo|kinemaster|edited|[_ -]edit\b|\bvn[_-]?\d/i;
/** Finished reels from earlier work: one per language (_EN_/_ES_) or exported at 1080x1920. */
const FINISHED_NAME = /(^|[_ -])(EN|ES)([_ .-]|$)|\d{3,4}x\d{3,4}/;
export const isEditedName = (name: string) => EDITED_NAME.test(name) || FINISHED_NAME.test(name);
export const EDITED_REASON = "Already edited (music, captions or a watermark). Only raw footage is used.";

/** Analyzes one media item. Privacy problems are rejected for a person to look at. */
export async function analyzeMedia(
  deps: { studio: Studio; judge: MediaJudge; loadImages: (item: MediaItem) => Promise<ImageInput[]> },
  item: MediaItem,
): Promise<MediaItem> {
  await deps.studio.startAnalysis(item.id);
  if (isEditedName(item.name))
    return deps.studio.finishAnalysis(item.id, { keep: false, score: 0, description: "", roofSystem: null, reason: EDITED_REASON });
  try {
    const images = await deps.loadImages(item);
    if (images.length === 0) throw new Error("No image or frames could be read from this file.");
    const v = await deps.judge.judge({ item, images });
    const keep = v.keep && !v.privacyConcern && !v.bakedInEdits;
    return await deps.studio.finishAnalysis(item.id, {
      keep,
      score: v.score,
      description: v.description,
      roofSystem: v.roofSystem === "unknown" ? null : v.roofSystem,
      reason: keep ? null : v.bakedInEdits ? EDITED_REASON : v.privacyConcern ? "Shows an address, plate or face; check before using." : v.reason,
    });
  } catch (err) {
    return deps.studio.failAnalysis(item.id, err instanceof Error ? err.message : String(err));
  }
}
