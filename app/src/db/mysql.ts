import { readFile } from "node:fs/promises";
import mysql from "mysql2/promise";
import type { Pool, RowDataPacket, ResultSetHeader } from "mysql2/promise";
import type { Repository } from "./repository.ts";
import type { MediaItem, Post, StatusEvent } from "../domain/types.ts";
import type { MediaStatus, PostStatus } from "../domain/status.ts";
import type { StatRow } from "../integrations/metricoolStats.ts";

/** Hostinger: connect to 127.0.0.1 (not localhost) from Node.js. */
export function createPool(env: NodeJS.ProcessEnv = process.env): Pool {
  for (const k of ["DB_USER", "DB_PASSWORD", "DB_NAME"]) if (!env[k]) throw new Error(`Missing ${k}`);
  return mysql.createPool({
    host: env.DB_HOST ?? "127.0.0.1",
    port: Number(env.DB_PORT ?? 3306),
    user: env.DB_USER,
    password: env.DB_PASSWORD,
    database: env.DB_NAME,
    connectionLimit: 5,
    charset: "utf8mb4",
  });
}

export async function migrate(pool: Pool): Promise<void> {
  const sql = await readFile(new URL("./schema.sql", import.meta.url), "utf8");
  for (const stmt of sql.split(/;\s*\n/).map((s) => s.trim()).filter((s) => s && !/^--[^\n]*$/.test(s)))
    await pool.query(stmt);
}

// JSON columns come back already parsed, so a stored string (the sealed YouTube token) is a plain string here.
const json = <T>(v: unknown): T => {
  if (typeof v !== "string") return v as T;
  try {
    return JSON.parse(v) as T;
  } catch {
    return v as T;
  }
};

function toMedia(r: RowDataPacket): MediaItem {
  return {
    id: r.id,
    driveFileId: r.drive_file_id,
    name: r.name,
    kind: r.kind,
    mimeType: r.mime_type,
    status: r.status,
    score: r.score,
    description: r.description,
    roofSystem: r.roof_system,
    rejectReason: r.reject_reason,
    sourceId: r.source_id,
    duration: r.duration === null ? null : Number(r.duration),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function toPost(r: RowDataPacket): Post {
  return {
    id: r.id,
    mediaIds: json(r.media_ids),
    platform: r.platform,
    language: r.language,
    status: r.status,
    body: r.body,
    topicTag: r.topic_tag,
    sitePath: r.site_path,
    hook: r.hook ?? "",
    title: r.title ?? "",
    draftAngle: r.draft_angle ?? null,
    reelRecipe: r.reel_recipe == null ? null : json(r.reel_recipe),
    reelReview: r.reel_review == null ? null : json(r.reel_review),
    text: r.text,
    violations: json(r.violations),
    mediaRef: r.media_ref,
    mediaUrl: r.media_url,
    scheduledFor: r.scheduled_for,
    approvedBy: r.approved_by,
    approvedAt: r.approved_at,
    metricoolPostId: r.metricool_post_id,
    error: r.error,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

const mediaCols = (m: MediaItem) => [
  m.driveFileId, m.name, m.kind, m.mimeType, m.status, m.score, m.description,
  m.roofSystem, m.rejectReason, m.sourceId, m.duration, m.createdAt, m.updatedAt,
];
const postCols = (p: Post) => [
  JSON.stringify(p.mediaIds), p.platform, p.language, p.status, p.body, p.topicTag, p.sitePath, p.hook, p.title,
  p.draftAngle ?? null, p.reelRecipe ? JSON.stringify(p.reelRecipe) : null, p.reelReview ? JSON.stringify(p.reelReview) : null,
  p.text, JSON.stringify(p.violations), p.mediaRef, p.mediaUrl, p.scheduledFor, p.approvedBy, p.approvedAt,
  p.metricoolPostId, p.error, p.createdAt, p.updatedAt,
];
const MEDIA_SET =
  "drive_file_id=?, name=?, kind=?, mime_type=?, status=?, score=?, description=?, roof_system=?, reject_reason=?, source_id=?, duration=?, created_at=?, updated_at=?";
const POST_SET =
  "media_ids=?, platform=?, language=?, status=?, body=?, topic_tag=?, site_path=?, hook=?, title=?, draft_angle=?, reel_recipe=?, reel_review=?, text=?, violations=?, media_ref=?, media_url=?, scheduled_for=?, approved_by=?, approved_at=?, metricool_post_id=?, error=?, created_at=?, updated_at=?";

export class MysqlRepository implements Repository {
  private pool: Pool;
  constructor(pool: Pool) {
    this.pool = pool;
  }

  private async rows(sql: string, args: unknown[] = []) {
    const [rows] = await this.pool.query<RowDataPacket[]>(sql, args);
    return rows;
  }
  private async exec(sql: string, args: unknown[]) {
    const [res] = await this.pool.execute<ResultSetHeader>(sql, args as never);
    return res;
  }

  async getMedia(id: string) {
    const [r] = await this.rows("SELECT * FROM ss2_media WHERE id=?", [id]);
    return r ? toMedia(r) : null;
  }
  async getMediaByDriveId(driveFileId: string) {
    const [r] = await this.rows("SELECT * FROM ss2_media WHERE drive_file_id=?", [driveFileId]);
    return r ? toMedia(r) : null;
  }
  async listMedia(status?: MediaStatus) {
    const rows = status
      ? await this.rows("SELECT * FROM ss2_media WHERE status=? ORDER BY created_at DESC", [status])
      : await this.rows("SELECT * FROM ss2_media ORDER BY created_at DESC");
    return rows.map(toMedia);
  }
  async insertMedia(m: MediaItem) {
    await this.exec(`INSERT INTO ss2_media SET id=?, ${MEDIA_SET}`, [m.id, ...mediaCols(m)]);
  }
  async updateMedia(m: MediaItem, expectedStatus: MediaStatus) {
    const res = await this.exec(`UPDATE ss2_media SET ${MEDIA_SET} WHERE id=? AND status=?`, [
      ...mediaCols(m), m.id, expectedStatus,
    ]);
    return res.affectedRows === 1;
  }

  async getSetting(key: string) {
    const [r] = await this.rows("SELECT v FROM ss2_settings WHERE k=?", [key]);
    return r ? json<unknown>(r.v) : null;
  }
  async setSetting(key: string, value: unknown, actor: string) {
    await this.exec("REPLACE INTO ss2_settings (k, v, updated_by, updated_at) VALUES (?, ?, ?, ?)", [
      key, JSON.stringify(value), actor, new Date().toISOString(),
    ]);
  }

  async getThumb(mediaId: string) {
    const [r] = await this.rows("SELECT jpeg FROM ss2_thumbs WHERE media_id=?", [mediaId]);
    return r ? Buffer.from(r.jpeg) : null;
  }
  async setThumb(mediaId: string, jpeg: Buffer) {
    await this.exec("REPLACE INTO ss2_thumbs (media_id, jpeg) VALUES (?, ?)", [mediaId, jpeg]);
  }

  async getPost(id: string) {
    const [r] = await this.rows("SELECT * FROM ss2_posts WHERE id=?", [id]);
    return r ? toPost(r) : null;
  }
  async listPosts(status?: PostStatus) {
    const rows = status
      ? await this.rows("SELECT * FROM ss2_posts WHERE status=? ORDER BY created_at DESC", [status])
      : await this.rows("SELECT * FROM ss2_posts ORDER BY created_at DESC");
    return rows.map(toPost);
  }
  async insertPost(p: Post) {
    await this.exec(`INSERT INTO ss2_posts SET id=?, ${POST_SET}`, [p.id, ...postCols(p)]);
  }
  async updatePost(p: Post, expectedStatus: PostStatus) {
    const res = await this.exec(`UPDATE ss2_posts SET ${POST_SET} WHERE id=? AND status=?`, [
      ...postCols(p), p.id, expectedStatus,
    ]);
    return res.affectedRows === 1;
  }

  async addEvent(e: Omit<StatusEvent, "id">) {
    await this.exec(
      "INSERT INTO ss2_events (subject, subject_id, from_status, to_status, actor, note, at) VALUES (?,?,?,?,?,?,?)",
      [e.subject, e.subjectId, e.from, e.to, e.actor, e.note, e.at],
    );
  }
  async listEvents(subjectId: string) {
    const rows = await this.rows("SELECT * FROM ss2_events WHERE subject_id=? ORDER BY id", [subjectId]);
    return rows.map(
      (r): StatusEvent => ({
        id: Number(r.id), subject: r.subject, subjectId: r.subject_id, from: r.from_status,
        to: r.to_status, actor: r.actor, note: r.note, at: r.at,
      }),
    );
  }

  async upsertStats(rows: StatRow[]) {
    for (const r of rows)
      await this.exec(
        `INSERT INTO ss2_post_stats (network, network_id, kind, post_id, published_at, text, url, views, reach, likes, comments, shares, clicks, avg_watch_seconds, watch_ratio, social_actions, fetched_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
         ON DUPLICATE KEY UPDATE kind=VALUES(kind), post_id=VALUES(post_id), published_at=VALUES(published_at), text=VALUES(text), url=VALUES(url),
           views=VALUES(views), reach=VALUES(reach), likes=VALUES(likes), comments=VALUES(comments), shares=VALUES(shares), clicks=VALUES(clicks),
           avg_watch_seconds=VALUES(avg_watch_seconds), watch_ratio=VALUES(watch_ratio), social_actions=VALUES(social_actions), fetched_at=VALUES(fetched_at)`,
        [r.network, r.networkId, r.kind, r.postId, r.publishedAt, r.text.slice(0, 5000), r.url?.slice(0, 1000) ?? null, r.views, r.reach, r.likes,
          r.comments, r.shares, r.clicks, r.avgWatchSeconds, r.watchRatio ?? null, r.socialActions ?? null, r.fetchedAt],
      );
  }
  async listStats(sinceIso: string) {
    const rows = await this.rows("SELECT * FROM ss2_post_stats WHERE published_at >= ? ORDER BY published_at", [sinceIso]);
    const n = (v: unknown) => (v === null || v === undefined ? null : Number(v));
    return rows.map((r): StatRow => ({
      network: r.network, kind: r.kind, networkId: r.network_id, postId: r.post_id, publishedAt: r.published_at, text: r.text, url: r.url,
      views: n(r.views), reach: n(r.reach), likes: n(r.likes), comments: n(r.comments), shares: n(r.shares), clicks: n(r.clicks),
      avgWatchSeconds: n(r.avg_watch_seconds), watchRatio: n(r.watch_ratio), socialActions: n(r.social_actions), fetchedAt: r.fetched_at,
    }));
  }
}
