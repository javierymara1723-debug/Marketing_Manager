// YouTube Data API v3 with Marva's own Google sign-in (OAuth, offline access).
// Only reads Marva's uploads and the comments on them, and updates their title, description, tags, category,
// made-for-kids and privacy. Never uploads, deletes or posts comments.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import type { YoutubeVideo } from "../domain/shortsFinish.ts";
import type { SocialComment } from "../domain/socialInquiry.ts";

const API = "https://www.googleapis.com/youtube/v3";
// youtube.force-ssl is what Google asks for to read comments (Dec 9: YouTube comment leads). The Studio never posts comments.
export const YOUTUBE_SCOPE = "https://www.googleapis.com/auth/youtube https://www.googleapis.com/auth/youtube.force-ssl";

export interface OAuthApp {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}

/** Seconds in an ISO 8601 duration like PT1M5S. */
export function isoSeconds(d: string): number {
  const m = /^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(d ?? "");
  if (!m) return 0;
  return Number(m[1] ?? 0) * 86400 + Number(m[2] ?? 0) * 3600 + Number(m[3] ?? 0) * 60 + Number(m[4] ?? 0);
}

/** The refresh token is kept in the database encrypted with a key derived from SESSION_SECRET. */
export function sealToken(token: string, secret: string): string {
  const key = createHash("sha256").update(`youtube:${secret}`).digest();
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([c.update(token, "utf8"), c.final()]);
  return [iv, c.getAuthTag(), body].map((b) => b.toString("base64url")).join(".");
}
export function openToken(sealed: string, secret: string): string {
  const [iv, tag, body] = sealed.split(".").map((s) => Buffer.from(s, "base64url"));
  const key = createHash("sha256").update(`youtube:${secret}`).digest();
  const d = createDecipheriv("aes-256-gcm", key, iv!);
  d.setAuthTag(tag!);
  return Buffer.concat([d.update(body!), d.final()]).toString("utf8");
}

export function authUrl(app: OAuthApp, state: string, scope = YOUTUBE_SCOPE): string {
  return "https://accounts.google.com/o/oauth2/v2/auth?" + new URLSearchParams({
    client_id: app.clientId,
    redirect_uri: app.redirectUri,
    response_type: "code",
    scope,
    access_type: "offline",
    prompt: "consent",
    include_granted_scopes: "true",
    state,
  });
}

/** Trades the one-time code from Google's sign-in page for a long-lived refresh token. */
export async function exchangeCode(app: OAuthApp, code: string, fetchImpl: typeof fetch = fetch): Promise<string> {
  const res = await fetchImpl("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ code, client_id: app.clientId, client_secret: app.clientSecret, redirect_uri: app.redirectUri, grant_type: "authorization_code" }),
  });
  const data = (await res.json()) as { refresh_token?: string; error_description?: string; error?: string };
  if (!res.ok) throw new Error(`Google sign-in failed: ${data.error_description ?? data.error ?? res.status}`);
  if (!data.refresh_token) throw new Error("Google did not return a long-lived token. Remove the app's access in your Google account and connect again.");
  return data.refresh_token;
}

export class YoutubeClient {
  private token: { value: string; expires: number } | null = null;
  private app: OAuthApp;
  private refreshToken: string;
  private fetch: typeof globalThis.fetch;
  constructor(app: OAuthApp, refreshToken: string, fetchImpl: typeof globalThis.fetch = globalThis.fetch) {
    this.app = app;
    this.refreshToken = refreshToken;
    this.fetch = fetchImpl;
  }

  private async accessToken(): Promise<string> {
    const now = Date.now();
    if (this.token && this.token.expires > now + 60e3) return this.token.value;
    const res = await this.fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: this.app.clientId, client_secret: this.app.clientSecret, refresh_token: this.refreshToken, grant_type: "refresh_token" }),
    });
    const data = (await res.json()) as { access_token?: string; expires_in?: number; error?: string };
    if (!res.ok || !data.access_token) {
      const e = new Error(data.error === "invalid_grant" ? "YouTube sign-in expired. Click Connect YouTube again." : `YouTube sign-in failed (${data.error ?? res.status})`);
      (e as Error & { signedOut?: boolean }).signedOut = data.error === "invalid_grant";
      throw e;
    }
    this.token = { value: data.access_token, expires: now + Number(data.expires_in ?? 3600) * 1000 };
    return this.token.value;
  }

  private async call(method: string, path: string, body?: unknown): Promise<any> {
    const res = await this.fetch(`${API}${path}`, {
      method,
      headers: { Authorization: `Bearer ${await this.accessToken()}`, ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = (await res.json().catch(() => ({}))) as any;
    if (!res.ok) throw new Error(`YouTube ${res.status}: ${data?.error?.message ?? "request failed"}`.slice(0, 300));
    return data;
  }

  async channel(): Promise<{ id: string; title: string; uploads: string }> {
    const d = await this.call("GET", "/channels?part=snippet,contentDetails&mine=true");
    const c = d.items?.[0];
    if (!c) throw new Error("This Google account has no YouTube channel.");
    return { id: c.id, title: c.snippet?.title ?? "", uploads: c.contentDetails.relatedPlaylists.uploads };
  }

  /** Newest top-level comments on any of the channel's videos (read only), newest first, minus the channel's own. */
  async recentComments(channelId: string, max = 100): Promise<SocialComment[]> {
    const d = await this.call("GET", `/commentThreads?part=snippet&allThreadsRelatedToChannelId=${encodeURIComponent(channelId)}&order=time&textFormat=plainText&maxResults=${Math.min(max, 100)}`);
    const out: SocialComment[] = [];
    for (const t of d.items ?? []) {
      const c = t.snippet?.topLevelComment?.snippet;
      if (!c || c.authorChannelId?.value === channelId) continue;
      const videoId = t.snippet?.videoId ?? c.videoId ?? "";
      out.push({
        id: String(t.snippet?.topLevelComment?.id ?? t.id), platform: "youtube",
        author: String(c.authorDisplayName ?? ""), authorUrl: String(c.authorChannelUrl ?? ""), authorChannelId: String(c.authorChannelId?.value ?? ""),
        text: String(c.textOriginal ?? c.textDisplay ?? ""), postId: videoId,
        postUrl: videoId ? `https://www.youtube.com/watch?v=${videoId}` : "", postTitle: "", publishedAt: String(c.publishedAt ?? ""),
      });
    }
    return out;
  }

  /** Titles for a set of video ids (for the comments' posts). */
  async titles(ids: string[]): Promise<Map<string, string>> {
    const m = new Map<string, string>();
    for (let i = 0; i < ids.length; i += 50) {
      const d = await this.call("GET", `/videos?part=snippet&id=${ids.slice(i, i + 50).map(encodeURIComponent).join(",")}`);
      for (const v of d.items ?? []) m.set(v.id, v.snippet?.title ?? "");
    }
    return m;
  }

  /** The newest uploads (any privacy), with the details the finishing step needs. */
  async recentUploads(uploadsPlaylist: string, max = 25): Promise<YoutubeVideo[]> {
    const list = await this.call("GET", `/playlistItems?part=contentDetails&maxResults=${Math.min(max, 50)}&playlistId=${encodeURIComponent(uploadsPlaylist)}`);
    const ids: string[] = (list.items ?? []).map((i: any) => i.contentDetails?.videoId).filter(Boolean);
    if (!ids.length) return [];
    const d = await this.call("GET", `/videos?part=snippet,status,contentDetails&id=${ids.join(",")}`);
    return (d.items ?? []).map((v: any): YoutubeVideo => ({
      id: v.id,
      title: v.snippet?.title ?? "",
      description: v.snippet?.description ?? "",
      tags: v.snippet?.tags ?? [],
      categoryId: v.snippet?.categoryId ?? "",
      defaultLanguage: v.snippet?.defaultLanguage,
      privacyStatus: v.status?.privacyStatus,
      uploadStatus: v.status?.uploadStatus,
      publishedAt: v.snippet?.publishedAt ?? "",
      durationSeconds: isoSeconds(v.contentDetails?.duration),
      madeForKids: v.status?.madeForKids ?? null,
    }));
  }

  /** Swaps one phrase in a video's description; title, tags, category and privacy stay as they are. */
  async replaceInDescription(id: string, from: string, to: string): Promise<{ changed: boolean; description: string }> {
    const d = await this.call("GET", `/videos?part=snippet&id=${encodeURIComponent(id)}`);
    const s = d.items?.[0]?.snippet;
    if (!s) throw new Error(`Video ${id} not found on this channel.`);
    const description = String(s.description ?? "");
    if (!description.includes(from)) return { changed: false, description };
    const next = description.split(from).join(to);
    const snippet: Record<string, unknown> = { title: s.title, description: next, categoryId: s.categoryId };
    if (s.tags) snippet.tags = s.tags;
    if (s.defaultLanguage) snippet.defaultLanguage = s.defaultLanguage;
    if (s.defaultAudioLanguage) snippet.defaultAudioLanguage = s.defaultAudioLanguage;
    await this.call("PUT", "/videos?part=snippet", { id, snippet });
    return { changed: true, description: next };
  }

  /**
   * Writes the finished settings. Snippet and status are replaced as a whole, so every field is sent.
   * Audio and title language follow the video; AI/synthetic content is declared No (real job footage).
   * Paid promotion = No is a separate call so a refusal there never blocks publishing.
   */
  async update(id: string, f: { title: string; description: string; tags: string[]; categoryId: string; language: string; privacyStatus: "private" | "public" }) {
    const out = await this.call("PUT", "/videos?part=snippet,status", {
      id,
      snippet: { title: f.title, description: f.description, tags: f.tags, categoryId: f.categoryId, defaultLanguage: f.language, defaultAudioLanguage: f.language },
      status: { privacyStatus: f.privacyStatus, selfDeclaredMadeForKids: false, embeddable: true, publicStatsViewable: true, containsSyntheticMedia: false },
    });
    await this.declareNoPaidPromotion(id);
    return out;
  }

  /** "Includes paid promotion" = No. YouTube stopped assuming No (Nov 2026), so it is always sent. */
  async declareNoPaidPromotion(id: string): Promise<string | null> {
    try {
      await this.call("PUT", "/videos?part=paidProductPlacementDetails", { id, paidProductPlacementDetails: { hasPaidProductPlacement: false } });
      return null;
    } catch (err) {
      return (err as Error).message;
    }
  }

  /** Re-applies category, languages, AI = No and paid promotion = No to a video, keeping its words and privacy. */
  async applyStandardSettings(id: string, categoryId: string, language: string) {
    const d = await this.call("GET", `/videos?part=snippet,status&id=${encodeURIComponent(id)}`);
    const v = d.items?.[0];
    if (!v) throw new Error(`Video ${id} not found on this channel.`);
    const s = v.snippet;
    const snippet: Record<string, unknown> = { title: s.title, description: s.description ?? "", categoryId, defaultLanguage: language, defaultAudioLanguage: language };
    if (s.tags) snippet.tags = s.tags;
    await this.call("PUT", "/videos?part=snippet,status", {
      id, snippet,
      status: { privacyStatus: v.status.privacyStatus, selfDeclaredMadeForKids: false, embeddable: v.status.embeddable ?? true, publicStatsViewable: v.status.publicStatsViewable ?? true, containsSyntheticMedia: false },
    });
    return { paidPromotionError: await this.declareNoPaidPromotion(id) };
  }

}
