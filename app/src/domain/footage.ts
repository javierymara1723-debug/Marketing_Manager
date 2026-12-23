// Which clips fit a reel's subject, decided from what each frame shows (George, Dec 22 2026).

export const FRAME_SUBJECTS = ["standing_seam", "exposed_metal", "metal_deck", "shingles", "stone_coated", "tile", "tpo", "flat", "gutters", "prep", "none"] as const;
export type FrameSubject = (typeof FRAME_SUBJECTS)[number];
export interface FrameLook { subject: FrameSubject; clear: boolean }

/** Media id -> Look. */
export const FOOTAGE_KEY = "footage_looks";
/** Raise it when the rules or the prompt change, so every clip is looked at again. */
export const LOOK_VERSION = 2;
/** Share of a clip's frames that must clearly show its roof or the work on it: a reel may use any section of it. */
export const MIN_SUBJECT_SHARE = 0.5;

export interface Look {
  v: number;
  at: string;
  /** Roof system (same names as the library's labels), or null when the clip shows none clearly. */
  system: string | null;
  /** Every metal frame is standing seam, so the clip may be used where the words say "standing seam". */
  standingSeam: boolean;
  /** Fit for a reel about its system. */
  ok: boolean;
  /** Why not, in plain words. */
  why: string | null;
  /** A person set the roof system after the look, and that wins. */
  by?: "person";
}

const SYSTEM: Partial<Record<FrameSubject, string>> = {
  standing_seam: "metal", exposed_metal: "metal", metal_deck: "other", shingles: "shingles", stone_coated: "stone_coated",
  tile: "tile", tpo: "tpo", flat: "flat", gutters: "gutters",
};
const NAME: Partial<Record<FrameSubject, string>> = {
  standing_seam: "standing seam", exposed_metal: "exposed-fastener metal", metal_deck: "commercial metal deck", shingles: "shingles",
  stone_coated: "stone coated steel", tile: "tile", tpo: "TPO", flat: "flat roofing", gutters: "gutters",
};
/** Work on a flat or TPO roof shows its deck and base layers: those frames belong to the same job. */
const COMMERCIAL = new Set<FrameSubject>(["metal_deck", "flat", "tpo"]);

/**
 * Turns the frame reports of one clip (or photo) into what it may be used for.
 * Tear-off, plywood and underlayment look the same under any roof, so a clip that shows only that work keeps
 * the label of its job folder. It never counts as standing seam.
 */
export function judgeFrames(frames: FrameLook[], at: string, label: string | null = null): Look {
  const count = new Map<FrameSubject, number>();
  for (const f of frames) if (f.clear && SYSTEM[f.subject]) count.set(f.subject, (count.get(f.subject) ?? 0) + 1);
  const seen = [...count.keys()];
  const base = { v: LOOK_VERSION, at, standingSeam: false, ok: false };
  const prep = frames.filter((f) => f.clear && f.subject === "prep").length;
  if (!seen.length && prep && prep / frames.length >= MIN_SUBJECT_SHARE)
    return label && label !== "other"
      ? { ...base, system: label, ok: true, why: null }
      : { ...base, system: null, why: "It shows roof work, but not which kind of roof. Set its roof system in the Photo library." };
  if (!seen.length) return { ...base, system: null, why: "It never clearly shows a roof (too dark, too far, or something else in the picture)." };
  const list = seen.map((s) => NAME[s]).join(" and ");
  let subject: FrameSubject;
  if (seen.length === 1) subject = seen[0]!;
  else if (seen.every((s) => COMMERCIAL.has(s))) subject = count.has("tpo") ? "tpo" : "flat";
  else if (seen.every((s) => SYSTEM[s] === "metal")) subject = "exposed_metal";
  else return { ...base, system: "other", why: `It shows more than one kind of roof (${list}).` };
  const system = SYSTEM[subject]!;
  if (subject === "metal_deck") return { ...base, system, why: "It shows metal deck from a commercial job, which is not a metal roof." };
  const showing = [...count.values()].reduce((a, b) => a + b, 0);
  if ((showing + prep) / frames.length < MIN_SUBJECT_SHARE)
    return { ...base, system, why: `Only ${showing + prep} of ${frames.length} moments clearly show the roof (${list}).` };
  // Standing seam must be what the clip mostly shows, not only the underlayment before it.
  return { ...base, system, standingSeam: subject === "standing_seam" && showing / frames.length >= MIN_SUBJECT_SHARE, ok: true, why: null };
}

/** "standing_seam 6, prep 3, unclear 1", for the log. */
export function tally(frames: FrameLook[]): string {
  const n = new Map<string, number>();
  for (const f of frames) { const k = f.clear || f.subject === "none" ? f.subject : `unclear ${f.subject}`; n.set(k, (n.get(k) ?? 0) + 1); }
  return [...n].sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(", ");
}

/** A person's label wins over the look. Only the look can say a clip is standing seam. */
export const personLook = (look: Look | undefined, system: string | null, at: string): Look => ({
  v: LOOK_VERSION, at, by: "person", system, ok: system !== null && system !== "other",
  standingSeam: system === "metal" && !!look?.standingSeam,
  why: system === null || system === "other" ? "It has no roof system set." : null,
});

export const mentionsStandingSeam = (text: string) => /\bstanding[\s-]+seams?\b/i.test(text);

export interface Clip { id: string; name: string; seconds: number }
/** The clips a reel may use: all fit, all the same roof system, and all standing seam when the words say so. */
export function matchClips<T extends Clip>(clips: T[], looks: Record<string, Look>, words: string): { keep: T[]; dropped: { clip: T; why: string }[]; standingSeam: boolean } {
  const dropped: { clip: T; why: string }[] = [];
  const seam = mentionsStandingSeam(words);
  let keep = clips.filter((clip) => {
    const l = looks[clip.id];
    const why = !l ? "Nobody has looked at it yet." : !l.ok ? l.why ?? "It doesn't fit." : seam && !l.standingSeam ? "It isn't standing seam, and the post talks about standing seam." : null;
    if (why) dropped.push({ clip, why });
    return !why;
  });
  // One reel, one roof system: the one with the most footage.
  const seconds = new Map<string, number>();
  for (const c of keep) seconds.set(looks[c.id]!.system!, (seconds.get(looks[c.id]!.system!) ?? 0) + c.seconds);
  const main = [...seconds].sort((a, b) => b[1] - a[1])[0]?.[0];
  keep = keep.filter((clip) => {
    const same = looks[clip.id]!.system === main;
    if (!same) dropped.push({ clip, why: "It shows a different roof system than the rest of the reel." });
    return same;
  });
  return { keep, dropped, standingSeam: keep.length > 0 && keep.every((c) => looks[c.id]!.standingSeam) };
}
