// Builds reels in the approved Marva style (George, Dec 3 2026; rules in reels/marva-reel-edit-rules.md):
// "¡Qué dice mi gente!" intro WAV, voiceover with lit word captions, Drive music on the beat,
// snap zooms and slow-mo, logo bug, "¡Puro 956!" outro with the big logo and contact lines.
// Claude writes the script; vidIQ voices and times it; the video server renders it.
import { z } from "zod";
import type { Language } from "../domain/rules.ts";
import { checkBody, isBlocking } from "../domain/rules.ts";
import { applySpanishGlossary, SPANISH_GLOSSARY } from "../domain/glossary.ts";
import type { MediaItem } from "../domain/types.ts";
import type { MarvaReelPlan, SourceInfo } from "../integrations/renderer.ts";
import type { Word } from "../integrations/vidiq.ts";

/** Fixed Drive files (REQUIRED intro/outro masters folder, logo, MusicForSocial). */
export const KIT_FILES = {
  intro: "1Dtrp4cmUPYEY3vJuHusbX0fiE_VpKHB-",
  outro: "1RmqFcv32ayqyFkv4t7ghvHS6CM2F-FjS",
  logo: "1T2yAEhk2eyoCz5-ZAUGQkXYSyuECDoIn",
  musicFolder: "1FP3ufS68emepQMCtV1ckgwBDQyXaIn_w",
} as const;

export const KIT_KEY = "reel_kit";
export const USAGE_KEY = "clip_usage";
export const MUSIC_KEY = "music_usage";
export const VOICE_KEY = "reel_voices";
/** Longest hold: English sections wait 90 days. */
export const REUSE_DAYS = 90;
/** Days before a section can come back in the same language. George, Dec 6: Spanish may reuse after 14 days. */
export const reuseDays = (language: Language) => (language === "es" ? 14 : REUSE_DAYS);
const DAY = 86_400_000;

type Src = { driveId: string; sourceId: string; seconds: number };
type Track = Src & { name: string; beatPeriod: number; beatPhase: number };
export interface Kit { intro: Src; outro: Src; logo: Src; music: Record<string, Track> }

/** A section of a Drive video used in a reel, kept so it isn't reused in the same language for 90 days. */
export interface ClipUse {
  driveId: string; language: Language; start: number; end: number; at: string;
  /** The reel that used it. Pending until its post is approved: a reel nobody approves frees its footage. */
  job?: string; pending?: boolean;
}
/** How long an unapproved reel holds its footage, so two drafts made the same day don't share shots. */
const PENDING_DAYS = 2;

export interface ReelDeps {
  drive: { download(fileId: string): Promise<Buffer>; listAudio(folderId: string): Promise<{ id: string; name: string }[]> };
  renderer: { upload(bytes: Buffer): Promise<SourceInfo>; submit(plan: MarvaReelPlan): Promise<string> };
  voice: { speak(script: string, language: Language): Promise<{ audioUrl: string; seconds: number; words: Word[] }> };
  writer: { script(input: ScriptRequest): Promise<Script> };
  settings: { get(key: string): Promise<unknown>; set(key: string, value: unknown): Promise<void> };
  fetch?: typeof fetch;
  now?: () => Date;
}

// ------------------------------------------------------------------ script

export const ScriptSchema = z.object({
  hook: z.string().describe("Big on-screen hook, ALL CAPS, 2 lines separated by \\n, each line at most 20 characters."),
  script: z.string().describe("The voiceover, 4 to 5 short spoken sentences, 40 to 55 words, ending with the call to action."),
});
export type Script = z.infer<typeof ScriptSchema>;
export interface ScriptRequest { language: Language; facts: string[]; caption: string; hook: string; guide: string }

export const SCRIPT_SYSTEM = `You write 15 to 20 second voiceovers for Marva Roofing reels (Rio Grande Valley, Texas). A real crew-member voice reads them over job footage.
Structure: line 1 is a hook built on the caption's main point (vary it: a question, a surprising fact, a common mistake, or what the viewer is watching), 2 to 3 lines explain what the crew does and why it matters, then one line on what the homeowner should ask their roofer, then the call to action, exactly: "Comment ROOF for a free inspection." (English) or "Comenta TECHO para una inspección gratis." (Spanish).
Plain spoken words only: no hashtags, emoji, phone numbers, websites, brand sign-off or stage directions. Spanish is natural Valley Spanish with "tú", written fresh, not translated.
Describe only what the footage shows. Never name insurance companies, never promise insurance pays, never say Marva files or handles claims or covers deductibles.
${SPANISH_GLOSSARY}`;

export function scriptPrompt(r: ScriptRequest): string {
  return [
    r.guide.trim() ? `Marva's writing rules (the rules above win on conflict):\n${r.guide.trim()}` : "",
    `Language: ${r.language === "en" ? "English" : "Spanish"}.`,
    "What the footage shows (use only these facts):",
    ...r.facts.map((f, i) => `${i + 1}. ${f}`),
    r.caption ? `The post caption. Its main point is the reel's main point, so the voice doesn't just walk through install steps: """${r.caption}"""` : "",
    r.hook ? `On-screen hook idea: """${r.hook}"""` : "",
  ].filter(Boolean).join("\n");
}

const CTA = { en: /comment roof/i, es: /comenta techo/i };

/** Asks for a script and checks it like any post; one retry with the problems listed. */
export async function writeScript(writer: ReelDeps["writer"], req: ScriptRequest): Promise<Script> {
  let last = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    let s = await writer.script(attempt ? { ...req, caption: `${req.caption}\nFix these problems in the last try: ${last}` } : req);
    if (req.language === "es") s = { hook: applySpanishGlossary(s.hook), script: applySpanishGlossary(s.script) };
    const problems = checkBody(s.script, req.language).filter((v) => v.severity === "block").map((v) => v.message);
    if (!CTA[req.language].test(s.script)) problems.push(`End with the exact call to action for ${req.language}.`);
    const words = s.script.trim().split(/\s+/).length;
    if (words < 25 || words > 70) problems.push(`Use 40 to 55 words (got ${words}).`);
    if (!problems.length && !isBlocking(checkBody(s.hook, req.language))) return { hook: cleanHook(s.hook), script: s.script.trim() };
    last = problems.join(" ");
  }
  throw new Error(`The reel script broke a rule: ${last}`);
}

export const cleanHook = (h: string) =>
  h.replace(/\\n/g, "\n").split("\n").map((l) => l.replace(/[{}\\]/g, "").trim().toUpperCase()).filter(Boolean).slice(0, 3)
    .map((l) => (l.length > 30 ? l.slice(0, 30).replace(/\s+\S*$/, "") : l)).join("\n");

// ------------------------------------------------------------------ timing

/** Cuts on word starts about every 2 s: at a sentence or comma break after 1 s, anywhere after 2 s; nothing in the last second. */
export function planCuts(words: Word[], voiceSeconds: number, maxBody = 17): number[] {
  const cuts: number[] = [];
  let last = 0;
  for (let i = 1; i < words.length; i++) {
    const t = words[i]![0];
    if (t <= 0.5 || t >= voiceSeconds - 1.0) continue;
    const sentence = /[.!?,;:]$/.test(words[i - 1]![2]);
    const gap = t - last;
    if ((sentence && gap >= 1.0) || gap >= 2.0) {
      cuts.push(Math.round(t * 1000) / 1000);
      last = t;
    }
  }
  return cuts.slice(0, maxBody - 1);
}

// ------------------------------------------------------------------ shots

// The approved cut's rhythm: punches with a white flash between steadier push-ins and slow-mo pans.
const BODY_STYLE: [MarvaReelPlan["shots"][number]["motion"], 0.5 | 1, boolean][] = [
  ["pushin", 1, false], ["pushin", 0.5, false], ["punch", 1, true], ["punchin", 1, false],
  ["pushin", 0.5, false], ["panleft", 0.5, false], ["punch", 1, true], ["pushin", 1, false], ["panright", 0.5, false],
];

/** Photos a reel may be made of when there's no video (each is shown more than once). */
export const PHOTO_REEL_MIN = 3;
const PHOTO_MOTIONS: MarvaReelPlan["shots"][number]["motion"][] = ["pushin", "panleft", "pullout", "panright", "punchin"];

const overlaps = (a: number, b: number, c: number, d: number) => a < d && c < b;

/** True when two reels show the same clips in the same order from (almost) the same spots: one would look like a copy of the other. */
/** A reel made this recently is still being finished: it holds its footage even before a post points at it. */
const RECENT_MS = 30 * 60e3;

export function sameMix(a: ClipUse[], b: ClipUse[]): boolean {
  const seq = (x: ClipUse[]) => x.filter((u) => u.end > u.start);
  const [p, q] = [seq(a), seq(b)];
  const n = Math.min(p.length, q.length);
  if (!n) return false;
  // Same opening shot (same clip, nearly the same spot): the two reels start on the same frame.
  if (p[0]!.driveId === q[0]!.driveId && Math.abs(p[0]!.start - q[0]!.start) < 3) return true;
  let same = 0;
  for (let i = 0; i < n; i++) if (p[i]!.driveId === q[i]!.driveId && Math.abs(p[i]!.start - q[i]!.start) < 1) same++;
  return same >= Math.ceil(n / 2);
}

/** The other language's most recent reel of these clips, in shot order. */
export function twinOf(usage: ClipUse[], media: MediaItem[], language: Language, now: Date): ClipUse[] {
  const ids = new Set(media.map((m) => m.driveFileId));
  const theirs = usage.filter((u) => u.language !== language && ids.has(u.driveId) && Date.parse(u.at) >= now.getTime() - 3 * DAY);
  const last = theirs.reduce<ClipUse | null>((x, u) => (!x || u.at > x.at ? u : x), null);
  return last ? theirs.filter((u) => (u.job ?? "") === (last.job ?? "") && u.at === last.at) : [];
}
const LANG_NAME: Record<string, string> = { en: "English", es: "Spanish" };

/** A reel that ran out of unused footage. `detail` is for the log: what each clip has left. */
export class FootageError extends Error {
  detail: string;
  constructor(message: string, detail: string) {
    super(message);
    this.detail = detail;
  }
}

/** Seconds of each video this language hasn't used recently (or that a live draft holds), for messages and the log. */
export function footageLeft(media: MediaItem[], language: Language, usage: ClipUse[], now: Date) {
  const cutoff = now.getTime() - reuseDays(language) * DAY;
  const taken = usage.filter((u) => u.language === language && Date.parse(u.at) >= cutoff);
  const videos = media.filter((m) => m.sourceId && m.kind === "video");
  const rows = videos.map((v) => {
    const mine = taken.filter((u) => u.driveId === v.driveFileId && u.end > u.start);
    // Merge the used sections, then count what's left of the clip.
    const spans = mine.map((u) => [u.start, u.end] as [number, number]).sort((a, b) => a[0] - b[0]);
    let used = 0, at = -1, end = -1;
    for (const [a, b] of spans) {
      if (a > end) { if (end > at) used += end - at; at = a; end = b; } else end = Math.max(end, b);
    }
    if (end > at) used += end - at;
    const dur = v.duration ?? 0;
    return {
      name: v.name, seconds: dur, left: Math.max(0, Math.round((dur - Math.min(dur, used)) * 10) / 10),
      approved: mine.filter((u) => !u.pending).length, drafts: [...new Set(mine.filter((u) => u.pending).map((u) => u.job))].length,
    };
  });
  const photos = media.filter((m) => m.sourceId && m.kind === "photo").length;
  const left = Math.round(rows.reduce((n, r) => n + r.left, 0));
  const detail = `${language}: ${rows.map((r) => `"${r.name}" ${r.seconds}s, ${r.left}s left (${r.approved} approved sections, ${r.drafts} drafts)`).join("; ") || "no videos"}; ${photos} photos`;
  return { left, rows, photos, detail };
}

/**
 * Picks a fresh section of footage for each shot. Videos first, round robin; a section used in this
 * reel, or in this language within reuseDays (90 English, 14 Spanish), is never used again. Photos fill in, each once.
 */
export function pickShots(
  media: MediaItem[], needs: { seconds: number; motion: MarvaReelPlan["shots"][number]["motion"]; speed: 0.5 | 1; flash: boolean }[],
  language: Language, usage: ClipUse[], now: Date, twin: ClipUse[] = [],
): { shots: MarvaReelPlan["shots"]; used: ClipUse[] } {
  const cutoff = now.getTime() - reuseDays(language) * DAY;
  const taken = usage.filter((u) => u.language === language && Date.parse(u.at) >= cutoff);
  let videos = media.filter((m) => m.sourceId && m.kind === "video" && (m.duration ?? 0) >= 1.5);
  // The other language's reel of the same clips (George, Dec 7: same files are fine, never the same mix):
  // walk the clips in the opposite order and stay off its sections while fresh footage allows.
  if (twin.length) {
    const order = [...new Set(twin.map((u) => u.driveId))].reverse();
    const rank = (v: MediaItem) => { const i = order.indexOf(v.driveFileId); return i < 0 ? order.length : i; };
    videos = [...videos].sort((a, b) => rank(a) - rank(b));
  }
  const photos = media.filter((m) => m.sourceId && m.kind === "photo");
  const used: ClipUse[] = [];
  const shots: MarvaReelPlan["shots"] = [];
  let turn = 0;
  for (const need of needs) {
    const len = need.seconds * need.speed + 0.4;
    let pick: MarvaReelPlan["shots"][number] | null = null;
    // Fresh sections first. Spanish (George, Dec 6: "reuse footage but not exact frame sequence") may then
    // take a section that overlaps an earlier reel's by at most half, so no shot repeats the same run of frames.
    // Within one reel sections never overlap.
    const tiers: [number, boolean][] = language === "es" ? [[0, true], [0, false], [0.5, true], [0.5, false]] : [[0, true], [0, false]];
    for (const [share, apart] of twin.length ? tiers : tiers.filter(([, a]) => !a)) {
      for (let k = 0; k < videos.length && !pick; k++) {
        const v = videos[(turn + k) % videos.length]!;
        const before = [...taken, ...(apart ? twin : [])].filter((u) => u.driveId === v.driveFileId);
        const mine = used.filter((u) => u.driveId === v.driveFileId);
        for (let i = 0, step = share ? 0.05 : 0.25, start = 0.2; start + len <= v.duration! - 0.1; i++, start = Math.round((0.2 + i * step) * 1000) / 1000) {
          const end = start + len;
          if (mine.some((u) => overlaps(start, end, u.start, u.end))) continue;
          if (before.some((u) => Math.min(end, u.end) - Math.max(start, u.start) > share * len + 0.01)) continue;
          pick = { sourceId: v.sourceId!, start: Math.round(start * 1000) / 1000, speed: need.speed, motion: need.motion, flash: need.flash };
          used.push({ driveId: v.driveFileId, language, start: pick.start, end: Math.round(end * 1000) / 1000, at: now.toISOString() });
          turn = (turn + k + 1) % videos.length;
          break;
        }
      }
      if (pick) break;
    }
    if (!pick) {
      // Photos fill in after video, each once. A reel made only of photos (the Instagram showcase,
      // George Dec 9) may show each again, never twice in a row and with another motion each time.
      const times = (ph: MediaItem) => used.filter((u) => u.driveId === ph.driveFileId).length;
      const last = shots.at(-1)?.sourceId;
      const again = photos.length >= PHOTO_REEL_MIN && !videos.length
        ? [...photos].filter((ph) => ph.sourceId !== last).sort((a, b) => times(a) - times(b))[0]
        : undefined;
      const p = photos.find((ph) => !used.some((u) => u.driveId === ph.driveFileId)) ?? again;
      if (!p) {
        const need = Math.round(needs.reduce((n, x) => n + x.seconds * x.speed + 0.4, 0));
        const f = footageLeft(media, language, usage, now);
        const lang = LANG_NAME[language] ?? language;
        throw new FootageError(
          `Not enough fresh footage for the ${lang} reel. These clips have about ${f.left} s that ${lang} reels haven't used in the last ${reuseDays(language)} days; this reel needs about ${need} s. Press Back and add 1 or 2 more videos.`,
          `needs ${need}s in ${needs.length} shots; ${f.detail}`,
        );
      }
      const before = shots.filter((x) => x.sourceId === p.sourceId).map((x) => x.motion);
      const want = need.motion === "punch" ? "punchin" : need.motion;
      const motion = before.includes(want) ? PHOTO_MOTIONS.find((m) => !before.includes(m)) ?? want : want;
      pick = { sourceId: p.sourceId!, start: 0, speed: need.speed, motion, flash: need.flash };
      used.push({ driveId: p.driveFileId, language, start: 0, end: 0, at: now.toISOString() });
    }
    shots.push(pick);
  }
  if (twin.length && sameMix(used, twin))
    throw new Error("This reel would use the same clips in the same order as its other-language version. Press Back and add 1 or 2 more videos.");
  return { shots, used };
}

// ------------------------------------------------------------------ kit

export class ReelMaker {
  private d: ReelDeps;
  constructor(deps: ReelDeps) {
    this.d = deps;
  }
  private now() {
    return this.d.now?.() ?? new Date();
  }

  private async upload(driveId: string): Promise<SourceInfo> {
    return this.d.renderer.upload(await this.d.drive.download(driveId));
  }

  /** Intro, outro and logo on the video server (uploaded once, then remembered). */
  async kit(): Promise<Kit> {
    const kit = ((await this.d.settings.get(KIT_KEY)) ?? {}) as Partial<Kit>;
    let changed = false;
    for (const k of ["intro", "outro", "logo"] as const)
      if (kit[k]?.driveId !== KIT_FILES[k]) {
        const s = await this.upload(KIT_FILES[k]);
        if (k !== "logo" && !s.isAudio) throw new Error(`The ${k} file is not audio.`);
        kit[k] = { driveId: KIT_FILES[k], sourceId: s.sourceId, seconds: s.duration };
        changed = true;
      }
    kit.music ??= {};
    if (changed) await this.d.settings.set(KIT_KEY, kit);
    return kit as Kit;
  }

  /** The Drive track used longest ago (never used first), uploaded and beat-measured on first use. */
  async music(kit: Kit): Promise<Track> {
    const tracks = await this.d.drive.listAudio(KIT_FILES.musicFolder);
    if (!tracks.length) throw new Error("No music found in the MusicForSocial folder.");
    const last = ((await this.d.settings.get(MUSIC_KEY)) ?? {}) as Record<string, string>;
    const pick = [...tracks].sort((a, b) => (last[a.id] ?? "").localeCompare(last[b.id] ?? "") || a.name.localeCompare(b.name))[0]!;
    let t = kit.music[pick.id];
    if (!t) {
      const s = await this.upload(pick.id);
      t = { driveId: pick.id, name: pick.name, sourceId: s.sourceId, seconds: s.duration, beatPeriod: s.beatPeriod ?? 0.5, beatPhase: s.beatPhase ?? 0 };
      kit.music[pick.id] = t;
      await this.d.settings.set(KIT_KEY, kit);
    }
    await this.d.settings.set(MUSIC_KEY, { ...last, [pick.id]: this.now().toISOString() });
    return t;
  }

  /** Script, voice, music and shots -> a render job on the video server. Returns the job id. */
  async make(input: { media: MediaItem[]; language: Language; caption: string; hook: string; guide: string; liveJobs?: Set<string> }): Promise<string> {
    const { media, language } = input;
    const facts = media.map((m) => m.description).filter((x): x is string => !!x);
    if (!media.some((m) => m.sourceId)) throw new Error("No usable clips for this reel.");
    const kit = await this.kit();
    // The voiceover is the paid step: keep it, so a later failure retries without paying again.
    // Keyed by the words, not the clips: swapping in more footage after a failure reuses the paid voice.
    const cacheKey = `${language}|${input.caption}|${input.hook}`;
    const all = await this.liveUsage();
    // A reel no post uses any more (its text was changed, so it was made again) doesn't hold footage.
    const usage = input.liveJobs ? all.filter((u) => !u.pending || !u.job || input.liveJobs!.has(u.job)) : all;
    const voices = ((await this.d.settings.get(VOICE_KEY)) ?? {}) as Record<string, { script: Script; sourceId: string; seconds: number; words: Word[] }>;
    let saved = voices[cacheKey];
    if (!saved) {
      const script = await writeScript(this.d.writer, { language, facts, caption: input.caption, hook: input.hook, guide: input.guide });
      // Check there is enough fresh footage before paying for the voice (about 2.6 words a second, a shot every 2 s).
      const est = script.script.split(/\s+/).length / 2.6;
      const rough = Array.from({ length: Math.ceil(est / 2) + 2 }, () => ({ seconds: 2.3, motion: "pushin" as const, speed: 1 as const, flash: false }));
      pickShots(media, rough, language, usage, this.now(), twinOf(usage, media, language, this.now()));
      const vo = await this.d.voice.speak(script.script, language);
      const up = await this.d.renderer.upload(await this.download(vo.audioUrl));
      saved = { script, sourceId: up.sourceId, seconds: up.duration, words: vo.words };
      const keep = Object.entries(voices).slice(-50);
      await this.d.settings.set(VOICE_KEY, Object.fromEntries([...keep, [cacheKey, saved]]));
    }
    const script = saved.script;
    const words = saved.words;
    const voice = { sourceId: saved.sourceId, duration: saved.seconds };
    const cuts = planCuts(words, voice.duration);
    const music = await this.music(kit);

    // Shot lengths on the reel clock (renderer.reel_timeline), with room for beat snapping.
    const voAt = kit.intro.seconds + 0.12;
    const bounds = [voAt - 0.12, ...cuts.map((c) => voAt + c), voAt + voice.duration + 0.25];
    const needs = [
      // No white flash on the first shot: frame one is what a feed shows before anyone taps (TikTok covers were blank white).
      { seconds: kit.intro.seconds + 0.25, motion: "punch" as const, speed: 1 as const, flash: false },
      ...bounds.slice(1).map((b, i) => {
        const [motion, speed, flash] = BODY_STYLE[(i + (language === "es" ? 4 : 0)) % BODY_STYLE.length]!;
        return { seconds: b - bounds[i]! + 0.25, motion, speed, flash };
      }),
      { seconds: kit.outro.seconds + 0.1, motion: "pullout" as const, speed: 0.5 as const, flash: true },
    ];
    // English and Spanish reels of one post are made side by side: pick and record footage one reel at a time,
    // so each sees the other's shots and never repeats its mix.
    const release = await this.lock();
    try {
    const fresh = await this.liveUsage();
    // The live-reel list was taken before this reel waited its turn: the other language's reel made in the last
    // few minutes (this same post, made side by side) always counts, or its mix would be repeated.
    // (Same-language remakes still free their footage.)
    const recent = this.now().getTime() - RECENT_MS;
    const usage = input.liveJobs
      ? fresh.filter((u) => !u.pending || !u.job || input.liveJobs!.has(u.job) || (u.language !== language && Date.parse(u.at) >= recent))
      : fresh;
    const twin = twinOf(usage, media, language, this.now());
    const { shots, used } = pickShots(media, needs, language, usage, this.now(), twin);
    const plan: MarvaReelPlan = {
      kind: "marva_reel",
      introSourceId: kit.intro.sourceId, outroSourceId: kit.outro.sourceId, logoSourceId: kit.logo.sourceId,
      voiceSourceId: voice.sourceId, musicSourceId: music.sourceId,
      beatPeriod: Math.min(1.5, Math.max(0.25, music.beatPeriod)), musicPhase: Math.max(0, music.beatPhase), musicVolume: 0.2,
      shots, cuts, words, hook: script.hook,
      hookUntil: Math.min(4, Math.max(1.5, words.find((w) => /[.!?]$/.test(w[2]))?.[1] ?? 3)),
      introText: "¡QUÉ DICE MI GENTE!", outroText: "¡PURO 956!", endLines: ["marvaroofing.com", "956-217-9989"],
    };
    const jobId = await this.d.renderer.submit(plan);
    await this.d.settings.set(USAGE_KEY, [...usage, ...used.map((u) => ({ ...u, job: jobId, pending: true }))]);
    return jobId;
    } finally {
      release();
    }
  }

  private queue: Promise<void> = Promise.resolve();
  private lock(): Promise<() => void> {
    const before = this.queue;
    let done!: () => void;
    this.queue = new Promise<void>((r) => (done = r));
    return before.then(() => done);
  }

  /** What each clip has left for this language, for the log. */
  async footage(media: MediaItem[], language: Language, liveJobs?: Set<string>) {
    const all = await this.liveUsage();
    const usage = liveJobs ? all.filter((u) => !u.pending || !u.job || liveJobs.has(u.job)) : all;
    return footageLeft(media, language, usage, this.now());
  }

  /** Footage that still counts: approved within 90 days, or held by a reel made in the last 2 days. */
  private async liveUsage(): Promise<ClipUse[]> {
    const now = this.now().getTime();
    return (((await this.d.settings.get(USAGE_KEY)) ?? []) as ClipUse[]).filter((u) =>
      // Entries from before Dec 4 2026 have no job: they came from test reels, so they only hold footage briefly.
      Date.parse(u.at) >= now - (u.pending || !u.job ? PENDING_DAYS : REUSE_DAYS) * DAY);
  }

  /** The reel's post was approved: its footage is held (90 days English, 14 Spanish). */
  async commit(jobId: string): Promise<void> {
    const at = this.now().toISOString();
    const all = await this.liveUsage();
    if (!all.some((u) => u.job === jobId && u.pending)) return;
    await this.d.settings.set(USAGE_KEY, all.map((u) => (u.job === jobId ? { ...u, pending: false, at } : u)));
  }

  /** The reel failed or was replaced: its footage is free again. */
  async release(jobId: string): Promise<void> {
    const all = await this.liveUsage();
    if (all.some((u) => u.job === jobId && u.pending)) await this.d.settings.set(USAGE_KEY, all.filter((u) => !(u.job === jobId && u.pending)));
  }

  private async download(url: string): Promise<Buffer> {
    const res = await (this.d.fetch ?? fetch)(url, { signal: AbortSignal.timeout(120_000) });
    if (!res.ok) throw new Error(`Could not download the voiceover (${res.status}).`);
    return Buffer.from(await res.arrayBuffer());
  }
}
