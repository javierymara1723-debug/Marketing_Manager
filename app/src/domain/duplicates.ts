// Duplicates across the whole library (Dec 6, 2026): the same photo saved twice, a frame grab of a
// video, a Live Photo's short motion clip, or the same video exported again. One copy is kept: the
// one already used in a post, else the bigger picture, else the longer clip, else the older file.
import { distance } from "./fingerprint.ts";

/** Picture fingerprints of one file: one for a photo, one per sampled frame for a video. */
export interface PrintEntry {
  k: "photo" | "video";
  f: string[];
  /** Pixels (width x height). */
  px: number;
  /** Seconds (0 for photos). */
  d: number;
}

/** 6 of 64 bits: the same picture, not just the same scene (look-alikes are grouped in step 1 instead). */
export const SAME_PICTURE = 6;
/** Share of a video's frames that must show up in the other video. */
export const SAME_VIDEO_SHARE = 0.75;
/** A Live Photo's motion clip is about 3 seconds. */
export const LIVE_CLIP_SECONDS = 3.5;

const near = (a: string, list: string[]) => list.some((b) => distance(a, b) <= SAME_PICTURE);
const share = (a: string[], b: string[]) => (a.length ? a.filter((x) => near(x, b)).length / a.length : 0);

export interface DuplicateMatch {
  /** The copy to skip. */
  loser: string;
  /** The copy that stays. */
  winner: string;
  why: "same photo" | "frame grab" | "live clip" | "same video";
}

function match(a: PrintEntry, b: PrintEntry): DuplicateMatch["why"] | null {
  if (!a.f.length || !b.f.length) return null;
  if (a.k === "photo" && b.k === "photo") return near(a.f[0]!, b.f) ? "same photo" : null;
  if (a.k === "video" && b.k === "video")
    return Math.max(share(a.f, b.f), share(b.f, a.f)) >= SAME_VIDEO_SHARE ? "same video" : null;
  const [photo, video] = a.k === "photo" ? [a, b] : [b, a];
  if (!near(photo.f[0]!, video.f)) return null;
  if (video.d > 0 && video.d < LIVE_CLIP_SECONDS) return "live clip";
  return photo.px <= video.px * 1.1 ? "frame grab" : null;
}

/**
 * Finds a file in `others` that `id` duplicates. `used` = files already in a post (never skipped).
 * Returns which one to skip, or null.
 */
export function findDuplicate(
  id: string, entry: PrintEntry, others: Map<string, PrintEntry>, used: Set<string> = new Set(),
): DuplicateMatch | null {
  for (const [otherId, other] of others) {
    if (otherId === id) continue;
    const why = match(entry, other);
    if (!why) continue;
    // The video of a Live Photo, or the photo grabbed from a video, is always the one to skip.
    if (why === "live clip") {
      const clip = entry.k === "video" ? id : otherId;
      if (!used.has(clip)) return { loser: clip, winner: clip === id ? otherId : id, why };
      continue;
    }
    if (why === "frame grab") {
      const grab = entry.k === "photo" ? id : otherId;
      if (!used.has(grab)) return { loser: grab, winner: grab === id ? otherId : id, why };
      continue;
    }
    let newWins = false;
    if (used.has(otherId)) newWins = false;
    else if (used.has(id)) newWins = true;
    else if (entry.px > other.px * 1.2) newWins = true;
    else if (entry.px * 1.2 >= other.px && entry.d > other.d + 1) newWins = true;
    return newWins ? { loser: otherId, winner: id, why } : { loser: id, winner: otherId, why };
  }
  return null;
}

export function duplicateReason(why: DuplicateMatch["why"], winnerName: string): string {
  switch (why) {
    case "same photo": return `Duplicate: same photo as "${winnerName}".`;
    case "frame grab": return `Duplicate: a still from the video "${winnerName}".`;
    case "live clip": return `Duplicate: Live Photo motion clip of "${winnerName}".`;
    case "same video": return `Duplicate: same video as "${winnerName}".`;
  }
}
