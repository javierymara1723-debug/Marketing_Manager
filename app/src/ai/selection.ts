import { addedSoundtrack, describeInspection, type Inspection } from "../domain/mediaQuality.ts";
import type { Studio } from "../domain/studio.ts";
import type { MediaItem } from "../domain/types.ts";
import type { ImageInput } from "./claude.ts";

export const ROOF_SYSTEMS = ["shingles", "metal", "stone_coated", "tile", "flat", "tpo", "gutters", "other"] as const;
type RoofSystem = (typeof ROOF_SYSTEMS)[number];

const ROOF_LABELS: [RoofSystem, RegExp][] = [
  ["shingles", /\b(?:shingles|asphalt shingle|architectural shingle|shingle roof(?:ing)?|tejas? asfalticas?)\b/],
  ["metal", /\b(?:standing seam|metal roofs?|metal roofing|metal panels?|techos? (?:de metal|metalicos?)|(lamina|chapa) engargolada)\b/],
  ["stone_coated", /\b(?:stone coated (?:steel|metal|panels?)|acero recubierto de piedra|stone coated)\b/],
  ["tile", /\b(?:tile roofs?|tile roofing|roof tiles?|clay tiles?|concrete tiles?|tejas? de (?:barro|concreto))\b/],
  ["flat", /\b(?:flat roofs?|flat roofing|flat commercial|modified bitumen|built up roofing|techos? planos?)\b/],
  ["tpo", /\btpo\b/],
  ["gutters", /\b(?:gutters?|downspouts?|canaletas?|canalones?)\b/],
];

function normalizedLabel(value: string): string {
  return value.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

export function inferRoofSystem(fileName: string, folders: string[] = []): RoofSystem | null {
  const key = normalizedLabel(fileName.replace(/\.[a-z0-9]+$/i, ""));
  const folderLabels = folders.map(normalizedLabel);
  const found = ROOF_LABELS.filter(([system, pattern]) =>
    pattern.test(key) || folderLabels.some((name) => name === system.replaceAll("_", " ") || pattern.test(name)),
  ).map(([system]) => system);
  // Specific assemblies may appear under a broader folder.
  if (found.length === 2 && found.includes("flat") && found.includes("tpo")) return "tpo";
  if (found.length === 2 && found.includes("metal") && found.includes("stone_coated")) return "stone_coated";
  return found.length === 1 ? found[0]! : null;
}

export interface Verdict {
  keep: boolean;
  score: number;
  description: string;
  roofSystem: RoofSystem | "unknown";
  reason: string | null;
  privacyConcern: boolean;
  bakedInEdits: boolean;
}

export interface MediaJudge {
  judge(input: { item: MediaItem; images: ImageInput[]; inspection?: Inspection | null; reviewed?: boolean }): Promise<Verdict>;
}

/** Export names from editing apps and downloaders. */
export const EDITED_NAME = /capcut|inshot|snaptik|ssstik|snaptick|musicaldown|tiktok|videoleap|splice|vllo|kinemaster|(?:^|[_ -])edited\b|[_ -]edit\b|\bvn[_-]?\d/i;
/** Finished renders from earlier work, screenshots, and screen recordings. */
const FINISHED_NAME = /(^|[_ -])(EN|ES)([_ .-]|$)|\d{3,4}x\d{3,4}/;
const SCREEN_CAPTURE_NAME = /(?:^|[ _-])(?:screen[ _-]?(?:shot|recording)|captura de pantalla|grabaci[oó]n de pantalla)(?=$|[ _.-])/i;
export const isEditedName = (name: string) => EDITED_NAME.test(name) || FINISHED_NAME.test(name) || SCREEN_CAPTURE_NAME.test(name);
export const EDITED_REASON = "Already edited (music, captions or a watermark). Only raw footage is used.";
export const REVIEW_PREFIX = "Review needed. ";
export const REVIEW_ROOF = REVIEW_PREFIX + "Choose the roof system after checking the footage.";
export const REVIEW_VISUAL = REVIEW_PREFIX + "Check the original for private details, unsafe work, captions, or logos.";
export const REVIEWED_DRIVE_FOLDER = "Reviewed for posting";
const EDITOR_ENCODER = /capcut|inshot|kinemaster|adobe|premiere|final cut|davinci|shotcut|videoleap/i;

/** Selection uses the renderer's local measurements and explicit source labels. */
export class RulesMediaJudge implements MediaJudge {
  async judge({ item, inspection, reviewed }: Parameters<MediaJudge["judge"]>[0]): Promise<Verdict> {
    const roofSystem = ROOF_SYSTEMS.find((system) => system === item.roofSystem) ?? "unknown";
    const description = inspection ? describeInspection(inspection) : "";
    const bakedInEdits = Boolean(inspection?.encoder && EDITOR_ENCODER.test(inspection.encoder));
    let reason: string | null = null;
    if (!inspection?.measured || !inspection.width || !inspection.height)
      reason = REVIEW_PREFIX + "The renderer could not measure this file.";
    else if (inspection.overlay)
      reason = REVIEW_PREFIX + "Check the fixed marks in the picture for captions or a logo.";
    else if ((inspection.cuts ?? 0) > 0 || addedSoundtrack(inspection.audio))
      reason = REVIEW_PREFIX + "Confirm this is one raw take without added sound.";
    else if (inspection.seconds !== undefined && inspection.seconds + 1 < inspection.duration)
      reason = REVIEW_PREFIX + "The renderer could only inspect part of this clip.";
    else if (!inspection.cameraTags)
      reason = REVIEW_PREFIX + "Check that this is an original camera file.";
    else if (roofSystem === "unknown") reason = REVIEW_ROOF;
    else if (!reviewed) reason = REVIEW_VISUAL;
    const maxIssue = Math.max(inspection?.darkShare ?? 0, inspection?.blurryShare ?? 0, inspection?.shakyShare ?? 0);
    const detail = Math.min(1, (inspection?.sharpness ?? 0) / 200);
    const score = inspection?.measured ? Math.round(75 + 10 * detail - 40 * maxIssue) : 50;
    return { keep: !reason && !bakedInEdits, score, description, roofSystem, reason, privacyConcern: false, bakedInEdits };
  }
}

export interface Precheck {
  skip?: string | null;
  inspection?: Inspection | null;
  reviewed?: boolean;
  afterSelection?: () => Promise<void>;
}

/** The measurements and duplicate checks run before a file can become selectable. */
export async function analyzeMedia(
  deps: {
    studio: Studio; judge: MediaJudge; loadImages: (item: MediaItem) => Promise<ImageInput[]>;
    precheck?: (item: MediaItem, images: ImageInput[]) => Promise<Precheck>;
  },
  item: MediaItem,
  retryReview = false,
): Promise<MediaItem> {
  await deps.studio.startAnalysis(item.id, retryReview);
  if (isEditedName(item.name) && !item.driveFileId.startsWith("upload:"))
    return deps.studio.finishAnalysis(item.id, { keep: false, score: 0, description: "", roofSystem: item.roofSystem, reason: EDITED_REASON });
  try {
    const images = await deps.loadImages(item);
    if (!images.length) throw new Error("No image or frames could be read from this file.");
    if (isEditedName(item.name))
      return await deps.studio.finishAnalysis(item.id, { keep: false, score: 0, description: "", roofSystem: item.roofSystem, reason: EDITED_REASON });
    const pre = deps.precheck ? await deps.precheck(item, images) : {};
    if (pre.skip)
      return await deps.studio.finishAnalysis(item.id, { keep: false, score: 0, description: "", roofSystem: item.roofSystem, reason: pre.skip });
    const v = await deps.judge.judge({ item, images, inspection: pre.inspection ?? null, reviewed: pre.reviewed ?? false });
    const keep = v.keep && !v.privacyConcern && !v.bakedInEdits;
    const result = await deps.studio.finishAnalysis(item.id, {
      keep,
      score: v.score,
      description: v.description,
      roofSystem: v.roofSystem === "unknown" ? item.roofSystem : v.roofSystem,
      reason: keep ? null : v.bakedInEdits ? EDITED_REASON : v.privacyConcern ? "Shows an address, plate or face. Check before using." : v.reason,
    });
    if (keep && pre.afterSelection) await pre.afterSelection();
    return result;
  } catch (err) {
    return deps.studio.failAnalysis(item.id, err instanceof Error ? err.message : String(err));
  }
}
