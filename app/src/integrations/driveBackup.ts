// Google Drive for backups (George, Dec 10, 2026): finished reels and their captions are copied into a folder
// the Studio makes in Marva's own Drive. Scope drive.file: the Studio sees only the files and folders it made
// itself, never the rest of the Drive. (The inbox is read with the service account, which has no storage of its own.)
import { createHash } from "node:crypto";
import type { OAuthApp } from "./youtube.ts";

export const DRIVE_FILE_SCOPE = "https://www.googleapis.com/auth/drive.file";
const API = "https://www.googleapis.com/drive/v3";
const UPLOAD = "https://www.googleapis.com/upload/drive/v3/files";
const FOLDER = "application/vnd.google-apps.folder";

export interface DriveFileRef { id: string; name: string; md5Checksum?: string; size?: string; webViewLink?: string }

export class DriveBackupClient {
  private token: { value: string; expires: number } | null = null;
  private app: OAuthApp;
  private refreshToken: string;
  protected fetch: typeof globalThis.fetch;
  constructor(app: OAuthApp, refreshToken: string, fetchImpl: typeof globalThis.fetch = globalThis.fetch) {
    this.app = app;
    this.refreshToken = refreshToken;
    this.fetch = fetchImpl;
  }

  protected async accessToken(): Promise<string> {
    const now = Date.now();
    if (this.token && this.token.expires > now + 60e3) return this.token.value;
    const res = await this.fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: this.app.clientId, client_secret: this.app.clientSecret, refresh_token: this.refreshToken, grant_type: "refresh_token" }),
    });
    const data = (await res.json()) as { access_token?: string; expires_in?: number; error?: string };
    if (!res.ok || !data.access_token) {
      const e = new Error(data.error === "invalid_grant" ? "Google Drive sign-in expired. Click Connect Google Drive again." : `Google Drive sign-in failed (${data.error ?? res.status})`);
      (e as Error & { signedOut?: boolean }).signedOut = data.error === "invalid_grant";
      throw e;
    }
    this.token = { value: data.access_token, expires: now + Number(data.expires_in ?? 3600) * 1000 };
    return this.token.value;
  }

  protected async json(url: string, init: RequestInit = {}): Promise<any> {
    const res = await this.fetch(url, { ...init, headers: { Authorization: `Bearer ${await this.accessToken()}`, ...(init.headers ?? {}) }, signal: AbortSignal.timeout(60_000) });
    const data = (await res.json().catch(() => ({}))) as any;
    if (!res.ok) throw new Error(`Google Drive: ${data?.error?.message ?? res.status}`);
    return data;
  }

  /** The folder's details, or null if it was deleted or put in the trash. */
  async get(id: string): Promise<(DriveFileRef & { trashed?: boolean }) | null> {
    try {
      const f = await this.json(`${API}/files/${encodeURIComponent(id)}?fields=id,name,trashed,md5Checksum,size,webViewLink&supportsAllDrives=true`);
      return f.trashed ? null : f;
    } catch (err) {
      if (/not found|404/i.test((err as Error).message)) return null;
      throw err;
    }
  }

  /** A folder by name inside a parent (or My Drive), made if missing. Only folders the Studio made are seen. */
  async folder(name: string, parent?: string): Promise<DriveFileRef> {
    const q = [`mimeType='${FOLDER}'`, `name='${name.replace(/['\\]/g, "\\$&")}'`, "trashed=false", parent ? `'${parent}' in parents` : null].filter(Boolean).join(" and ");
    const found = await this.json(`${API}/files?` + new URLSearchParams({ q, fields: "files(id,name,webViewLink)", pageSize: "1", supportsAllDrives: "true", includeItemsFromAllDrives: "true" }));
    if (found.files?.[0]) return found.files[0];
    return this.json(`${API}/files?fields=id,name,webViewLink&supportsAllDrives=true`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, mimeType: FOLDER, ...(parent ? { parents: [parent] } : {}) }),
    });
  }

  /** Uploads one file (resumable, so a 40 MB reel goes in one piece) and returns Drive's checksum of it. */
  async upload(name: string, parent: string, mimeType: string, bytes: Buffer): Promise<DriveFileRef> {
    const start = await this.fetch(`${UPLOAD}?uploadType=resumable&supportsAllDrives=true&fields=id,name,md5Checksum,size,webViewLink`, {
      method: "POST",
      headers: { Authorization: `Bearer ${await this.accessToken()}`, "Content-Type": "application/json; charset=UTF-8", "X-Upload-Content-Type": mimeType, "X-Upload-Content-Length": String(bytes.length) },
      body: JSON.stringify({ name, parents: [parent] }),
      signal: AbortSignal.timeout(60_000),
    });
    const where = start.headers.get("location");
    if (!start.ok || !where) throw new Error(`Google Drive upload didn't start (${start.status})`);
    const res = await this.fetch(where, { method: "PUT", headers: { "Content-Type": mimeType }, body: new Uint8Array(bytes), signal: AbortSignal.timeout(10 * 60_000) });
    const data = (await res.json().catch(() => ({}))) as any;
    if (!res.ok || !data.id) throw new Error(`Google Drive upload failed: ${data?.error?.message ?? res.status}`);
    return data;
  }
}

export const md5 = (b: Buffer) => createHash("md5").update(b).digest("hex");
