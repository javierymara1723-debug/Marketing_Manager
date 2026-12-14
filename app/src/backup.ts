// Google Drive backup (George, Dec 10, 2026): every reel that went out is copied, with its captions, into a
// folder in Marva's Drive. Once Drive's checksum matches, the reel counts as backed up and the disk cleanup may
// delete the video server's copy when space runs low (storage.ts). Photo posts: their photos already live in
// Drive, so only a caption file with links to the original photos is saved.

import type { Repository } from "./db/repository.ts";
import type { MediaItem, Post } from "./domain/types.ts";
import { DriveBackupClient, md5, type DriveFileRef } from "./integrations/driveBackup.ts";
import { openToken, sealToken, type OAuthApp } from "./integrations/youtube.ts";
import { BACKED_UP_KEY } from "./storage.ts";

export const BACKUP_KEY = "backup";
export const BACKUP_TOKEN_KEY = "drive_backup_token";
/** What was copied: "job:<id>" or "photo:<mediaRef>|<language>" -> Drive file. */
export const BACKUP_DONE_KEY = "backup_done";
export const BACKUP_LAST_KEY = "backup_last";
export const DEFAULT_FOLDER = "Marva Social Studio backups";
/** Per run (every 10 minutes): a few reels, so a backlog never outlasts the app's idle timeout. */
const PER_RUN = 3;
const SENT = new Set(["scheduled", "published"]);

export interface BackupSettings { on: boolean; what: "reels" | "all" }
export const readBackupSettings = (v: unknown): BackupSettings => {
  const x = (v ?? {}) as Partial<BackupSettings>;
  return { on: x.on !== false, what: x.what === "all" ? "all" : "reels" };
};
interface Done { fileId: string; name: string; link?: string; at: string }
export interface BackupRun { at: string; copied: number; waiting: number; error?: string }

export interface BackupDeps {
  repo: Repository;
  oauth: OAuthApp | null;
  secret: string;
  /** The finished reel's bytes from the video server, or null if it's no longer there. */
  video(mediaRef: string): Promise<Buffer | null>;
  fetch?: typeof fetch;
  log?: (msg: string) => void;
  now?: () => number;
}

const ct = (iso: string) => new Date(iso).toLocaleDateString("en-CA", { timeZone: "America/Chicago" });
const ctTime = (iso: string) => new Date(iso).toLocaleString("en-US", { timeZone: "America/Chicago", dateStyle: "medium", timeStyle: "short" });
const safe = (s: string) => s.replace(/[\\/:*?"<>|#]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 60);

/** One caption file: every post that used this reel or photo, with its time and full text. */
export function captionFile(posts: Post[], photos: MediaItem[] = []): string {
  const lines = posts
    .slice()
    .sort((a, b) => (a.scheduledFor ?? "").localeCompare(b.scheduledFor ?? "") || a.platform.localeCompare(b.platform))
    .flatMap((p) => [`== ${p.platform} (${p.language.toUpperCase()}) ${p.scheduledFor ? ctTime(p.scheduledFor) + " CT" : ""}`.trim(), p.title ? `Title: ${p.title}` : null, p.text || p.body, ""])
    .filter((x): x is string => x !== null);
  if (photos.length) lines.push("Original photos in Drive:", ...photos.map((m) => m.driveFileId.startsWith("marva-photos:") ? `${m.name}: in Marva Photos` : `${m.name}: https://drive.google.com/file/d/${m.driveFileId}/view`));
  return lines.join("\n");
}

export class Backup {
  private d: BackupDeps;
  private running: Promise<unknown> | null = null;
  constructor(d: BackupDeps) {
    this.d = d;
  }
  private now() {
    return this.d.now?.() ?? Date.now();
  }
  private log(m: string) {
    this.d.log?.(m);
  }
  private get<T>(key: string, fallback: T): Promise<T> {
    return this.d.repo.getSetting(key).then((v) => (v ?? fallback) as T, () => fallback);
  }

  async settings() {
    return readBackupSettings(await this.get(BACKUP_KEY, null));
  }
  async set(change: Partial<BackupSettings>, actor: string) {
    const next = readBackupSettings({ ...(await this.get<Record<string, unknown>>(BACKUP_KEY, {})), ...change });
    await this.d.repo.setSetting(BACKUP_KEY, { ...(await this.get<Record<string, unknown>>(BACKUP_KEY, {})), ...next }, actor);
    return next;
  }
  async saveToken(refreshToken: string, actor: string) {
    await this.d.repo.setSetting(BACKUP_TOKEN_KEY, sealToken(refreshToken, this.d.secret), actor);
  }
  async disconnect(actor: string) {
    await this.d.repo.setSetting(BACKUP_TOKEN_KEY, null, actor);
  }

  private async client(): Promise<DriveBackupClient | null> {
    const sealed = await this.get<unknown>(BACKUP_TOKEN_KEY, null);
    if (!this.d.oauth || typeof sealed !== "string") return null;
    return new DriveBackupClient(this.d.oauth, openToken(sealed, this.d.secret), this.d.fetch);
  }

  /** What still needs copying, oldest first: reels (one file per render) and, if asked, photo posts. */
  async todo(): Promise<{ key: string; posts: Post[]; ref: string }[]> {
    const [posts, done, s] = await Promise.all([this.d.repo.listPosts(), this.get<Record<string, Done>>(BACKUP_DONE_KEY, {}), this.settings()]);
    const groups = new Map<string, { key: string; posts: Post[]; ref: string }>();
    for (const p of posts) {
      if (!SENT.has(p.status) || !p.mediaRef) continue;
      const key = p.mediaRef.startsWith("job:") ? p.mediaRef : s.what === "all" ? `photo:${p.mediaRef}|${p.language}` : null;
      if (!key || done[key]) continue;
      const g = groups.get(key) ?? { key, posts: [], ref: p.mediaRef };
      g.posts.push(p);
      groups.set(key, g);
    }
    const first = (g: { posts: Post[] }) => g.posts.map((p) => p.scheduledFor ?? p.updatedAt).sort()[0] ?? "";
    return [...groups.values()].sort((a, b) => first(a).localeCompare(first(b)));
  }

  run(): Promise<unknown> {
    if (!this.running) this.running = this.runOnce().finally(() => (this.running = null));
    return this.running;
  }

  private async runOnce() {
    const s = await this.settings();
    if (!s.on) return { skipped: "off" };
    const drive = await this.client();
    if (!drive) return { skipped: "not connected" };
    const todo = await this.todo();
    if (!todo.length) return { copied: 0, waiting: 0 };
    let copied = 0;
    let error: string | undefined;
    try {
      const root = await this.rootFolder(drive);
      const months = new Map<string, DriveFileRef>();
      for (const g of todo.slice(0, PER_RUN)) {
        const when = g.posts.map((p) => p.scheduledFor ?? p.updatedAt).sort()[0]!;
        const month = ct(when).slice(0, 7);
        if (!months.has(month)) months.set(month, await drive.folder(month, root.id));
        const folder = months.get(month)!;
        const p0 = g.posts[0]!;
        const base = safe(`${ct(when)} ${p0.topicTag || "post"} ${g.ref.startsWith("job:") ? "reel" : "photo post"} ${p0.language.toUpperCase()} ${g.ref.slice(-6)}`);
        let file: DriveFileRef;
        if (g.ref.startsWith("job:")) {
          const bytes = await this.d.video(g.ref);
          if (!bytes) {
            // Gone from the video server before it could be copied: note it so it isn't tried every 10 minutes.
            await this.markDone(g.key, { fileId: "", name: "(no longer on the video server)", at: new Date(this.now()).toISOString() });
            continue;
          }
          file = await drive.upload(`${base}.mp4`, folder.id, "video/mp4", bytes);
          if (file.md5Checksum !== md5(bytes)) throw new Error(`Drive's copy of ${base}.mp4 doesn't match; it will be copied again.`);
          await drive.upload(`${base} captions.txt`, folder.id, "text/plain", Buffer.from(captionFile(g.posts), "utf8"));
          await this.markBacked(g.ref.slice(4));
        } else {
          const media = (await Promise.all(p0.mediaIds.map((id) => this.d.repo.getMedia(id)))).filter((m): m is MediaItem => !!m);
          file = await drive.upload(`${base} captions.txt`, folder.id, "text/plain", Buffer.from(captionFile(g.posts, media), "utf8"));
        }
        await this.markDone(g.key, { fileId: file.id, name: file.name, link: file.webViewLink, at: new Date(this.now()).toISOString() });
        copied++;
      }
    } catch (err) {
      error = (err as Error).message;
      this.log(`backup: ${error}`);
    }
    const run: BackupRun = { at: new Date(this.now()).toISOString(), copied, waiting: Math.max(0, todo.length - copied), ...(error ? { error } : {}) };
    await this.d.repo.setSetting(BACKUP_LAST_KEY, run, "system");
    if (copied) this.log(`backup: copied ${copied} to Google Drive, ${run.waiting} waiting`);
    return run;
  }

  /** The backup folder: made once in My Drive; if someone deletes it, a new one is made. */
  private async rootFolder(drive: DriveBackupClient): Promise<DriveFileRef> {
    const cfg = await this.get<Record<string, unknown>>(BACKUP_KEY, {});
    if (typeof cfg.folderId === "string") {
      const f = await drive.get(cfg.folderId);
      if (f) return f;
    }
    const f = await drive.folder(DEFAULT_FOLDER);
    await this.d.repo.setSetting(BACKUP_KEY, { ...cfg, folderId: f.id, folderLink: f.webViewLink ?? `https://drive.google.com/drive/folders/${f.id}` }, "system");
    return f;
  }

  private async markDone(key: string, d: Done) {
    const done = await this.get<Record<string, Done>>(BACKUP_DONE_KEY, {});
    done[key] = d;
    await this.d.repo.setSetting(BACKUP_DONE_KEY, done, "system");
  }
  private async markBacked(jobId: string) {
    const list = await this.get<string[]>(BACKED_UP_KEY, []);
    if (!list.includes(jobId)) await this.d.repo.setSetting(BACKED_UP_KEY, [...list, jobId], "system");
  }

  async view() {
    const [s, cfg, sealed, done, last, todo] = await Promise.all([
      this.settings(), this.get<Record<string, unknown>>(BACKUP_KEY, {}), this.get<unknown>(BACKUP_TOKEN_KEY, null),
      this.get<Record<string, Done>>(BACKUP_DONE_KEY, {}), this.get<BackupRun | null>(BACKUP_LAST_KEY, null), this.todo(),
    ]);
    const saved = Object.entries(done).filter(([, d]) => d.fileId);
    return {
      configured: !!this.d.oauth,
      connected: typeof sealed === "string",
      settings: s,
      folderLink: typeof cfg.folderLink === "string" ? cfg.folderLink : null,
      reels: saved.filter(([k]) => k.startsWith("job:")).length,
      photoPosts: saved.filter(([k]) => k.startsWith("photo:")).length,
      waiting: todo.length,
      last,
    };
  }
}
