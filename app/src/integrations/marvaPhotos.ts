// Marva Photos jobs as a second media source next to the Drive "Marketing Inbox" (George, Dec 14, 2026).
//
// In Marva Photos the office turns on "Share with Studio" in a finished job's Marketing kit. That needs the homeowner's
// OK for marketing use, recorded in Photos. The Studio reads those jobs through Marva CRM (signed with the same CRM
// receiver id and secret as social inquiries); the CRM passes the request to Photos over its media bridge.
//
// Each shared photo or video shows up to the pipeline exactly like a Drive file, under the folders
// "Marva Photos" / <city> / <roof type>, so it gets the same intake, quality, duplicate and rule checks as Drive
// footage, and George chose that autopilot may use it too (decision, Dec 14, 2026). Only the city comes across, never
// the street address; photos arrive re-encoded without camera or GPS data. Nothing in Photos is changed from here.
import { randomBytes } from "node:crypto";
import type { DriveFile } from "./drive.ts";
import { signCrmRequest } from "../domain/socialInquiry.ts";

export const MARVA_PHOTOS_PREFIX = "marva-photos:";
export const MARVA_PHOTOS_FOLDER = "Marva Photos";
export const CRM_PHOTO_JOBS_URL = "https://crm.marvaroofing.com/api/integrations/social/photo-jobs";
export const CRM_PHOTO_MEDIA_URL = "https://crm.marvaroofing.com/api/integrations/social/photo-media";
/** How long one job list is reused (intake and reels ask often). */
const LIST_CACHE_MS = 10 * 60e3;
const UUID = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;

export interface MarvaPhotosJob {
  id: string;
  city: string;
  system: string;
  roofFolder: string | null;
  sharedAt: string | null;
  files: { id: string; name: string; mimeType: string; size: number | null; md5: string | null; createdTime: string; stage: string | null }[];
}

export const isMarvaPhotosId = (id: string) => id.startsWith(MARVA_PHOTOS_PREFIX);

/** Shared Photos jobs as Drive-shaped files for the pipeline. */
export function photosJobFiles(jobs: MarvaPhotosJob[]): DriveFile[] {
  const out: DriveFile[] = [];
  for (const job of jobs) {
    const city = String(job.city ?? "").replace(/[^\p{L}\p{N} .'-]+/gu, "").trim().slice(0, 60);
    const folders = [MARVA_PHOTOS_FOLDER, ...(city ? [city] : []), ...(job.roofFolder ? [String(job.roofFolder).slice(0, 40)] : [])];
    for (const f of job.files ?? []) {
      if (!UUID.test(f.id) || !/^(image\/jpeg|video\/(mp4|quicktime))$/.test(f.mimeType)) continue;
      out.push({
        id: MARVA_PHOTOS_PREFIX + f.id.toLowerCase(),
        name: String(f.name ?? "Marva Photos file").replace(/[\x00-\x1f/\\]+/g, " ").slice(0, 180),
        mimeType: f.mimeType,
        size: typeof f.size === "number" ? f.size : null,
        createdTime: f.createdTime,
        md5: typeof f.md5 === "string" && /^[a-f0-9]{32}$/.test(f.md5) ? f.md5 : null,
        folders,
      });
    }
  }
  return out;
}

export interface MarvaPhotosDeps {
  /** The Studio's CRM receiver id and secret, or null while the Studio is not linked to the CRM. */
  credentials: () => Promise<{ subscriberId: string; secret: string } | null>;
  fetch?: typeof fetch;
  now?: () => number;
  log?: (m: string) => void;
}

export class MarvaPhotosClient {
  private d: MarvaPhotosDeps;
  private cache: { at: number; jobs: MarvaPhotosJob[] } | null = null;
  constructor(d: MarvaPhotosDeps) { this.d = d; }
  private now() { return (this.d.now ?? Date.now)(); }

  private async post(url: string, payload: object): Promise<Response | null> {
    const creds = await this.d.credentials();
    if (!creds) return null;
    const body = JSON.stringify(payload);
    const headers = signCrmRequest(creds.subscriberId, creds.secret, body, String(this.now()), randomBytes(24).toString("hex"));
    return (this.d.fetch ?? fetch)(url, { method: "POST", headers, body, redirect: "error", signal: AbortSignal.timeout(15 * 60e3) });
  }

  /** Jobs the office shared with the Studio. Empty while the Studio is not linked to the CRM. */
  async jobs(force = false): Promise<MarvaPhotosJob[]> {
    if (!force && this.cache && this.now() - this.cache.at < LIST_CACHE_MS) return this.cache.jobs;
    const res = await this.post(CRM_PHOTO_JOBS_URL, {});
    if (!res) return [];
    if (!res.ok) throw new Error(`Marva Photos jobs: CRM answered ${res.status}`);
    const data = (await res.json()) as { jobs?: MarvaPhotosJob[] };
    const jobs = Array.isArray(data.jobs) ? data.jobs : [];
    this.cache = { at: this.now(), jobs };
    return jobs;
  }

  async files(): Promise<DriveFile[]> { return photosJobFiles(await this.jobs()); }

  async download(fileId: string): Promise<Buffer> {
    const id = fileId.slice(MARVA_PHOTOS_PREFIX.length);
    if (!isMarvaPhotosId(fileId) || !UUID.test(id)) throw new Error("Not a Marva Photos file.");
    const res = await this.post(CRM_PHOTO_MEDIA_URL, { id });
    if (!res) throw new Error("The Studio isn't linked to the CRM, so Marva Photos files can't be read.");
    if (!res.ok) throw new Error(`Marva Photos file: CRM answered ${res.status}`);
    return Buffer.from(await res.arrayBuffer());
  }
}

/** The Drive client with Marva Photos jobs added: listed after the inbox files, downloaded through the CRM. */
export function withMarvaPhotos<T extends { listMedia(folderId: string): Promise<DriveFile[]>; download(fileId: string): Promise<Buffer> }>(
  drive: T, photos: MarvaPhotosClient, inboxFolderId: string, log: (m: string) => void = () => {},
): T {
  return new Proxy(drive, {
    get(target, prop, receiver) {
      if (prop === "listMedia")
        return async (folderId: string) => {
          const inbox = await target.listMedia(folderId);
          if (folderId !== inboxFolderId) return inbox;
          // A CRM or Photos outage never stops the Drive inbox.
          const extra = await photos.files().catch((err) => { log(`Marva Photos jobs skipped: ${(err as Error).message}`); return [] as DriveFile[]; });
          return [...inbox, ...extra];
        };
      if (prop === "download")
        return (fileId: string) => (isMarvaPhotosId(fileId) ? photos.download(fileId) : target.download(fileId));
      const v = Reflect.get(target, prop, receiver);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}
