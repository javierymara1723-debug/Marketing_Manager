// Safe areas for vertical reels (George, Dec 22 2026): which parts of the frame each app covers with its own
// buttons and text, and whether a reel's words and logos stay out of them.
//
// Places are shares of the frame, (0,0) top left, so they hold at any export size. The video server measures
// where every word and logo is on every frame of the finished reel (renderer.py measure_reel); this file only
// compares those boxes with a destination. It warns. It never moves approved creative by itself, and it says
// nothing about how a reel will rank.
import type { Platform } from "./rules.ts";

export type SafeDestination = "instagram_organic" | "instagram_paid" | "facebook_organic" | "facebook_paid" | "tiktok_organic" | "youtube_organic";
export type ZoneName = "top" | "bottom" | "left" | "right" | "buttons";
export interface Zone { name: ZoneName; x0: number; y0: number; x1: number; y1: number }

export interface SafeProfile {
  id: SafeDestination;
  label: string;
  /** Paid rules ask for a fix or a person's OK before approval. The others are a preview that only warns. */
  paid: boolean;
  /** Change this whenever the numbers change: a check or an OK given under older numbers no longer counts. */
  version: string;
  /** The day the numbers were last compared with their source. */
  checkedOn: string;
  /** True when the app publishes these numbers itself. */
  official: boolean;
  source: string;
  sourceUrl: string;
  zones: Zone[];
}

const zones = (top: number, bottom: number, left: number, right: number, buttons?: { width: number; from: number }): Zone[] => [
  { name: "top", x0: 0, y0: 0, x1: 1, y1: top },
  { name: "bottom", x0: 0, y0: 1 - bottom, x1: 1, y1: 1 },
  { name: "left", x0: 0, y0: 0, x1: left, y1: 1 },
  { name: "right", x0: 1 - right, y0: 0, x1: 1, y1: 1 },
  ...(buttons ? [{ name: "buttons" as const, x0: 1 - buttons.width, y0: buttons.from, x1: 1, y1: 1 - bottom }] : []),
];

const META_AD = {
  paid: true, version: "meta-ads-2026-12", checkedOn: "2026-12-23", official: true, zones: zones(0.14, 0.35, 0.06, 0.06),
  sourceUrl: "https://www.facebook.com/business/ads-guide/update/video/instagram-reels",
};
/** Meta publishes no numbers for regular reels: measured by Krumzi on the Reels screen in Meta's own product pictures. */
const META_ORGANIC = {
  paid: false, version: "meta-organic-2026-12", checkedOn: "2026-12-23", official: false,
  zones: zones(220 / 1920, 320 / 1920, 65 / 1080, 65 / 1080, { width: 200 / 1080, from: 1040 / 1920 }),
  sourceUrl: "https://www.krumzi.com/tools/safe-zone-checker/instagram-reels",
};

/** Every destination's numbers live here and nowhere else. Check the sources again before relying on an old date. */
export const SAFE_PROFILES: Record<SafeDestination, SafeProfile> = {
  instagram_organic: { id: "instagram_organic", label: "Instagram reel", ...META_ORGANIC, source: "An estimate measured on the Instagram app. Instagram doesn't publish numbers for regular reels." },
  instagram_paid: { id: "instagram_paid", label: "Instagram ad", ...META_AD, source: "Meta's advice for Reels ads: 14% at the top, 35% at the bottom and 6% on each side." },
  facebook_organic: { id: "facebook_organic", label: "Facebook reel", ...META_ORGANIC, source: "An estimate that uses the Instagram measurements. Facebook doesn't publish numbers for regular reels." },
  facebook_paid: { id: "facebook_paid", label: "Facebook ad", ...META_AD, source: "Meta's advice for Reels ads: 14% at the top, 35% at the bottom and 6% on each side." },
  tiktok_organic: {
    id: "tiktok_organic", label: "TikTok", paid: false, version: "tiktok-2026-11", checkedOn: "2026-12-23", official: false,
    zones: zones(240 / 1920, 660 / 1920, 120 / 1080, 120 / 1080, { width: 180 / 1080, from: 840 / 1920 }),
    source: "An estimate, measured by ManyPixels on TikTok's own ad template in November 2026. It is stricter than a regular TikTok.",
    sourceUrl: "https://www.manypixels.co/blog/social-media-design/tiktok-ad-specs",
  },
  youtube_organic: {
    id: "youtube_organic", label: "YouTube Short", paid: false, version: "youtube-2026-12", checkedOn: "2026-12-23", official: false,
    zones: zones(288 / 1920, 422 / 1920, 65 / 1080, 130 / 1080),
    source: "An estimate from AdManage. We could not confirm it with Google's own numbers.",
    sourceUrl: "https://admanage.ai/youtube-shorts-safe-zone",
  },
};
export const SAFE_DESTINATIONS = Object.keys(SAFE_PROFILES) as [SafeDestination, ...SafeDestination[]];

/** Where a post's reel plays when nobody chose anything else. Null for places this check does not cover (stories, photos). */
export const defaultDestination = (platform: Platform): SafeDestination | null =>
  (({ instagram_reel: "instagram_organic", facebook_reel: "facebook_organic", tiktok_video: "tiktok_organic", youtube_short: "youtube_organic" }) as Partial<Record<Platform, SafeDestination>>)[platform] ?? null;
/** The destinations offered for a post: its own app, and that app's ads. */
export function destinationsFor(platform: Platform): SafeDestination[] {
  const own = defaultDestination(platform);
  return !own ? [] : own.startsWith("instagram") || own.startsWith("facebook") ? [own, own.replace("organic", "paid") as SafeDestination] : [own];
}

// ------------------------------------------------------------------ what the video server measured

export type ReelGroup = "captions" | "hook" | "logo" | "end";
export const REEL_GROUPS = ["captions", "hook", "logo", "end"] as const;
/** How far a group sits from its first, Dec 3 spot (shares of the frame), and its size (1 = as designed). */
export interface GroupMove { dx: number; dy: number; scale: number }
export type ReelLayout = Partial<Record<ReelGroup, GroupMove>>;
/** One stretch of frames with the item in one place: from, to (seconds), left, top, right, bottom (shares of the frame). */
export type Run = [number, number, number, number, number, number];
export interface LayoutItem {
  element: "intro" | "hook" | "caption" | "logo" | "end_logo" | "contact" | "signoff";
  group: ReelGroup; text: string; start: number; end: number; runs: Run[];
}
export interface MeasuredLayout {
  version: number; width: number; height: number; fps: number; duration: number;
  groups: Record<ReelGroup, GroupMove & { anchor: [number, number] }>;
  items: LayoutItem[];
}

const COVERED: Record<Exclude<LayoutItem["element"], "caption">, string> = {
  intro: "The intro line is", hook: "The opening words are", logo: "The corner logo is",
  end_logo: "The big closing logo is", contact: "The website and phone number are", signoff: "The sign-off is",
};
export const GROUP_NAME: Record<ReelGroup, string> = { captions: "Subtitles and intro line", hook: "Opening words", logo: "Corner logo", end: "Closing card" };
const ZONE_NAME: Record<ZoneName, string> = {
  top: "too close to the top", bottom: "under the name and caption at the bottom", left: "too close to the left edge", right: "too close to the right edge",
  buttons: "under the buttons on the right",
};

/** Where every new reel puts its words and logos (George, Dec 23, 2026, from a sample he watched): clear of what Instagram
 *  and Facebook cover, as a regular reel and as an ad. Subtitles sit mid-screen, above the buttons. Changing it changes what gets posted. */
export const REEL_LAYOUT: Required<ReelLayout> = {
  captions: { dx: 0, dy: -0.176, scale: 0.97 },
  hook: { dx: 0, dy: 0.109, scale: 0.96 },
  logo: { dx: -0.0866, dy: 0.0755, scale: 1 },
  end: { dx: 0, dy: -0.067, scale: 1 },
};

// ------------------------------------------------------------------ the check

export interface SafeFinding {
  element: LayoutItem["element"]; group: ReelGroup; zone: ZoneName;
  severity: "strong" | "warning";
  /** When it is covered, in seconds. Touching stretches are joined. */
  times: [number, number][];
  /** How far it goes in at its worst, as a share of the frame. */
  by: number;
  /** What it says at the first covered moment. */
  text: string;
  message: string;
}

/** Half a pixel of rounding is not an overlap. */
const EDGE = 0.0005;
const clock = (t: number) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, "0")}`;

/** Every item that goes under something, over its whole time on screen, not only where it starts or stops. */
export function checkLayout(items: LayoutItem[], profile: SafeProfile): SafeFinding[] {
  const found = new Map<string, SafeFinding & { count: Set<LayoutItem> }>();
  for (const item of [...items].sort((a, b) => a.start - b.start))
    for (const [from, to, x0, y0, x1, y1] of item.runs)
      for (const z of profile.zones) {
        const across = Math.min(x1, z.x1) - Math.max(x0, z.x0), down = Math.min(y1, z.y1) - Math.max(y0, z.y0);
        if (across <= EDGE || down <= EDGE) continue;
        const by = z.name === "top" || z.name === "bottom" ? down : across;
        const key = `${item.element}|${z.name}`;
        let f = found.get(key);
        if (!f) found.set(key, (f = { element: item.element, group: item.group, zone: z.name, severity: profile.paid ? "strong" : "warning", times: [], by: 0, text: item.text, message: "", count: new Set() }));
        const last = f.times.at(-1);
        if (last && from <= last[1] + 0.05) last[1] = Math.max(last[1], to);
        else f.times.push([from, to]);
        f.by = Math.max(f.by, by);
        f.count.add(item);
      }
  return [...found.values()].map(({ count, ...f }) => {
    const of = items.filter((i) => i.element === f.element).length;
    const which = f.element === "caption" ? `${count.size} of ${of} subtitles are` : COVERED[f.element];
    return { ...f, by: Math.round(f.by * 1000) / 1000, message: `${which} ${ZONE_NAME[f.zone]} at ${clock(f.times[0]![0])}${f.element === "caption" ? ` ("${f.text}")` : ""}.` };
  });
}

// ------------------------------------------------------------------ moving things

const STILL: GroupMove = { dx: 0, dy: 0, scale: 1 };
const round4 = (n: number) => Math.round(n * 10_000) / 10_000;

/** The same items with their groups moved to another layout, for trying a move before the reel is made again. */
export function moveItems(m: MeasuredLayout, layout: ReelLayout): LayoutItem[] {
  return m.items.map((item) => {
    const now = m.groups[item.group], to = layout[item.group] ?? STILL, [ax, ay] = now.anchor;
    const place = (v: number, a: number, d0: number, d1: number) => round4(a + ((v - d0 - a) / now.scale) * to.scale + d1);
    return {
      ...item,
      runs: item.runs.map(([a, b, x0, y0, x1, y1]): Run => [a, b,
        place(x0, ax, now.dx, to.dx), place(y0, ay, now.dy, to.dy), place(x1, ax, now.dx, to.dx), place(y1, ay, now.dy, to.dy)]),
    };
  });
}

export const layoutOf = (m: MeasuredLayout): ReelLayout =>
  Object.fromEntries(REEL_GROUPS.map((g) => [g, { dx: m.groups[g].dx, dy: m.groups[g].dy, scale: m.groups[g].scale }]));

type Box = { x0: number; y0: number; x1: number; y1: number };
const around = (runs: Run[]): Box => ({
  x0: Math.min(...runs.map((r) => r[2])), y0: Math.min(...runs.map((r) => r[3])),
  x1: Math.max(...runs.map((r) => r[4])), y1: Math.max(...runs.map((r) => r[5])),
});
/** Room left at the edges so a rounded pixel never lands on the line. */
const GAP = 0.003;

/** The smallest move that takes each covered group out of the way. The corner logo goes first; the opening words sit below it. */
export function suggestLayout(m: MeasuredLayout, profile: SafeProfile): ReelLayout {
  const layout = layoutOf(m);
  const edge = (n: ZoneName) => profile.zones.find((z) => z.name === n)!;
  const area: Box = { x0: edge("left").x1 + GAP, y0: edge("top").y1 + GAP, x1: edge("right").x0 - GAP, y1: edge("bottom").y0 - GAP };
  const buttons = profile.zones.find((z) => z.name === "buttons");
  const covered = new Set(checkLayout(m.items, profile).map((f) => f.group));
  const runsOf = (g: ReelGroup) => moveItems(m, layout).filter((i) => i.group === g).flatMap((i) => i.runs);
  const move = (g: ReelGroup, room: Box) => {
    let box = around(runsOf(g));
    const fit = Math.min(1, (room.x1 - room.x0) / (box.x1 - box.x0), (room.y1 - room.y0) / (box.y1 - box.y0));
    if (fit < 1) {
      layout[g] = { ...layout[g]!, scale: Math.max(0.5, Math.floor(layout[g]!.scale * fit * 1000) / 1000) };
      box = around(runsOf(g));
    }
    const shift = (a: number, b: number, lo: number, hi: number) => (a < lo ? lo - a : b > hi ? hi - b : 0);
    const { dx, dy, scale } = layout[g]!;
    layout[g] = { dx: round4(dx + shift(box.x0, box.x1, room.x0, room.x1)), dy: round4(dy + shift(box.y0, box.y1, room.y0, room.y1)), scale };
  };
  for (const g of ["logo", "hook", "captions", "end"] as const) {
    if (!m.items.some((i) => i.group === g)) continue;
    if (covered.has(g)) {
      move(g, area);
      // Still beside the buttons: go up to where the full width is free.
      if (buttons && runsOf(g).some((r) => r[4] > buttons.x0 && r[5] > buttons.y0)) move(g, { ...area, y1: buttons.y0 - GAP });
    }
    if (g === "hook") {
      const logo = runsOf("logo"), hook = runsOf("hook");
      const clash = logo.some((l) => hook.some((h) => l[0] < h[1] && h[0] < l[1] && l[2] < h[4] && h[2] < l[4] && l[3] < h[5] && h[3] < l[5]));
      if (clash && covered.has("logo")) move("hook", { ...area, y0: around(logo).y1 + 0.01 });
    }
  }
  return layout;
}

// ------------------------------------------------------------------ the draft's review record

export interface SafeAreaReview {
  destination: SafeDestination;
  /** Numbers the check used (SafeProfile.version). */
  profileVersion: string;
  /** The video that was checked. */
  mediaRef: string;
  /** "not_checked": the video server could not measure this reel, so nothing is claimed about it. */
  state: "clear" | "warnings" | "not_checked";
  findings: SafeFinding[];
  checkedAt: string;
  /** A person looked and kept it this way on purpose. Counts only for the same video, destination and numbers. */
  override: { by: string; at: string; reason: string } | null;
}

export function reviewOf(m: MeasuredLayout | null, destination: SafeDestination, mediaRef: string, at: string, before?: SafeAreaReview | null): SafeAreaReview {
  const profile = SAFE_PROFILES[destination];
  const findings = m ? checkLayout(m.items, profile) : [];
  const same = before?.destination === destination && before.mediaRef === mediaRef && before.profileVersion === profile.version;
  return {
    destination, profileVersion: profile.version, mediaRef, findings, checkedAt: at,
    state: !m ? "not_checked" : findings.length ? "warnings" : "clear",
    override: same ? before.override : null,
  };
}

/** An ad with something covered (or that could not be checked) needs a fix or a person's OK. Regular reels are only warned about. */
export const needsSafeAreaOk = (r: SafeAreaReview | null | undefined) => !!r && SAFE_PROFILES[r.destination].paid && r.state !== "clear" && !r.override;
export const SAFE_AREA_HOLD = "This reel is set to run as an ad and its safe-area check isn't clear. On the Check it step, move the words or say why it's fine.";
