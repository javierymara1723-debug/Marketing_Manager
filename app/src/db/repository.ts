import type { MediaItem, Post, StatusEvent } from "../domain/types.ts";
import type { MediaStatus, PostStatus } from "../domain/status.ts";
import type { StatRow } from "../integrations/metricoolStats.ts";

/** Storage used by the app. MariaDB in production, memory in tests. */
export interface Repository {
  getMedia(id: string): Promise<MediaItem | null>;
  getMediaByDriveId(driveFileId: string): Promise<MediaItem | null>;
  listMedia(status?: MediaStatus): Promise<MediaItem[]>;
  insertMedia(item: MediaItem): Promise<void>;
  /** Writes the item only if its stored status still equals expectedStatus. */
  updateMedia(item: MediaItem, expectedStatus: MediaStatus): Promise<boolean>;

  getPost(id: string): Promise<Post | null>;
  listPosts(status?: PostStatus): Promise<Post[]>;
  insertPost(post: Post): Promise<void>;
  updatePost(post: Post, expectedStatus: PostStatus): Promise<boolean>;

  getSetting(key: string): Promise<unknown>;
  setSetting(key: string, value: unknown, actor: string): Promise<void>;

  getThumb(mediaId: string): Promise<Buffer | null>;
  setThumb(mediaId: string, jpeg: Buffer): Promise<void>;

  addEvent(event: Omit<StatusEvent, "id">): Promise<void>;
  listEvents(subjectId: string): Promise<StatusEvent[]>;

  /** Saves the latest numbers per published item (network + its id); a newer read replaces an older one. */
  upsertStats(rows: StatRow[]): Promise<void>;
  /** Items published on or after this moment. */
  listStats(sinceIso: string): Promise<StatRow[]>;
}

const clone = <T>(v: T): T => structuredClone(v);

export class MemoryRepository implements Repository {
  stats = new Map<string, StatRow>();
  async upsertStats(rows: StatRow[]) {
    for (const r of rows) this.stats.set(`${r.network}:${r.networkId}`, clone(r));
  }
  async listStats(sinceIso: string) {
    return [...this.stats.values()].filter((r) => (r.publishedAt ?? "") >= sinceIso).map(clone);
  }
  private media = new Map<string, MediaItem>();
  private posts = new Map<string, Post>();
  private events: StatusEvent[] = [];
  private thumbs = new Map<string, Buffer>();
  private settings = new Map<string, unknown>();

  async getSetting(key: string) {
    return this.settings.has(key) ? clone(this.settings.get(key)) : null;
  }
  async setSetting(key: string, value: unknown) {
    this.settings.set(key, clone(value));
  }

  async getThumb(mediaId: string) {
    return this.thumbs.get(mediaId) ?? null;
  }
  async setThumb(mediaId: string, jpeg: Buffer) {
    this.thumbs.set(mediaId, jpeg);
  }

  async getMedia(id: string) {
    const m = this.media.get(id);
    return m ? clone(m) : null;
  }
  async getMediaByDriveId(driveFileId: string) {
    for (const m of this.media.values()) if (m.driveFileId === driveFileId) return clone(m);
    return null;
  }
  async listMedia(status?: MediaStatus) {
    return [...this.media.values()].filter((m) => !status || m.status === status).map(clone);
  }
  async insertMedia(item: MediaItem) {
    if (this.media.has(item.id) || (await this.getMediaByDriveId(item.driveFileId)))
      throw new Error("Media already exists");
    this.media.set(item.id, clone(item));
  }
  async updateMedia(item: MediaItem, expectedStatus: MediaStatus) {
    const current = this.media.get(item.id);
    if (!current || current.status !== expectedStatus) return false;
    this.media.set(item.id, clone(item));
    return true;
  }

  async getPost(id: string) {
    const p = this.posts.get(id);
    return p ? clone(p) : null;
  }
  async listPosts(status?: PostStatus) {
    return [...this.posts.values()].filter((p) => !status || p.status === status).map(clone);
  }
  async insertPost(post: Post) {
    if (this.posts.has(post.id)) throw new Error("Post already exists");
    this.posts.set(post.id, clone(post));
  }
  async updatePost(post: Post, expectedStatus: PostStatus) {
    const current = this.posts.get(post.id);
    if (!current || current.status !== expectedStatus) return false;
    this.posts.set(post.id, clone(post));
    return true;
  }

  async addEvent(event: Omit<StatusEvent, "id">) {
    this.events.push({ ...event, id: this.events.length + 1 });
  }
  async listEvents(subjectId: string) {
    return this.events.filter((e) => e.subjectId === subjectId).map(clone);
  }
}
