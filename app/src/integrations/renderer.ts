// Client for renderer v2 on the VPS. Same HMAC scheme as renderer/renderer.py.
import type { MarvaStoryPlan } from "../domain/stories.ts";
import { createHash, createHmac, randomBytes } from "node:crypto";
import type { ImageInput } from "../ai/claude.ts";
import type { Inspection } from "../domain/mediaQuality.ts";
import type { StorageReport } from "../domain/storage.ts";
import type { MeasuredLayout, ReelLayout } from "../domain/safeArea.ts";

export interface RendererConfig {
  baseUrl: string;
  secret: string;
}

export interface ClipPlan {
  clips: { sourceId: string; start: number; end: number }[];
  captions: { text: string; start: number; end: number }[];
}

export type RenderJob = {
  jobId: string;
  status: "queued" | "rendering" | "done" | "failed";
  error: string | null;
  duration: number;
  publicUrl: string | null;
};

export type SourceInfo = {
  sourceId: string; width: number | null; height: number | null; duration: number; hasAudio: boolean; isImage: boolean;
  isAudio?: boolean; beatPeriod?: number; beatPhase?: number;
};

export interface ShotMoment {
  second: number;
  quality: number;
  action: number;
}

/** The approved Marva reel style, rendered by the video server (renderer.py validate_reel). Times in words/cuts are seconds into the voiceover. */
export interface MarvaReelPlan {
  kind: "marva_reel";
  introSourceId: string; outroSourceId: string; voiceSourceId: string; musicSourceId: string; logoSourceId: string;
  beatPeriod: number; musicPhase: number; musicVolume: number;
  shots: { sourceId: string; start: number; speed: 0.5 | 1; motion: "pushin" | "pullout" | "punch" | "punchin" | "panleft" | "panright"; flash: boolean }[];
  cuts: number[];
  words: [number, number, string][];
  hook: string;
  hookUntil?: number;
  introText?: string; outroText?: string; endLines?: string[];
  /** Where the words and logos go. New reels send REEL_LAYOUT; left out = the spots used before Dec 23, 2026. */
  layout?: ReelLayout;
}

export const sha256hex = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

export function signHeaders(secret: string, method: string, path: string, signedBody: Buffer | string, now = Date.now()) {
  const ts = String(Math.floor(now / 1000));
  const nonce = randomBytes(12).toString("hex");
  const msg = [method.toUpperCase(), path, ts, nonce, sha256hex(signedBody)].join("\n");
  return {
    "X-Marva-Time": ts,
    "X-Marva-Nonce": nonce,
    "X-Marva-Signature": createHmac("sha256", secret).update(msg).digest("hex"),
  };
}

export class RendererError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RendererError";
  }
}

export class RendererClient {
  private cfg: RendererConfig;
  private fetch: typeof fetch;
  constructor(cfg: RendererConfig, fetchImpl: typeof fetch = fetch) {
    this.cfg = cfg;
    this.fetch = fetchImpl;
  }

  private async call<T>(method: string, path: string, body?: unknown, timeoutMs = 60_000): Promise<T> {
    const raw = body === undefined ? "" : JSON.stringify(body);
    const res = await this.fetch(this.cfg.baseUrl + path, {
      method,
      headers: { "Content-Type": "application/json", ...signHeaders(this.cfg.secret, method, path, raw) },
      body: method === "GET" ? undefined : raw,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const data = (await res.json().catch(() => ({}))) as any;
    if (!res.ok) throw new RendererError(data?.error ?? `Renderer ${res.status}`);
    return data as T;
  }

  async ready(): Promise<boolean> {
    try {
      const res = await this.fetch(this.cfg.baseUrl + "/health", { signal: AbortSignal.timeout(10_000) });
      return ((await res.json()) as { version?: number }).version === 2;
    } catch {
      return false;
    }
  }

  async upload(bytes: Buffer): Promise<SourceInfo> {
    const digest = sha256hex(bytes);
    const res = await this.fetch(this.cfg.baseUrl + "/sources", {
      method: "PUT",
      headers: { "X-Marva-Body-Sha256": digest, ...signHeaders(this.cfg.secret, "PUT", "/sources", digest) },
      body: new Uint8Array(bytes),
      signal: AbortSignal.timeout(10 * 60_000),
    });
    const data = (await res.json().catch(() => ({}))) as any;
    if (!res.ok) throw new RendererError(data?.error ?? `Renderer ${res.status}`);
    return data as SourceInfo;
  }

  async frames(sourceId: string, count = 8): Promise<ImageInput[]> {
    const data = await this.call<{ frames: string[] }>("POST", "/frames", { sourceId, count }, 120_000);
    return data.frames.map((base64) => ({ mediaType: "image/jpeg", base64 }));
  }

  /** Quality and already-edited measures; null when the video server predates them (Dec 6, 2026). */
  async inspect(sourceId: string): Promise<Inspection | null> {
    try {
      return await this.call<Inspection>("POST", "/inspect", { sourceId }, 10 * 60_000);
    } catch (err) {
      if (err instanceof RendererError && err.message === "not found") return null;
      throw err;
    }
  }

  /** Time-stamped scores for fresh shot selection; absent on renderers without moment analysis. */
  async moments(sourceId: string): Promise<ShotMoment[] | null> {
    try {
      const data = await this.call<{ moments: ShotMoment[] | null }>("POST", "/moments", { sourceId }, 60_000);
      return Array.isArray(data.moments) ? data.moments : null;
    } catch (err) {
      if (err instanceof RendererError && err.message === "not found") return null;
      throw err;
    }
  }

  submit(plan: ClipPlan | MarvaReelPlan | MarvaStoryPlan) {
    return this.call<{ jobId: string }>("POST", "/jobs", plan).then((d) => d.jobId);
  }
  job(jobId: string) {
    return this.call<RenderJob>("GET", `/jobs/${encodeURIComponent(jobId)}`);
  }
  /** Where every word and logo of a finished reel is, frame by frame. Null when it can't be measured (older video server, or not a Marva reel). */
  async layout(jobId: string): Promise<MeasuredLayout | null> {
    try {
      return (await this.call<{ layout: MeasuredLayout | null }>("GET", `/jobs/${encodeURIComponent(jobId)}/layout`, undefined, 120_000)).layout;
    } catch (err) {
      if (err instanceof RendererError && err.message === "not found") return null;
      throw err;
    }
  }
  /** The same finished reel with its words and logos in other places: a new render job, no new voice or footage. */
  relayout(jobId: string, layout: ReelLayout) {
    return this.call<{ jobId: string }>("POST", `/jobs/${encodeURIComponent(jobId)}/relayout`, { layout }).then((d) => d.jobId);
  }

  /** Makes the finished media of an approved post public: "job:<id>" or "source:<id>". */
  /** fit "instagram": photos are centre-cropped to a shape Instagram accepts (4:5 to 1.91:1). */
  publishRef(mediaRef: string, fit?: "instagram") {
    const [kind, id] = mediaRef.split(":");
    const path = kind === "job" ? `/jobs/${id}/publish` : `/sources/${id}/publish`;
    return this.call<{ publicUrl: string }>("POST", path, fit && kind !== "job" ? { fit } : {}, 120_000).then((d) => d.publicUrl);
  }

  /** Disk use and every file the video server holds (Dec 10, 2026). Null when the video server predates it. */
  async storage(): Promise<StorageReport | null> {
    try {
      return await this.call<StorageReport>("GET", "/storage", undefined, 120_000);
    } catch (err) {
      if (err instanceof RendererError && err.message === "not found") return null;
      throw err;
    }
  }
  /** Deletes what the Studio says may go; files a waiting render needs are kept. */
  deleteFiles(lists: { sources: string[]; renders: string[]; outs: string[] }) {
    return this.call<{ sources: string[]; renders: string[]; outs: string[]; kept: string[]; freed: number; percent: number }>("POST", "/storage/delete", lists, 10 * 60_000);
  }

  /** Signed request for streaming the private preview through the app. */
  previewRequest(mediaRef: string) {
    const [kind, id] = mediaRef.split(":");
    if (!id || !/^[A-Za-z0-9_-]{16,64}$/.test(id)) throw new RendererError("Bad media reference.");
    const path = kind === "job" ? `/jobs/${id}/preview` : `/sources/${id}/preview`;
    return { url: this.cfg.baseUrl + path, headers: signHeaders(this.cfg.secret, "GET", path, "") };
  }
}
