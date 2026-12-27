import { DriveBackupClient } from "./driveBackup.ts";

const API = "https://www.googleapis.com/drive/v3/files";
export const FOLDER_MIME = "application/vnd.google-apps.folder";
const fields = "id,name,mimeType,parents,trashed,size,md5Checksum,sha256Checksum,webViewLink,capabilities(canAddChildren),properties";

/** Human OAuth only. The read-only intake service account never owns uploads. */
export class DriveClipClient extends DriveBackupClient {
  async fileInfo(id: string): Promise<any> {
    return this.json(`${API}/${encodeURIComponent(id)}?fields=${encodeURIComponent(fields)}&supportsAllDrives=true`);
  }
  async namedChildren(parent: string, name: string): Promise<any[]> {
    const escape = (s: string) => s.replace(/[\\']/g, "\\$&");
    const q = `'${escape(parent)}' in parents and name='${escape(name)}' and trashed=false`;
    const u = new URL(API);
    u.searchParams.set("q", q);
    u.searchParams.set("fields", `nextPageToken,files(${fields})`);
    u.searchParams.set("pageSize", "100");
    u.searchParams.set("supportsAllDrives", "true");
    u.searchParams.set("includeItemsFromAllDrives", "true");
    const out: any[] = [];
    do {
      const d = await this.json(u.toString());
      out.push(...(d.files ?? []));
      if (!d.nextPageToken) return out;
      u.searchParams.set("pageToken", d.nextPageToken);
    } while (true);
  }
  async ensureFolder(parent: string, name: string): Promise<any> {
    const found = await this.namedChildren(parent, name);
    if (found.length > 1 || found.some((x) => x.mimeType !== FOLDER_MIME)) throw new Error(`Conflicting Drive entries named ${name}; resolve them before upload.`);
    if (found[0]) return found[0];
    return this.json(`${API}?fields=${encodeURIComponent(fields)}&supportsAllDrives=true`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name, mimeType: FOLDER_MIME, parents: [parent] }),
    });
  }
  async allocateId(): Promise<string> {
    const result = await this.json(`${API}/generateIds?count=1&space=drive&type=files`);
    if (!result.ids?.[0]) throw new Error("Google Drive did not allocate a file identifier.");
    return result.ids[0];
  }
  async startUpload(file: { id: string; name: string; parent: string; bytes: number; clipId: string; roofSystem: string }): Promise<string> {
    const response = await this.fetch(`https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&supportsAllDrives=true&fields=${encodeURIComponent(fields)}`, {
      method: "POST", signal: AbortSignal.timeout(60_000),
      headers: { Authorization: `Bearer ${await this.accessToken()}`, "Content-Type": "application/json", "X-Upload-Content-Type": "video/mp4", "X-Upload-Content-Length": String(file.bytes) },
      body: JSON.stringify({ id: file.id, name: file.name, mimeType: "video/mp4", parents: [file.parent], properties: { marvaClipPrep: file.clipId, analysisPolicy: "local_only", roofSystem: file.roofSystem } }),
    });
    const location = response.headers.get("location");
    if (!response.ok || !location) throw new Error(`Google Drive upload could not start (${response.status}).`);
    const u = new URL(location);
    if (u.protocol !== "https:" || !(u.hostname === "googleapis.com" || u.hostname.endsWith(".googleapis.com"))) throw new Error("Google returned an unexpected upload host.");
    return location;
  }
}
