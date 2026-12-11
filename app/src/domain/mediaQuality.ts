// Objective checks on a file before it enters the library.
// The video server measures (renderer.py inspect_media); this decides, in plain words for office staff.
// Only raw camera footage of good quality is used: anything edited, re-compressed, tiny, dark,
// blurry or shaky is skipped, and the reason shows in the Photo library ("Use it anyway" still works).

export interface Inspection {
  version: number;
  width: number;
  height: number;
  isImage: boolean;
  duration: number;
  fps?: number;
  bitrate?: number;
  codec?: string | null;
  /** Phone or drone tags (make, model, location) that editing apps strip on export. */
  cameraTags?: boolean;
  encoder?: string;
  measured?: boolean;
  /** Seconds the renderer actually measured, when provided for a video. */
  seconds?: number;
  brightness?: number;
  sharpness?: number;
  darkShare?: number;
  blurryShare?: number;
  shakyShare?: number;
  cuts?: number;
  /** A logo or text that stays fixed while the picture moves: [x0, y0, x1, y1], 0-1. */
  overlay?: [number, number, number, number] | null;
  audio?: { loudness: number | null; loudnessRange: number | null; floor?: number; peak?: number; steadiness?: number | null };
  /** Zoomed JPEG (base64) of the overlay, sent to Claude with the frames. */
  overlayCrop?: string | null;
}

export interface QualityVerdict {
  /** Plain reason to skip the file, or null to continue checking it. */
  skip: string | null;
  /** Findings that may need a person to take a closer look. */
  notes: string[];
}

export const QUALITY = {
  minShortSide: 720,
  minPhotoShortSide: 720,
  minFps: 23,
  minSeconds: 2.5,
  /** Bits per pixel per frame; a phone records ~0.1-0.3, a WhatsApp or downloaded copy far less. */
  minBitsPerPixel: { h264: 0.035, hevc: 0.02, other: 0.03 },
  /** Share of the clip that may be dark, out of focus or shaky before it is skipped. */
  maxBadShare: 0.6,
  /** Shake is measured from how the whole picture jumps; busy scenes can look shaky too, so a higher bar. */
  maxShakyShare: 0.75,
  /** Raw camera clips are one take: no hard cuts. */
  maxCuts: 2,
} as const;

/**
 * Music or a voiceover added in an editing app: mastered loud (around -14 LUFS, phones record
 * quieter), even loudness, and a constant bed of sound under everything (raw clips drop to near
 * silence between noises). Steady machine noise (generator, wind) is ruled out by its unchanging spectrum.
 */
export function addedSoundtrack(a: Inspection["audio"]): boolean {
  if (!a || a.loudness == null) return false;
  return a.loudness >= -16 && (a.loudnessRange ?? 99) <= 8 && (a.floor ?? -99) >= -35 && (a.steadiness ?? 1) < 0.7;
}

const where = (box: [number, number, number, number]) => {
  const [x0, y0, x1, y1] = box;
  const v = (y0 + y1) / 2 < 0.34 ? "top" : (y0 + y1) / 2 > 0.66 ? "bottom" : "middle";
  const h = (x0 + x1) / 2 < 0.34 ? "left" : (x0 + x1) / 2 > 0.66 ? "right" : "";
  return `${v}${h ? ` ${h}` : ""}`;
};

export function judgeInspection(r: Inspection | null | undefined): QualityVerdict {
  const notes: string[] = [];
  if (!r) return { skip: null, notes };
  const short = Math.min(r.width || 0, r.height || 0);
  if (r.isImage) {
    if (short && short < QUALITY.minPhotoShortSide) return { skip: `Low quality: only ${r.width}x${r.height}. Use the original photo.`, notes };
    if (r.measured && r.brightness != null && r.brightness < 35) return { skip: "Low quality: too dark.", notes };
    if (r.measured && r.sharpness != null && r.sharpness < 60) return { skip: "Low quality: out of focus or blurry.", notes };
    return { skip: null, notes };
  }
  // Already edited first: that reason matters more to staff than the size.
  const cuts = r.cuts ?? 0;
  const sound = addedSoundtrack(r.audio);
  if (cuts > QUALITY.maxCuts) return { skip: `Already edited: ${cuts} cuts between scenes. Only raw camera clips are used.`, notes };
  if (sound && (cuts >= 1 || !r.cameraTags))
    return { skip: "Already edited: it has its own music or voiceover. Only raw camera clips are used.", notes };
  if (short && short < QUALITY.minShortSide)
    return { skip: `Low quality: only ${r.width}x${r.height} (a WhatsApp or downloaded copy?). Use the original from the phone.`, notes };
  if (r.fps && r.fps < QUALITY.minFps) return { skip: `Low quality: choppy, ${Math.round(r.fps)} frames a second.`, notes };
  if (r.duration && r.duration < QUALITY.minSeconds) return { skip: `Too short: ${r.duration.toFixed(1)} seconds.`, notes };
  if (r.bitrate && r.width && r.height && r.fps) {
    const bpp = r.bitrate / (r.width * r.height * r.fps);
    const min = r.codec === "hevc" ? QUALITY.minBitsPerPixel.hevc : r.codec === "h264" ? QUALITY.minBitsPerPixel.h264 : QUALITY.minBitsPerPixel.other;
    if (bpp < min) return { skip: "Low quality: heavily compressed copy (sent through an app or downloaded). Use the original from the phone.", notes };
  }
  if (r.measured) {
    if ((r.darkShare ?? 0) > QUALITY.maxBadShare) return { skip: "Low quality: too dark.", notes };
    if ((r.blurryShare ?? 0) > QUALITY.maxBadShare) return { skip: "Low quality: out of focus or blurry.", notes };
    if ((r.shakyShare ?? 0) > QUALITY.maxShakyShare) return { skip: "Low quality: too shaky.", notes };
  }
  if (sound) notes.push("The sound is loud and constant like added music or a voiceover; look hard for other signs of editing.");
  if (cuts >= 1) notes.push(`The clip has ${cuts} hard cut${cuts > 1 ? "s" : ""} between scenes, which raw camera clips do not have.`);
  if (r.overlay)
    notes.push(`Something stays fixed at the ${where(r.overlay)} of the picture while the camera moves; the last image is a zoom of it. If it is a watermark, app logo, username, caption or title, this is edited.`);
  return { skip: null, notes };
}

/** One line for logs and the library, e.g. "1080x1920 30fps 12s, no cuts". */
export function describeInspection(r: Inspection): string {
  if (r.isImage) return `${r.width}x${r.height} photo`;
  const a = r.audio?.loudness != null ? `, sound ${r.audio.loudness} LUFS` : "";
  return `${r.width}x${r.height} ${Math.round(r.fps ?? 0)}fps ${Math.round(r.duration)}s, ${r.cuts ?? 0} cuts${a}${r.cameraTags ? ", camera metadata" : ""}`;
}
