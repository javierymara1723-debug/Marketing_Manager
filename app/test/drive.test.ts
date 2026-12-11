import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { DriveClient } from "../src/integrations/drive.ts";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const sa = { client_email: "x@y.iam.gserviceaccount.com", private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString() };
const F = "application/vnd.google-apps.folder";

test("listMedia walks subfolders and returns media oldest first", async () => {
  const tree: Record<string, any[]> = {
    root: [
      { id: "a", name: "a.jpg", mimeType: "image/jpeg", size: "10", createdTime: "2026-01-03T00:00:00Z" },
      { id: "sub1", name: "Jobs", mimeType: F },
      { id: "sub2", name: "Drone", mimeType: F },
    ],
    sub1: [
      { id: "b", name: "b.mp4", mimeType: "video/mp4", size: "20", createdTime: "2026-01-01T00:00:00Z" },
      { id: "deep", name: "Deeper", mimeType: F },
    ],
    sub2: [{ id: "c", name: "c.mov", mimeType: "video/quicktime", createdTime: "2026-01-02T00:00:00Z" }],
    deep: [{ id: "d", name: "d.png", mimeType: "image/png", size: "5", createdTime: "2026-01-04T00:00:00Z" }],
  };
  const fake = (async (url: string | URL) => {
    const u = String(url);
    if (u.startsWith("https://oauth2")) return new Response(JSON.stringify({ access_token: "t", expires_in: 3600 }));
    const q = new URL(u).searchParams.get("q")!;
    const parent = q.match(/^'([^']+)'/)![1]!;
    return new Response(JSON.stringify({ files: tree[parent] ?? [] }));
  }) as typeof fetch;
  const files = await new DriveClient(sa, fake).listMedia("root");
  assert.deepEqual(files.map((f) => f.id), ["b", "c", "a", "d"]);
  assert.deepEqual(files.map((f) => f.folders), [["Jobs"], ["Drone"], [], ["Jobs", "Deeper"]]);
  assert.equal(files[1]!.size, null);
  const shallow = await new DriveClient(sa, fake).listMedia("root", 1);
  assert.deepEqual(shallow.map((f) => f.id), ["b", "c", "a"]);
});
