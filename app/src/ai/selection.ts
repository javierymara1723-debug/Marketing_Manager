import { z } from "zod";
import type { Studio } from "../domain/studio.ts";
import type { MediaItem } from "../domain/types.ts";
import type { ImageInput } from "./claude.ts";

/** What Claude can call a file. "unknown" is stored as no roof system. */
export const ROOF_SYSTEMS = ["shingles", "metal", "stone_coated", "tile", "flat", "tpo", "gutters", "other", "unknown"] as const;
export const ROOF_SYSTEM_HELP =
  "Main subject. shingles: asphalt shingles. metal: standing seam or exposed-fastener metal panels. " +
  "stone_coated: stone-coated steel panels (metal with a granule surface, shaped like shingles, shake or tile). " +
  "tile: clay or concrete tile. tpo: white or light gray single-ply membrane with heat-welded seams on a flat or low-slope roof. " +
  "flat: other flat or commercial roofs (modified bitumen, built-up, coatings, parapets). " +
  "gutters: gutters or downspouts are the main thing shown. other: something else. unknown: can't tell.";

export const VerdictSchema = z.object({
  keep: z.boolean().describe("True if this is usable for Marva's social media."),
  score: z.number().describe("0 to 100. 80+ means a strong post on its own."),
  description: z
    .string()
    .describe("Plain, factual description of what is visible: roof type, materials, work stage, damage. Only what you can see."),
  roofSystem: z
    .enum(ROOF_SYSTEMS)
    .describe(ROOF_SYSTEM_HELP),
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
  /** notes: what the video server measured that Claude should look at closely. */
  judge(input: { item: MediaItem; images: ImageInput[]; notes?: string[] }): Promise<Verdict>;
  /** A cheaper second look at files picked before the edit rule existed. */
  edited?(images: ImageInput[]): Promise<boolean>;
  /** Just the roof system (for files sorted before the newer systems existed). */
  system?(images: ImageInput[]): Promise<string | null>;
}

export class ClaudeMediaJudge implements MediaJudge {
  private claude: { structured: <T>(o: { system: string; prompt: string; schema: z.ZodType<T>; images: ImageInput[]; effort: "low" }) => Promise<T> };
  constructor(claude: ClaudeMediaJudge["claude"]) {
    this.claude = claude;
  }
  judge({ item, images, notes = [] }: { item: MediaItem; images: ImageInput[]; notes?: string[] }) {
    const what = item.kind === "video" ? "frames from a video, spread from start to end" : "a photo";
    const checks = notes.length ? `\nThe video server measured this file:\n${notes.map((n) => `- ${n}`).join("\n")}` : "";
    return this.claude.structured({
      system: SELECTION_SYSTEM,
      prompt: `These are ${what} named "${item.name}". Check every image for captions, watermarks, usernames and app logos, including small or faint ones in the corners. Judge it.${checks}`,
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
  system(images: ImageInput[]) {
    return classifyRoofSystem(this.claude, images);
  }
}

/** Export names from editing apps and downloaders: these files already have music, captions or a watermark. */
export const EDITED_NAME = /capcut|inshot|snaptik|ssstik|snaptick|musicaldown|tiktok|videoleap|splice|vllo|kinemaster|edited|[_ -]edit\b|\bvn[_-]?\d/i;
/** Finished reels from earlier work: one per language (_EN_/_ES_) or exported at 1080x1920. */
const FINISHED_NAME = /(^|[_ -])(EN|ES)([_ .-]|$)|\d{3,4}x\d{3,4}/;
export const isEditedName = (name: string) => EDITED_NAME.test(name) || FINISHED_NAME.test(name);
export const EDITED_REASON = "Already edited (music, captions or a watermark). Only raw footage is used.";

/** What the checks before Claude found: a reason to skip, notes for Claude, extra images (a zoom of a fixed logo). */
export interface Precheck {
  skip?: string | null;
  notes?: string[];
  extraImages?: ImageInput[];
}

/**
 * Analyzes one media item. Privacy problems are rejected for a person to look at.
 * precheck runs first (quality, already-edited, duplicates) so a bad file never costs a Claude call.
 * force: a person said "Use it anyway": checks are skipped and the file is kept whatever Claude says.
 */
export async function analyzeMedia(
  deps: {
    studio: Studio; judge: MediaJudge; loadImages: (item: MediaItem) => Promise<ImageInput[]>;
    precheck?: (item: MediaItem, images: ImageInput[]) => Promise<Precheck>;
  },
  item: MediaItem,
  opts: { force?: boolean } = {},
): Promise<MediaItem> {
  await deps.studio.startAnalysis(item.id);
  if (!opts.force && isEditedName(item.name))
    return deps.studio.finishAnalysis(item.id, { keep: false, score: 0, description: "", roofSystem: null, reason: EDITED_REASON });
  try {
    const images = await deps.loadImages(item);
    if (images.length === 0) throw new Error("No image or frames could be read from this file.");
    const pre: Precheck = opts.force || !deps.precheck ? {} : await deps.precheck(item, images);
    if (pre.skip) return await deps.studio.finishAnalysis(item.id, { keep: false, score: 0, description: "", roofSystem: null, reason: pre.skip });
    const v = await deps.judge.judge({ item, images: [...images, ...(pre.extraImages ?? [])], notes: pre.notes ?? [] });
    if (opts.force)
      return await deps.studio.finishAnalysis(item.id, {
        keep: true, score: v.score, description: v.description, roofSystem: v.roofSystem === "unknown" ? null : v.roofSystem, reason: null,
      });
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

export const RoofSystemSchema = z.object({ roofSystem: VerdictSchema.shape.roofSystem });

/** A second look at files sorted before stone coated, TPO and gutters were their own systems (Dec 6 2026). */
export async function classifyRoofSystem(
  claude: { structured: <T>(o: { system: string; prompt: string; schema: z.ZodType<T>; images: ImageInput[]; effort: "low" }) => Promise<T> },
  images: ImageInput[],
): Promise<string | null> {
  const r = await claude.structured({
    system: SELECTION_SYSTEM,
    prompt: "Which roof system is the main subject of this file?",
    schema: RoofSystemSchema,
    images,
    effort: "low",
  });
  return r.roofSystem === "unknown" ? null : r.roofSystem;
}
