// Safe areas for vertical Reels (George, Dec 22 2026): where a phone app covers the video, and which
// words or logos of a finished reel land there. Positions are fractions of the frame, (0,0) = top left.
// The video server measures the boxes from the drawn frames (renderer.py measure_layout); this file
// compares them with one destination's areas. It warns. It never moves anything by itself.
//
// Platforms change their screens: update a profile here, give it a new version, and every check says which one it used.

export type Box = [left: number, top: number, right: number, bottom: number];
export const DESTINATIONS = ["instagram_organic", "instagram_paid", "facebook_organic", "facebook_paid"] as const;
export type Destination = (typeof DESTINATIONS)[number];
export type Severity = "strong" | "warning";

export interface Zone { id: string; label: string; box: Box }
export interface Profile {
  id: Destination; label: string; version: string; paid: boolean; severity: Severity;
  zones: Zone[];
  /** Said next to the preview, so nobody reads the drawing as a promise. */
  note: string;
  source: string;
}

const PAID_ZONES: Zone[] = [
  { id: "top", label: "the top 14%", box: [0, 0, 1, 0.14] },
  { id: "bottom", label: "the bottom 35%", box: [0, 0.65, 1, 1] },
  { id: "left", label: "the left edge", box: [0, 0, 0.06, 1] },
  { id: "right", label: "the right edge", box: [0.94, 0, 1, 1] },
];
// Drawn by hand to look like the app. Not published by Meta: phones, app versions and caption length change it.
const ORGANIC_ZONES: Zone[] = [
  { id: "top", label: "the bar at the top", box: [0, 0, 1, 0.07] },
  { id: "buttons", label: "the like, comment and share buttons", box: [0.86, 0.5, 1, 0.83] },
  { id: "bottom", label: "the name and caption at the bottom", box: [0, 0.83, 1, 1] },
];
const PAID_NOTE = "Meta's published advice for Reels ads: keep words and logos out of the top 14%, bottom 35% and 6% on each side. It isn't a promise the ad is approved. An ad with a disclaimer may need more room at the bottom. Check it in Ads Manager too.";
const ORGANIC_NOTE = "A drawing of the app's buttons and caption, not an official limit. Look at the reel on a phone before you trust it.";

const profile = (id: Destination, label: string, paid: boolean): Profile => ({
  id, label, paid, version: "2026-12-22", severity: paid ? "strong" : "warning",
  zones: paid ? PAID_ZONES : ORGANIC_ZONES, note: paid ? PAID_NOTE : ORGANIC_NOTE,
  source: paid ? "Meta Ads Guide, Reels video ads" : "Studio drawing of the app's screen",
});
export const PROFILES: Record<Destination, Profile> = {
  instagram_organic: profile("instagram_organic", "Instagram Reel", false),
  instagram_paid: profile("instagram_paid", "Instagram ad", true),
  facebook_organic: profile("facebook_organic", "Facebook Reel", false),
  facebook_paid: profile("facebook_paid", "Facebook ad", true),
};

/** The organic check a post starts with. TikTok and Shorts have none: Meta's numbers are not theirs. */
export const defaultDestination = (platform: string): Destination | null =>
  platform.startsWith("instagram") ? "instagram_organic" : platform.startsWith("facebook") ? "facebook_organic" : null;

export type ItemType = "caption" | "hook" | "signature" | "contact" | "logo";
export interface LayoutItem {
  id: string; type: ItemType; text: string; start: number; end: number; box: Box;
  /** [seconds, left, top, right, bottom] at each change; nulls while it isn't on screen. */
  track: [number, number | null, number | null, number | null, number | null][];
}
export interface ReelLayout {
  version: number; width: number; height: number; fps: number; duration: number; textPosition: "approved" | "safe"; items: LayoutItem[];
}
/** Something in the footage a person marked as important (a leak, a cracked shingle). */
export interface DetailMark { id: string; label: string; box: Box; start: number; end: number }

export interface Problem {
  itemId: string; type: ItemType | "detail"; text: string; severity: Severity;
  /** Zone ids it touches, or "detail" when words cover a marked detail. */
  zones: string[];
  from: number; to: number;
  message: string; move: string;
  /** How far it has to move, as a share of the screen: the review screen shows the biggest one of a group. */
  shift: number;
}

const NAMES: Record<ItemType | "detail", string> = {
  caption: "Subtitle", hook: "Opening hook", signature: "Brand line", contact: "Website and phone", logo: "Logo", detail: "Marked roof detail",
};
/** Boxes are read to half a pixel in 1080; anything smaller than this is rounding, not a real overlap. */
const EDGE = 0.001;
export const overlaps = (a: Box, b: Box) =>
  Math.min(a[2], b[2]) - Math.max(a[0], b[0]) > EDGE && Math.min(a[3], b[3]) - Math.max(a[1], b[1]) > EDGE;

type Step = { from: number; to: number; box: Box };
/** Where an item is over time. Every measured change counts, so something that slides out of the safe area is caught. */
export function steps(item: LayoutItem): Step[] {
  return item.track.flatMap(([t, l, top, r, b], i) =>
    l === null || top === null || r === null || b === null ? [] : [{ from: t, to: item.track[i + 1]?.[0] ?? Math.max(item.end, t), box: [l, top, r, b] as Box }]);
}

const pct = (n: number) => `${Math.max(1, Math.ceil(n * 100))}%`;
/** Plain words for the smallest move that clears the zones a box touches. */
function advice(boxes: Box[], zones: Zone[]): { move: string; shift: number } {
  let up = 0, down = 0, left = 0, right = 0;
  for (const box of boxes)
    for (const z of zones) {
      if (!overlaps(box, z.box)) continue;
      // Buttons sit in the middle of the right side: moving left clears them.
      if (z.box[0] > 0.5) left = Math.max(left, box[2] - z.box[0]);
      else if (z.box[2] < 0.5) right = Math.max(right, z.box[2] - box[0]);
      else if (z.box[1] > 0) up = Math.max(up, box[3] - z.box[1]);
      else down = Math.max(down, z.box[3] - box[1]);
    }
  const shift = Math.max(up, down, left, right);
  if ((up && down) || (left && right)) return { move: "It's too big for this area. Make it smaller.", shift: 1 };
  const parts = [up && `up ${pct(up)}`, down && `down ${pct(down)}`, left && `left ${pct(left)}`, right && `right ${pct(right)}`].filter(Boolean);
  return { move: `Move it ${parts.join(" and ")} of the screen.`, shift };
}

export function checkLayout(items: LayoutItem[], profile: Pick<Profile, "zones" | "severity">, marks: DetailMark[] = []): Problem[] {
  const out: Problem[] = [];
  const add = (id: string, type: Problem["type"], text: string, at: Step[]) => {
    const hits = at.map((s) => ({ ...s, zones: profile.zones.filter((z) => overlaps(s.box, z.box)) })).filter((s) => s.zones.length);
    if (!hits.length) return;
    const zones = profile.zones.filter((z) => hits.some((h) => h.zones.includes(z)));
    out.push({
      itemId: id, type, text, severity: profile.severity, zones: zones.map((z) => z.id),
      from: hits[0]!.from, to: Math.max(...hits.map((h) => h.to)),
      message: `${NAMES[type]} is under ${zones.map((z) => z.label).join(" and ")}.`,
      ...(type === "detail" ? { move: "Use a clip where it sits closer to the middle.", shift: 1 } : advice(hits.map((h) => h.box), zones)),
    });
  };
  for (const item of items) add(item.id, item.type, item.text, steps(item));
  for (const m of marks) {
    add(m.id, "detail", m.label, [{ from: m.start, to: m.end, box: m.box }]);
    for (const item of items) {
      const hits = steps(item).filter((s) => s.from < m.end && s.to > m.start && overlaps(s.box, m.box));
      if (hits.length) out.push({
        itemId: item.id, type: item.type, text: item.text, severity: "warning", zones: ["detail"],
        from: Math.max(m.start, hits[0]!.from), to: Math.min(m.end, hits.at(-1)!.to),
        message: `${NAMES[item.type]} covers "${m.label}".`, move: "Move the words, or use a clip where the detail is clear.", shift: 1,
      });
    }
  }
  return out.sort((a, b) => a.from - b.from);
}

/** What a person chose for one reel post. An OK and the marks belong to one exact video: a new video needs a new look. */
export interface ReelReview {
  destination?: Destination | null;
  /** Where the words go when this post's video is made. Missing = the Studio's setting. */
  textPosition?: "approved" | "safe";
  marks?: { mediaRef: string; items: DetailMark[] };
  override?: { mediaRef: string; destination: Destination; profileVersion: string; reason: string; by: string; at: string; problems: string[] } | null;
}
export const destinationOf = (post: { platform: string; reelReview?: ReelReview | null }): Destination | null =>
  post.reelReview?.destination ?? defaultDestination(post.platform);
export const marksOf = (post: { mediaRef: string | null; reelReview?: ReelReview | null }): DetailMark[] =>
  post.reelReview?.marks && post.reelReview.marks.mediaRef === post.mediaRef ? post.reelReview.marks.items : [];
/** The OK that still counts: same video, same destination, same version of the areas. */
export function overrideOf(post: { mediaRef: string | null; reelReview?: ReelReview | null }, destination: Destination | null) {
  const o = post.reelReview?.override;
  return o && destination && o.mediaRef === post.mediaRef && o.destination === destination && o.profileVersion === PROFILES[destination].version ? o : null;
}
