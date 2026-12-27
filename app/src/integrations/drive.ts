// Google Drive intake with a service account (read-only scope). The owner
// shares the "Marketing Inbox" folder (subfolders included) with the service account's email.
// Originals are never modified, moved or deleted.
import { createSign } from "node:crypto";

export interface ServiceAccount {
  client_email: string;
  private_key: string;
}

export interface DriveFile {
  id: string;
  name: string;
  mimeType: string;
  size: number | null;
  createdTime: string;
  /** Drive's checksum of the bytes: two files with the same one are exact copies. */
  md5?: string | null;
  /** Named subfolders between the intake folder and the file. */
  folders?: string[];
  properties?: Record<string, string>;
}

const SCOPE = "https://www.googleapis.com/auth/drive.readonly";
const b64url = (s: string | Buffer) => Buffer.from(s).toString("base64url");

export class DriveClient {
  private sa: ServiceAccount;
  private fetch: typeof fetch;
  private token: { value: string; expires: number } | null = null;
  constructor(sa: ServiceAccount, fetchImpl: typeof fetch = fetch) {
    this.sa = sa;
    this.fetch = fetchImpl;
  }

  private async accessToken(): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    if (this.token && this.token.expires > now + 60) return this.token.value;
    const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
    const claims = b64url(
      JSON.stringify({ iss: this.sa.client_email, scope: SCOPE, aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600 }),
    );
    const signer = createSign("RSA-SHA256");
    signer.update(`${header}.${claims}`);
    const jwt = `${header}.${claims}.${b64url(signer.sign(this.sa.private_key))}`;
    const res = await this.fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: jwt }),
    });
    const data = (await res.json()) as any;
    if (!res.ok) throw new Error(`Google sign-in failed: ${data?.error_description ?? res.status}`);
    this.token = { value: data.access_token, expires: now + Number(data.expires_in ?? 3600) };
    return this.token.value;
  }

  private async get(url: string): Promise<Response> {
    const res = await this.fetch(url, { headers: { Authorization: `Bearer ${await this.accessToken()}` } });
    if (!res.ok) throw Object.assign(new Error(`Drive ${res.status}: ${(await res.text()).slice(0, 200)}`), { httpStatus: res.status });
    return res;
  }

  /** Photos and videos in the folder and its subfolders (up to 3 levels, 100 folders), oldest first. */
  async listMedia(folderId: string, maxDepth = 3, maxFolders = 100): Promise<DriveFile[]> {
    if (!/^[A-Za-z0-9_-]+$/.test(folderId)) throw new Error("Bad folder id");
    const files: DriveFile[] = [];
    const seen = new Set<string>([folderId]);
    let level: { id: string; names: string[] }[] = [{ id: folderId, names: [] }];
    for (let depth = 0; level.length && depth <= maxDepth; depth++) {
      const next: typeof level = [];
      for (const folder of level)
        for (const f of await this.children(folder.id)) {
          if (f.mimeType === "application/vnd.google-apps.folder") {
            if (depth < maxDepth && !seen.has(f.id) && seen.size < maxFolders) {
              seen.add(f.id);
              next.push({ id: f.id, names: [...folder.names, f.name] });
            }
          } else if (f.mimeType.startsWith("image/") || f.mimeType.startsWith("video/"))
            files.push({
              id: f.id, name: f.name, mimeType: f.mimeType, size: f.size ? Number(f.size) : null,
              createdTime: f.createdTime, md5: f.md5Checksum ?? null, folders: folder.names, properties: f.properties,
            });
        }
      level = next;
    }
    return files.sort((a, b) => a.createdTime.localeCompare(b.createdTime));
  }

  /** Audio files directly inside a folder (the music library), by name. */
  async listAudio(folderId: string): Promise<DriveFile[]> {
    if (!/^[A-Za-z0-9_-]+$/.test(folderId)) throw new Error("Bad folder id");
    return (await this.children(folderId, "mimeType contains 'audio/'"))
      .map((f) => ({ id: f.id, name: f.name, mimeType: f.mimeType, size: f.size ? Number(f.size) : null, createdTime: f.createdTime, md5: f.md5Checksum ?? null }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  private async children(folderId: string, kinds = "mimeType = 'application/vnd.google-apps.folder' or mimeType contains 'image/' or mimeType contains 'video/'"): Promise<any[]> {
    const out: any[] = [];
    let pageToken: string | undefined;
    do {
      const u = new URL("https://www.googleapis.com/drive/v3/files");
      u.searchParams.set(
        "q",
        `'${folderId}' in parents and trashed = false and (${kinds})`,
      );
      u.searchParams.set("fields", "nextPageToken, files(id, name, mimeType, size, createdTime, md5Checksum, properties)");
      u.searchParams.set("pageSize", "200");
      u.searchParams.set("supportsAllDrives", "true");
      u.searchParams.set("includeItemsFromAllDrives", "true");
      if (pageToken) u.searchParams.set("pageToken", pageToken);
      const data = (await (await this.get(u.toString())).json()) as any;
      out.push(...(data.files ?? []));
      pageToken = data.nextPageToken;
    } while (pageToken);
    return out;
  }

  /** Name and link of the inbox folder, so people know which folder the app reads. */
  async folderInfo(folderId: string): Promise<{ name: string; link: string }> {
    const u = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(folderId)}?fields=name,webViewLink&supportsAllDrives=true`;
    const d = (await (await this.get(u)).json()) as { name: string; webViewLink: string };
    return { name: d.name, link: d.webViewLink };
  }

  async download(fileId: string): Promise<Buffer> {
    const res = await this.get(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true`);
    return Buffer.from(await res.arrayBuffer());
  }

  /** Read-only metadata used to verify Clip Prep uploads with the Studio's own identity. */
  async fileInfo(fileId: string): Promise<any> {
    return (await this.get(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?fields=id,name,mimeType,size,md5Checksum,sha256Checksum,parents,trashed,properties,webViewLink&supportsAllDrives=true`)).json();
  }

  async namedChildren(parent: string, name: string): Promise<any[]> {
    const escape = (s: string) => s.replace(/[\\']/g, "\\$&");
    const u = new URL("https://www.googleapis.com/drive/v3/files");
    u.searchParams.set("q", `'${escape(parent)}' in parents and trashed=false and name='${escape(name)}'`);
    u.searchParams.set("fields", "nextPageToken,files(id,name,mimeType,size,md5Checksum,sha256Checksum,parents,properties)");
    u.searchParams.set("pageSize", "100");
    u.searchParams.set("supportsAllDrives", "true");
    u.searchParams.set("includeItemsFromAllDrives", "true");
    const out: any[] = [];
    do {
      const d = await (await this.get(u.toString())).json() as any;
      out.push(...(d.files ?? []));
      if (!d.nextPageToken) return out;
      u.searchParams.set("pageToken", d.nextPageToken);
    } while (true);
  }

  async stream(fileId: string, range?: string): Promise<Response> {
    const headers: Record<string, string> = { Authorization: `Bearer ${await this.accessToken()}` };
    if (range && /^bytes=\d*-\d*$/.test(range)) headers.Range = range;
    const response = await this.fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true`, { headers, signal: AbortSignal.timeout(120_000) });
    if (!response.ok) throw new Error(`Drive preview ${response.status}`);
    return response;
  }
}
