/** Scoped desktop intake. All Clip Prep footage is local-only and held until a person reviews it. */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { Repository } from "./db/repository.ts";
import type { Studio } from "./domain/studio.ts";
import type { MediaItem } from "./domain/types.ts";
import { openToken, sealToken } from "./integrations/youtube.ts";
import { FOLDER_MIME } from "./integrations/driveClips.ts";
import { judgeInspection, type Inspection } from "./domain/mediaQuality.ts";

export const CLIP_PREP_ROOT = "1V7NfQ7PxOH1-SsSdVNrAsor-3tW9Lec4";
export const CLIP_PREP_HOLD = "Review needed: Open Clip Prep review and inspect this locally analyzed clip before use. Upload approval is not posting approval.";
export const CLIP_SYSTEMS = [
  { id: "standing_seam", name: "Standing Seam", folderId: "1wOvz_TmWStJuviDMuQal9O0tiTdfIRyk", studioSystem: "metal" },
  { id: "exposed_metal", name: "Exposed Fastener Metal", folderId: null, studioSystem: "metal" },
  { id: "stone_coated", name: "Stone Coated Metal", folderId: "1HNrmpvfUMLOx-yav9UbtUwJG-r8LkP_J", studioSystem: "stone_coated" },
  { id: "tpo", name: "TPO", folderId: "1K1PVOzq2viFptObQGfPrWWyPXrNf_X81", studioSystem: "tpo" },
  { id: "modified_bitumen", name: "Modified Self-Adhered ", folderId: "1-31xRCjiDgwivyu7yEY7IR1i_jqQbp-1", studioSystem: "flat" },
  { id: "shingles", name: "Shingles", folderId: null, studioSystem: "shingles" },
  { id: "tile", name: "Tile", folderId: null, studioSystem: "tile" },
  { id: "coatings", name: "Roof Coatings", folderId: null, studioSystem: null },
  { id: "construction", name: "Construction", folderId: null, studioSystem: "other" },
] as const;
const roofIds = CLIP_SYSTEMS.map((s) => s.id) as [typeof CLIP_SYSTEMS[number]["id"], ...typeof CLIP_SYSTEMS[number]["id"][]];
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
// ss2_settings.k is VARCHAR(64). Keep the complete SHA-256 and hash the namespace
// inside it; adding a prefix outside the digest silently truncates keys on some MySQL hosts.
const key = (part: string, id: string) => digest(`clip-prep:v1:${part}:${id}`);
const same = (a: string, b: string) => {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};
const sha = z.string().regex(/^[a-f0-9]{64}$/);
export const ClipManifestSchema = z.object({
  schemaVersion: z.literal(1), clipId: sha, sourceSHA256: sha, sourceAssetId: z.string().min(1).max(250),
  representation: z.enum(["original", "edited"]), sourceCaptureDate: z.string().datetime({ offset: true }).nullable().default(null),
  startSeconds: z.number().finite().min(0), endSeconds: z.number().finite().positive(),
  roofSystem: z.enum(roofIds), workType: z.string().min(1).max(80),
  fileName: z.string().min(5).max(180).regex(/^[A-Za-z0-9][A-Za-z0-9 _.-]*\.mp4$/i).refine((n) => !n.includes(".."), "Unsafe filename"),
  byteCount: z.number().int().positive().max(1024 ** 3), md5: z.string().regex(/^[a-f0-9]{32}$/), sha256: sha,
  width: z.number().int().min(1).max(16384), height: z.number().int().min(1).max(16384),
  fps: z.number().finite().positive().max(240), duration: z.number().finite().min(2.5).max(120),
  recipeVersion: z.string().min(1).max(80), analysisPolicy: z.literal("local_only"), reviewedByUser: z.literal(true),
}).strict().superRefine((m, c) => {
  if (m.endSeconds <= m.startSeconds || Math.abs(m.endSeconds - m.startSeconds - m.duration) > 0.5) c.addIssue({ code: "custom", message: "Clip interval does not match duration." });
});
export type ClipManifest = z.infer<typeof ClipManifestSchema>;
export interface ClipRecord {
  manifest: ClipManifest; owner: string; deviceId: string; at: string;
  status: "awaiting_upload" | "studio_review" | "available_in_studio";
  method: "direct" | "drive_desktop"; relativePath: string; parentId?: string; driveFileId?: string;
  uploadSealed?: string; uploadAt?: string; mediaId?: string;
  admission?: { actor: string; at: string; system: string; standingSeam: boolean; allowAutopilot: boolean; description: string; complete: boolean };
}
interface Pairing { deviceName: string; codeHash: string; userCode: string; expires: number; owner?: string; tokenSealed?: string; deviceId?: string }
export interface ClipDevice { id: string; name: string; owner: string; expires: number; revoked?: boolean }
export interface ClipReadDrive {
  fileInfo(id: string): Promise<any>; namedChildren(parent: string, name: string): Promise<any[]>;
  stream?(id: string, range?: string): Promise<Response>;
}
export interface ClipWriteDrive extends ClipReadDrive {
  ensureFolder(parent: string, name: string): Promise<any>; allocateId(): Promise<string>;
  startUpload(file: { id: string; name: string; parent: string; bytes: number; clipId: string; roofSystem: string }): Promise<string>;
}
export interface ClipPrepDeps {
  repo: Repository; studio: Studio; secret: string; publicUrl: string; rootId: string;
  readDrive: ClipReadDrive; writeDrive(): Promise<ClipWriteDrive | null>;
  now?: () => number;
  /** Production uses a database advisory lock to cover overlapping Node workers. */
  withMutationLock?: <T>(work: () => Promise<T>) => Promise<T>;
  /** Upload/quality-check only after a signed-in person requests admission; no cloud vision. */
  inspect?: (fileId: string, manifest: ClipManifest) => Promise<{ sourceId: string; duration: number; qualityIssue?: string }>;
}
export class ClipPrepError extends Error {
  statusCode: number;
  constructor(code: number, message: string) { super(message); this.statusCode = code; }
}
const fail = (code: number, message: string): never => { throw new ClipPrepError(code, message); };

/** The renderer must inspect the exact exported bytes, even if Drive changes after metadata verification. */
export async function inspectClipDownload(bytes: Buffer, manifest: ClipManifest, renderer: {
  upload(bytes: Buffer): Promise<{ sourceId: string; duration: number }>;
  inspect(sourceId: string): Promise<Inspection | null>;
}): Promise<{ sourceId: string; duration: number; qualityIssue?: string }> {
  if (bytes.length !== manifest.byteCount || createHash("sha256").update(bytes).digest("hex") !== manifest.sha256)
    return fail(409, "The downloaded clip no longer matches the verified export. Leave it in review and restore the correct Drive file.");
  const source = await renderer.upload(bytes);
  const report = await renderer.inspect(source.sourceId);
  if (!report || report.isImage) return { sourceId: source.sourceId, duration: source.duration, qualityIssue: "Studio's video quality check is unavailable. Try again when the video server is ready." };
  return { sourceId: source.sourceId, duration: source.duration, qualityIssue: judgeInspection(report).skip ?? undefined };
}
export const clipMonth = (date: string | null) => {
  if (!date) return "Undated";
  const f = new Intl.DateTimeFormat("en-US", { timeZone: "America/Chicago", year: "numeric", month: "2-digit" }).formatToParts(new Date(date));
  const year = f.find((p) => p.type === "year")!.value;
  const month = f.find((p) => p.type === "month")!.value;
  return `${year}-${month} ${new Intl.DateTimeFormat("en-US", { timeZone: "America/Chicago", month: "long" }).format(new Date(date))}`;
};

/** A durable origin lookup. Never infer local review permission merely from a folder name. */
export async function clipPrepRecord(repo: Repository, media: Pick<MediaItem, "driveFileId" | "name">): Promise<ClipRecord | null> {
  const id = await repo.getSetting(key("file", media.driveFileId)) ?? await repo.getSetting(key("name", media.name));
  if (typeof id !== "string") return null;
  return await repo.getSetting(key("clip", id)) as ClipRecord | null;
}
export async function isClipPrep(repo: Repository, media: Pick<MediaItem, "driveFileId" | "name">): Promise<boolean> {
  return isClipPrepFilename(media.name) || !!await clipPrepRecord(repo, media) || await repo.getSetting(key("quarantine", media.driveFileId)) === true;
}
/** Drive Desktop cannot set Drive properties. Match the whole native name, not a
 * broad prefix: the ordinary archive already contains files named mcp_video-….mov.
 * This marker preserves local-only treatment after a database restore.
 */
export function isClipPrepFilename(name: string): boolean {
  return /^MCP_(?:\d{4}-\d{2}-\d{2}|Undated)_(?:Shingles|Standing-Seam|Exposed-Fastener-Metal|Stone-Coated-Metal|Tile|TPO|Self-Adhered-Modified-Bitumen|Roof-Coatings|Construction)_\d+-\d+_[a-f0-9]{12}\.mp4$/.test(name);
}
export async function quarantineClipPrep(repo: Repository, fileId: string) {
  await repo.setSetting(key("quarantine", fileId), true, "clip-prep");
}
/** Reconcile a review hold after a crash between its ordinary Studio transitions. */
export async function holdClipPrep(studio: Studio, item: MediaItem): Promise<MediaItem> {
  let current = item;
  if (current.status === "new" || current.status === "failed") current = await studio.startAnalysis(current.id);
  if (current.status === "analyzing") current = await studio.finishAnalysis(current.id, {
    keep: false, score: 0, description: "Locally prepared SSD clip; visual review required.", roofSystem: current.roofSystem, reason: CLIP_PREP_HOLD,
  });
  return current;
}

export class ClipPrep {
  private d: ClipPrepDeps;
  private writing: Promise<unknown> = Promise.resolve();
  constructor(d: ClipPrepDeps) { this.d = d; }
  private now() { return this.d.now?.() ?? Date.now(); }
  private stamp() { return new Date(this.now()).toISOString(); }
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.writing.catch(() => {}).then(() => this.d.withMutationLock ? this.d.withMutationLock(fn) : fn()); this.writing = next; return next;
  }
  async pair(deviceName: string) {
    const pairingId = randomUUID(), deviceCode = randomBytes(32).toString("hex"), expires = this.now() + 10 * 60e3;
    const userCode = randomBytes(4).toString("hex").toUpperCase();
    await this.d.repo.setSetting(key("pair", pairingId), { deviceName, codeHash: digest(deviceCode), userCode, expires } satisfies Pairing, "clip-prep");
    return { pairingId, deviceCode, userCode, expiresAt: new Date(expires).toISOString(), verificationUrl: `${this.d.publicUrl.replace(/\/$/, "")}/clip-prep/connect?pairing=${pairingId}` };
  }
  async pairingInfo(id: string) {
    const p = await this.pairing(id);
    return { deviceName: p.deviceName, userCode: p.userCode, approved: !!p.owner, expiresAt: new Date(p.expires).toISOString() };
  }
  private async pairing(id: string): Promise<Pairing> {
    const p = await this.d.repo.getSetting(key("pair", id)) as Pairing | null;
    if (!p || p.expires <= this.now()) return fail(410, "This connection request expired. Start Connect Studio again on the Mac.");
    return p;
  }
  async approvePair(id: string, owner: string, userCode: string) {
    return this.serial(async () => {
      const p = await this.pairing(id);
      if (!same(p.userCode, userCode)) return fail(422, "The code does not match this Mac's request.");
      if (p.owner) return { approved: true };
      const token = randomBytes(32).toString("hex"), deviceId = randomUUID();
      await this.d.repo.setSetting(key("device", token), { id: deviceId, name: p.deviceName, owner, expires: this.now() + 90 * 86400e3 } satisfies ClipDevice, owner);
      await this.d.repo.setSetting(key("pair", id), { ...p, owner, deviceId, tokenSealed: sealToken(token, this.d.secret) }, owner);
      return { approved: true };
    });
  }
  async pollPair(id: string, deviceCode: string) {
    const p = await this.pairing(id);
    if (!same(p.codeHash, digest(deviceCode))) return fail(401, "Invalid connection request.");
    if (!p.tokenSealed) return { status: "pending" as const };
    const accessToken = openToken(p.tokenSealed, this.d.secret);
    const device = await this.authenticate(accessToken);
    return { status: "approved" as const, accessToken, expiresAt: new Date(device.expires).toISOString() };
  }
  async authenticate(token: string): Promise<ClipDevice> {
    if (!/^[a-f0-9]{64}$/.test(token)) return fail(401, "Connect this Mac to Studio first.");
    const d = await this.d.repo.getSetting(key("device", token)) as ClipDevice | null;
    if (!d || d.revoked || d.expires <= this.now()) return fail(401, "Studio connection expired or was disconnected. Connect again.");
    return d;
  }
  async revoke(token: string) {
    const d = await this.authenticate(token);
    await this.d.repo.setSetting(key("device", token), { ...d, revoked: true }, d.owner);
    return { disconnected: true };
  }
  async configuration() {
    let issue: string | undefined;
    let direct = false;
    const root = await this.d.readDrive.fileInfo(this.d.rootId).catch(() => null);
    if (!root || root.mimeType !== FOLDER_MIME || root.trashed) issue = "Studio cannot read the Marva Roofing folder. Restore its existing Drive access before uploading.";
    else {
      const writer = await this.d.writeDrive();
      if (!writer) issue = "Direct upload needs Studio's Google Drive connection. You can use the existing Google Drive desktop folder instead.";
      else {
        const w = await writer.fileInfo(this.d.rootId).catch(() => null);
        direct = !!w && w.mimeType === FOLDER_MIME && !w.trashed && w.capabilities?.canAddChildren === true;
        if (direct) {
          const folders = await Promise.all(CLIP_SYSTEMS.filter((s) => s.folderId).map((s) => writer.fileInfo(s.folderId!).catch(() => null)));
          direct = folders.every((f) => f && !f.trashed && f.mimeType === FOLDER_MIME && f.parents?.includes(this.d.rootId) && f.capabilities?.canAddChildren === true);
        }
        if (!direct) issue = "Studio's limited Google authorization cannot write this existing folder. Choose Marva Roofing in Google Drive for desktop; completion is verified remotely.";
      }
    }
    return { version: 1, rootFolderId: this.d.rootId, rootFolderName: root?.name ?? "Marva Roofing", roofSystems: CLIP_SYSTEMS, directUploadAvailable: direct, desktopUploadAvailable: !!root && root.mimeType === FOLDER_MIME && !root.trashed, uploadIssue: issue, analysisPolicy: "local_only" as const };
  }
  private async record(id: string, device?: ClipDevice): Promise<ClipRecord> {
    const r = await this.d.repo.getSetting(key("clip", id)) as ClipRecord | null;
    if (!r || (device && r.owner !== device.owner)) return fail(404, "Clip not found for this Studio account.");
    return r;
  }
  private async save(r: ClipRecord) { await this.d.repo.setSetting(key("clip", r.manifest.clipId), r, r.owner); }
  private async index(r: ClipRecord) {
    const id = r.manifest.clipId;
    await this.d.repo.setSetting(key("name", r.manifest.fileName), id, r.owner);
    await this.d.repo.setSetting(key("output", r.manifest.sha256), id, r.owner);
    if (await this.d.repo.getSetting(key("indexed", id)) === true) return;
    let page = Number(await this.d.repo.getSetting("cp_page_count") ?? 1) - 1;
    let ids = (await this.d.repo.getSetting(`cp_page_${page}`) ?? []) as string[];
    if (ids.length >= 256 && !ids.includes(id)) { page++; ids = (await this.d.repo.getSetting(`cp_page_${page}`) ?? []) as string[]; }
    if (!ids.includes(id)) await this.d.repo.setSetting(`cp_page_${page}`, [...ids, id], r.owner);
    await this.d.repo.setSetting("cp_page_count", page + 1, r.owner);
    await this.d.repo.setSetting(key("indexed", id), true, r.owner);
  }
  private response(r: ClipRecord) {
    return { clipId: r.manifest.clipId, status: r.status, fileName: r.manifest.fileName, relativePath: r.relativePath, driveFileId: r.driveFileId, mediaId: r.mediaId ? String(r.mediaId) : undefined, uploadMethod: r.method,
      uploadUrl: r.status === "awaiting_upload" && r.uploadSealed ? openToken(r.uploadSealed, this.d.secret) : undefined,
      reviewUrl: `${this.d.publicUrl.replace(/\/$/, "")}/clip-prep/review`,
    };
  }
  async get(id: string, device: ClipDevice) { return this.response(await this.record(id, device)); }
  async create(value: unknown, device: ClipDevice) {
    const manifest = ClipManifestSchema.parse(value);
    return this.serial(async () => {
      const exists = await this.d.repo.getSetting(key("clip", manifest.clipId)) as ClipRecord | null;
      if (exists) {
        if (exists.owner !== device.owner) return fail(409, "This clip is registered by another account.");
        if (JSON.stringify(exists.manifest) !== JSON.stringify(manifest)) return fail(409, "This clip ID already has different content or settings. Restore its original recipe or create a new clip ID.");
        await this.index(exists);
        return this.response(exists);
      }
      const named = await this.d.repo.getSetting(key("name", manifest.fileName));
      if (named) return fail(409, "A different clip already uses this name. Include a unique clip identifier.");
      const duplicate = await this.d.repo.getSetting(key("output", manifest.sha256));
      if (duplicate) return fail(409, "These exact clip bytes are already registered. Resume the earlier clip rather than upload another copy.");
      const cfg = await this.configuration();
      if (!cfg.desktopUploadAvailable) return fail(409, cfg.uploadIssue!);
      const system = CLIP_SYSTEMS.find((s) => s.id === manifest.roofSystem)!;
      const r: ClipRecord = { manifest, owner: device.owner, deviceId: device.id, at: this.stamp(), status: "awaiting_upload", method: cfg.directUploadAvailable ? "direct" : "drive_desktop", relativePath: `${system.name}/${clipMonth(manifest.sourceCaptureDate)}/${manifest.fileName}` };
      // Persist origin before any bytes can appear in the watched Drive tree.
      await this.save(r);
      await this.index(r);
      if (r.method === "direct") await this.start(r);
      return this.response(r);
    });
  }
  private async parent(r: ClipRecord, drive: ClipReadDrive, create = false): Promise<string> {
    const system = CLIP_SYSTEMS.find((s) => s.id === r.manifest.roofSystem)!;
    let roof: any;
    if (system.folderId) {
      roof = await drive.fileInfo(system.folderId);
      if (!roof.parents?.includes(this.d.rootId)) return fail(409, "The configured roof folder moved outside Marva Roofing. Resolve the destination before uploading.");
    } else {
      const matches = await drive.namedChildren(this.d.rootId, system.name);
      if (matches.length > 1) return fail(409, "More than one roof folder has this name. Resolve the duplicate folders first.");
      roof = matches[0];
      if (!roof && create) roof = await (drive as ClipWriteDrive).ensureFolder(this.d.rootId, system.name);
    }
    if (!roof || roof.mimeType !== FOLDER_MIME || roof.trashed) return fail(409, "The roof folder is not available in Drive yet. Wait for desktop sync, then Verify again.");
    const month = clipMonth(r.manifest.sourceCaptureDate);
    const matches = await drive.namedChildren(roof.id, month);
    if (matches.length > 1) return fail(409, "More than one month folder has this name. Resolve the duplicate folders first.");
    const f = matches[0] ?? (create ? await (drive as ClipWriteDrive).ensureFolder(roof.id, month) : null);
    if (!f || f.mimeType !== FOLDER_MIME || f.trashed) return fail(409, "The month folder has not reached Drive yet. Wait for desktop sync, then Verify again.");
    return f.id;
  }
  private async start(r: ClipRecord) {
    const writer = await this.d.writeDrive();
    if (!writer) return fail(409, "Studio's Google Drive connection is unavailable.");
    r.parentId = await this.parent(r, writer, true);
    if (!r.driveFileId) { r.driveFileId = await writer.allocateId(); await this.save(r); }
    await this.d.repo.setSetting(key("file", r.driveFileId), r.manifest.clipId, r.owner);
    const url = await writer.startUpload({ id: r.driveFileId, name: r.manifest.fileName, parent: r.parentId, bytes: r.manifest.byteCount, clipId: r.manifest.clipId, roofSystem: r.manifest.roofSystem });
    r.uploadSealed = sealToken(url, this.d.secret); r.uploadAt = this.stamp(); await this.save(r);
  }
  async resume(id: string, device: ClipDevice) {
    return this.serial(async () => {
      const r = await this.record(id, device);
      if (r.status !== "awaiting_upload" || r.method !== "direct") return this.response(r);
      // An uncertain completed upload is reconciled before a new session is created.
      if (r.driveFileId) {
        const f = await this.d.readDrive.fileInfo(r.driveFileId).catch((error) => {
          if ((error as { httpStatus?: number }).httpStatus === 404) return null;
          throw error;
        });
        if (f && !f.trashed) return this.verifyRecord(r, r.driveFileId);
      }
      await this.start(r); return this.response(r);
    });
  }
  async verify(id: string, device: ClipDevice, fileId?: string) {
    return this.serial(async () => this.verifyRecord(await this.record(id, device), fileId));
  }
  private async verifyRecord(r: ClipRecord, fileId?: string) {
    const parent = await this.parent(r, this.d.readDrive);
    if (fileId && r.driveFileId && fileId !== r.driveFileId) return fail(409, "Drive file does not match this upload.");
    let file: any;
    const expected = r.driveFileId ?? fileId;
    if (expected) file = await this.d.readDrive.fileInfo(expected);
    else {
      const matches = await this.d.readDrive.namedChildren(parent, r.manifest.fileName);
      if (matches.length !== 1) return fail(409, matches.length ? "Duplicate matching clips exist in Drive; resolve them before verification." : "This clip is not in Drive yet. Wait for desktop sync, then Verify again.");
      file = matches[0];
    }
    const m = r.manifest;
    if (file.trashed || file.mimeType !== "video/mp4" || file.name !== m.fileName || !file.parents?.includes(parent) || Number(file.size) !== m.byteCount || file.md5Checksum !== m.md5 || (file.sha256Checksum && file.sha256Checksum !== m.sha256)) return fail(409, "Drive's file, location, size or checksum does not match. This clip is not verified.");
    r.driveFileId = file.id; r.parentId = parent;
    await this.d.repo.setSetting(key("file", file.id), m.clipId, r.owner);
    // Save the origin before library registration, so any concurrent tick fails closed.
    await this.save(r);
    const system = CLIP_SYSTEMS.find((s) => s.id === m.roofSystem)!;
    let item = await this.d.studio.registerMedia({ driveFileId: file.id, name: m.fileName, mimeType: "video/mp4", roofSystem: system.studioSystem });
    item = await holdClipPrep(this.d.studio, item);
    r.mediaId = item.id;
    r.status = r.admission?.complete && item.status === "selected" ? "available_in_studio" : "studio_review";
    delete r.uploadSealed; await this.save(r);
    return this.response(r);
  }
  async reviewList(owner: string, page = 0) {
    const last = Number(await this.d.repo.getSetting("cp_page_count") ?? 0) - 1;
    if (page > last) return [];
    const ids = await this.d.repo.getSetting(`cp_page_${last - page}`) as string[] | null;
    const records = await Promise.all((ids ?? []).map((id) => this.record(id).catch(() => null)));
    return records.reverse().filter((r): r is ClipRecord => !!r && r.owner === owner && !!r.mediaId).map((r) => ({ ...this.response(r), manifest: r.manifest, admission: r.admission }));
  }
  async preview(id: string, owner: string, range?: string) {
    const r = await this.record(id);
    if (r.owner !== owner || !r.mediaId || !r.driveFileId || !this.d.readDrive.stream) return fail(404, "Clip preview is unavailable.");
    return this.d.readDrive.stream(r.driveFileId, range);
  }
  async admit(id: string, owner: string, input: { visuallyReviewed: true; system: string; standingSeam: boolean; allowAutopilot: boolean; description: string }) {
    return this.serial(async () => {
      const r = await this.record(id);
      if (r.owner !== owner || !r.mediaId || !r.driveFileId || !this.d.inspect) return fail(409, "This verified clip is not ready for review.");
      const destination = CLIP_SYSTEMS.find((s) => s.id === r.manifest.roofSystem)!;
      if (destination.id !== "construction" && destination.id !== "coatings" && input.system !== destination.studioSystem)
        return fail(422, `This roof system does not match the ${destination.name.trim()} destination. The roof category is locked after upload. Leave this clip in review until its Drive folder and saved upload record can be corrected together.`);
      if (r.manifest.roofSystem === "standing_seam" && (!input.standingSeam || input.system !== "metal")) return fail(422, "Confirm that the visible panels are standing seam. If that category is wrong, leave this clip in review; changing its folder and saved upload record together is not available in this version.");
      if (r.manifest.roofSystem === "exposed_metal" && input.standingSeam) return fail(422, "Exposed-fastener metal cannot be admitted as standing seam. Leave this clip in review; changing its folder and saved upload record together is not available in this version.");
      if (input.system !== "metal" && input.standingSeam) return fail(422, "Standing seam must be a metal roof.");
      if (input.system === "other") return fail(422, "Select the specific roof system visible in this construction clip. Footage with no identifiable roof system stays in review.");
      // Drive content is checked again immediately before admission, including its expected destination.
      await this.verifyRecord(r, r.driveFileId);
      const checked = await this.d.inspect(r.driveFileId, r.manifest);
      if (checked.qualityIssue) return fail(422, checked.qualityIssue);
      if (Math.abs(checked.duration - r.manifest.duration) > 0.5) return fail(422, "The inspected video duration does not match the exported interval.");
      const item = await this.d.repo.getMedia(r.mediaId);
      if (!item) return fail(404, "Studio media item is missing.");
      if (item.status !== "rejected" && item.status !== "selected") return fail(409, "Wait for the library item to finish its current operation.");
      // A partially interrupted admission cannot enter an automatic picker.
      r.admission = { actor: owner, at: this.stamp(), system: input.system, standingSeam: input.standingSeam, allowAutopilot: input.allowAutopilot, description: input.description, complete: false };
      await this.save(r);
      if (item.status === "rejected") await this.d.studio.overrideMedia(item.id, true, owner, null, { id: checked.sourceId, duration: checked.duration });
      await this.d.studio.setRoofSystem(item.id, input.system, owner);
      await this.d.studio.describeMedia(item.id, { score: 80, description: input.description });
      r.admission.complete = true; r.status = "available_in_studio"; await this.save(r);
      return this.response(r);
    });
  }
}
