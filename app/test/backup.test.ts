import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { MemoryRepository } from "../src/db/repository.ts";
import { Backup, BACKUP_DONE_KEY, BACKUP_KEY, BACKUP_LAST_KEY, captionFile } from "../src/backup.ts";
import { BACKED_UP_KEY } from "../src/storage.ts";
import { sealToken } from "../src/integrations/youtube.ts";
import type { Post } from "../src/domain/types.ts";

const SECRET = "x".repeat(40);
const oauth = { clientId: "c", clientSecret: "s", redirectUri: "https://studio/youtube/callback" };
const post = (id: string, over: Partial<Post>): Post => ({
  id, mediaIds: [], platform: "facebook_reel" as Post["platform"], language: "en", status: "scheduled", body: "Body", topicTag: "MetalRoof", sitePath: null, hook: "", title: "", text: "Full text",
  violations: [], mediaRef: null, mediaUrl: null, scheduledFor: "2026-12-09T16:30:00Z", approvedBy: null, approvedAt: null, metricoolPostId: null, error: null,
  createdAt: "2026-12-08T00:00:00Z", updatedAt: "2026-12-08T00:00:00Z", ...over,
});

/** A fake Google: token, folder search/create, resumable upload with Drive's md5. */
function fakeGoogle(opts: { badChecksum?: boolean } = {}) {
  const files: { id: string; name: string; parents: string[]; mime: string; bytes: number }[] = [];
  const calls: string[] = [];
  let n = 0;
  let pending: { name: string; parents: string[]; mime: string } | null = null;
  const f: typeof fetch = async (input, init) => {
    const url = String(input);
    const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
    if (url.startsWith("https://oauth2.googleapis.com/token")) return json({ access_token: "at", expires_in: 3600 });
    calls.push(`${init?.method ?? "GET"} ${url.split("?")[0]}`);
    if (url.includes("/upload/drive/v3/files")) {
      const meta = JSON.parse(String(init!.body));
      pending = { name: meta.name, parents: meta.parents, mime: (init!.headers as Record<string, string>)["X-Upload-Content-Type"]! };
      return new Response("", { status: 200, headers: { location: "https://upload.example/session" } });
    }
    if (url === "https://upload.example/session") {
      const bytes = Buffer.from(init!.body as Uint8Array);
      const id = `f${++n}`;
      files.push({ id, ...pending!, bytes: bytes.length });
      const md5 = opts.badChecksum ? "0" : createHash("md5").update(bytes).digest("hex");
      return json({ id, name: pending!.name, md5Checksum: md5, webViewLink: `https://drive/${id}` });
    }
    if (url.includes("/drive/v3/files?") && (init?.method ?? "GET") === "GET") {
      const q = new URL(url).searchParams.get("q")!;
      const name = /name='([^']+)'/.exec(q)![1];
      const parent = /'([^']+)' in parents/.exec(q)?.[1];
      const hit = files.find((x) => x.mime === "folder" && x.name === name && (!parent || x.parents.includes(parent)));
      return json({ files: hit ? [{ id: hit.id, name: hit.name }] : [] });
    }
    if (url.includes("/drive/v3/files?") && init?.method === "POST") {
      const meta = JSON.parse(String(init.body));
      const id = `d${++n}`;
      files.push({ id, name: meta.name, parents: meta.parents ?? [], mime: "folder", bytes: 0 });
      return json({ id, name: meta.name, webViewLink: `https://drive/folders/${id}` });
    }
    if (/\/drive\/v3\/files\/[^?]+\?/.test(url)) {
      const id = decodeURIComponent(url.split("/files/")[1]!.split("?")[0]!);
      const hit = files.find((x) => x.id === id);
      return hit ? json({ id, name: hit.name }) : json({ error: { message: "File not found" } }, 404);
    }
    throw new Error(`unexpected ${url}`);
  };
  return { fetch: f, files, calls };
}

test("reels that went out are copied once to Drive with captions, then count as backed up", async () => {
  const repo = new MemoryRepository();
  await repo.setSetting("drive_backup_token", sealToken("refresh", SECRET));
  for (const p of [
    post("a", { mediaRef: "job:reel1", platform: "facebook_reel" as Post["platform"] }),
    post("b", { mediaRef: "job:reel1", platform: "tiktok_video" as Post["platform"], scheduledFor: "2026-12-09T16:35:00Z" }),
    post("c", { mediaRef: "job:reel2", status: "published", language: "es", scheduledFor: "2026-12-08T18:00:00Z" }),
    post("d", { mediaRef: "job:reel3", status: "ready_for_review" }), // not sent: not backed up
    post("e", { mediaRef: "source:photo1", platform: "facebook_post" as Post["platform"] }),
  ]) await repo.insertPost(p);
  const g = fakeGoogle();
  const asked: string[] = [];
  const backup = new Backup({ repo, oauth, secret: SECRET, fetch: g.fetch, video: async (ref) => (asked.push(ref), Buffer.from(`video ${ref}`)) });
  const run = (await backup.run()) as { copied: number; waiting: number };
  assert.deepEqual(run, { at: (run as any).at, copied: 2, waiting: 0 });
  assert.deepEqual(asked, ["job:reel2", "job:reel1"]); // oldest first
  const names = g.files.map((f) => f.name);
  assert.ok(names.includes("Marva Social Studio backups"));
  assert.ok(names.includes("2026-12"));
  assert.ok(names.includes("2026-12-08 MetalRoof reel ES reel2.mp4"), names.join(" | "));
  assert.ok(names.some((n) => /2026-12-09 MetalRoof reel EN reel1 captions\.txt/.test(n)));
  assert.deepEqual(new Set((await repo.getSetting(BACKED_UP_KEY)) as string[]), new Set(["reel1", "reel2"]));
  assert.ok((await repo.getSetting(BACKUP_KEY) as any).folderId);
  // Nothing new: nothing copied again.
  const again = (await backup.run()) as { copied: number };
  assert.equal(again.copied, 0);
  assert.equal(g.files.filter((f) => f.name.endsWith(".mp4")).length, 2);
  const v = await backup.view();
  assert.equal(v.reels, 2);
  assert.equal(v.waiting, 0);
  // Photo captions too, when asked.
  await backup.set({ what: "all" }, "george");
  await backup.run();
  assert.equal((await backup.view()).photoPosts, 1);
});

test("a copy whose checksum doesn't match is not counted, and is tried again", async () => {
  const repo = new MemoryRepository();
  await repo.setSetting("drive_backup_token", sealToken("refresh", SECRET));
  await repo.insertPost(post("a", { mediaRef: "job:reel1" }));
  const backup = new Backup({ repo, oauth, secret: SECRET, fetch: fakeGoogle({ badChecksum: true }).fetch, video: async () => Buffer.from("v") });
  await backup.run();
  assert.equal(await repo.getSetting(BACKED_UP_KEY), null);
  assert.deepEqual(await repo.getSetting(BACKUP_DONE_KEY), null);
  assert.match(((await repo.getSetting(BACKUP_LAST_KEY)) as { error: string }).error, /doesn't match/);
});

test("not connected or switched off: nothing happens", async () => {
  const repo = new MemoryRepository();
  await repo.insertPost(post("a", { mediaRef: "job:reel1" }));
  const backup = new Backup({ repo, oauth, secret: SECRET, fetch: async () => { throw new Error("no calls"); }, video: async () => Buffer.from("v") });
  assert.deepEqual(await backup.run(), { skipped: "not connected" });
  await repo.setSetting("drive_backup_token", sealToken("refresh", SECRET));
  await backup.set({ on: false }, "george");
  assert.deepEqual(await backup.run(), { skipped: "off" });
});

test("caption file lists every post of the reel in time order", () => {
  const text = captionFile([
    post("b", { platform: "tiktok_video" as Post["platform"], scheduledFor: "2026-12-09T17:00:00Z", text: "TikTok text" }),
    post("a", { platform: "youtube_short" as Post["platform"], scheduledFor: "2026-12-09T16:00:00Z", title: "Do metal roofs rust?", text: "YT text" }),
  ]);
  assert.ok(text.indexOf("youtube_short") < text.indexOf("tiktok_video"));
  assert.match(text, /Title: Do metal roofs rust\?/);
  assert.match(text, /10:00 AM CT/);
});
