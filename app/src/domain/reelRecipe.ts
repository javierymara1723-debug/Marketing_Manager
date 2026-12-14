import { TIMEZONE } from "./planner.ts";
import type { Language } from "./rules.ts";
import type { MediaKind } from "./types.ts";

export type HookStyle = "question" | "common_mistake" | "fact" | "observation" | "other";

export interface ReelRenderRecipe {
  hookStyle: HookStyle | null;
  durationSeconds: number;
  cutCount: number;
  openingShot: { mediaId: string | null; kind: MediaKind | null; start: number } | null;
  musicTrack: string | null;
  voice: string | null;
}

export interface ReelRecipe extends ReelRenderRecipe {
  angle: string | null;
  language: Language;
  roofSystem: string | null;
  /** Scheduled time in the Valley, as HH:mm. */
  postingSlot: string | null;
}

export function hookStyleOf(text: string): HookStyle | null {
  const first = text.trim().split(/(?<=[.!?])\s|\n/, 1)[0] ?? "";
  if (!first) return null;
  if (/[¿?]/.test(first)) return "question";
  const plain = first.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
  if (/\b(mistake|wrong|error|equivocacion|evita|avoid|never|nunca)\b/.test(plain)) return "common_mistake";
  if (/\b(did you know|sabias que|dato|fact|every|cada)\b|\d/.test(plain)) return "fact";
  if (/\b(here|this|watch|notice|look|aqui|asi|este|esta|mira|fijate)\b/.test(plain)) return "observation";
  return "other";
}

const clock = new Intl.DateTimeFormat("en-GB", { timeZone: TIMEZONE, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
export function reelPostingSlot(iso: string | null): string | null {
  const time = Date.parse(iso ?? "");
  return Number.isFinite(time) ? clock.format(time) : null;
}

export const SILENT_REEL = "This reel has no voice over, so it was not sent. Use \"Make it again\" to remake it with the voice.";
/** A reel whose recipe says it was rendered without a voice. Reels from before recipes existed (Dec 11 2026) were all voiced. */
export const isSilentReel = (post: { mediaRef?: string | null; reelRecipe?: { voice: string | null } | null }) =>
  !!post.mediaRef?.startsWith("job:") && !!post.reelRecipe && !post.reelRecipe.voice;

/** Is the reel voice connected? One answer for the wiring, the alerts and the public /health line the outside watchdog reads. */
export const reelVoiceConfigured = (env: Record<string, string | undefined> = process.env) => !!env.VIDIQ_API_KEY?.trim();
