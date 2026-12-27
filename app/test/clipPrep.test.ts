import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { MemoryRepository } from "../src/db/repository.ts";
import { Studio } from "../src/domain/studio.ts";
import { ClipPrep, CLIP_PREP_ROOT, CLIP_SYSTEMS, ClipManifestSchema, clipMonth, clipPrepRecord, inspectClipDownload, isClipPrepFilename, isClipPrep, type ClipManifest } from "../src/clipPrep.ts";
import { FOLDER_MIME, DriveClipClient } from "../src/integrations/driveClips.ts";
import { Pipeline } from "../src/pipeline.ts";
import { FOOTAGE_KEY, LOOK_VERSION } from "../src/domain/footage.ts";
import { buildApp } from "../src/web/app.ts";
import { COOKIE, makeSession } from "../src/web/auth.ts";
import { withClipPrepLock } from "../src/db/clipPrepLock.ts";

const secret = "test-only-clip-prep-secret".repeat(2);
/** Model the production schema even when tests do not have a MariaDB server. */
class SchemaRepository extends MemoryRepository {
  override async getSetting(key: string) {
    assert.ok(key.length <= 64, `Settings lookup key exceeds ss2_settings.k VARCHAR(64): ${key.length}`);
    return super.getSetting(key);
  }
  override async setSetting(key: string, value: unknown) {
    assert.ok(key.length <= 64, `Settings write key exceeds ss2_settings.k VARCHAR(64): ${key.length}`);
    return super.setSetting(key, value);
  }
}
function manifest(over: Partial<ClipManifest> = {}): ClipManifest {
  return { schemaVersion: 1, clipId: "a".repeat(64), sourceSHA256: "b".repeat(64), sourceAssetId: "photos-source-id", representation: "original", sourceCaptureDate: "2026-12-12T18:05:00Z", startSeconds: 30, endSeconds: 50, roofSystem: "tpo", workType: "installation", fileName: "TPO-source-clip-a.mp4", byteCount: 10000, md5: "c".repeat(32), sha256: "d".repeat(64), width: 1920, height: 1080, fps: 30, duration: 20, recipeVersion: "1", analysisPolicy: "local_only", reviewedByUser: true, ...over };
}
function harness(direct = false) {
  const repo = new SchemaRepository(), studio = new Studio(repo);
  let now = Date.parse("2026-12-27T18:00:00Z"), uploads = 0, sequence = 0, cloudCalls = 0, inspected = 0;
  const files = new Map<string, any>([[CLIP_PREP_ROOT, { id: CLIP_PREP_ROOT, name: "Marva Roofing", mimeType: FOLDER_MIME, parents: [], capabilities: { canAddChildren: true } }]]);
  for (const s of CLIP_SYSTEMS) if (s.folderId) files.set(s.folderId, { id: s.folderId, name: s.name, mimeType: FOLDER_MIME, parents: [CLIP_PREP_ROOT], capabilities: { canAddChildren: true } });
  const read = {
    fileInfo: async (id: string) => { const f = files.get(id); if (!f) throw Object.assign(Error("Drive 404"), { httpStatus: 404 }); return structuredClone(f); },
    namedChildren: async (parent: string, name: string) => [...files.values()].filter((f) => f.parents?.includes(parent) && f.name === name).map((f) => structuredClone(f)),
    stream: async () => new Response("fake test media", { headers: { "content-type": "video/mp4" } }),
  };
  const writer = {
    ...read,
    ensureFolder: async (parent: string, name: string) => { const old = await read.namedChildren(parent, name); if (old[0]) return old[0]; const f = { id: `folder-${++sequence}`, name, mimeType: FOLDER_MIME, parents: [parent], capabilities: { canAddChildren: true } }; files.set(f.id, f); return f; },
    allocateId: async () => `allocated-${++sequence}`,
    startUpload: async () => { uploads++; return "https://www.googleapis.com/upload/drive/v3/files?upload_id=test-only"; },
  };
  const deps = { repo, studio, secret, publicUrl: "https://studio-staging.marvaroofing.com", rootId: CLIP_PREP_ROOT, readDrive: read, writeDrive: async () => direct ? writer : null, now: () => now, inspect: async () => { inspected++; return { sourceId: "test_source_aaaaaaaaaaaaa", duration: 20 }; } };
  const clip = new ClipPrep(deps);
  const pipeline = new Pipeline({
    studio, repo, folderId: CLIP_PREP_ROOT,
    drive: { listMedia: async () => [...files.values()].filter((f) => f.mimeType === "video/mp4").map((f) => ({ id: f.id, name: f.name, mimeType: f.mimeType, size: Number(f.size), createdTime: "2026-12-27T18:00:00Z", md5: f.md5Checksum, properties: f.properties })), download: async () => Buffer.from("fixture") },
    renderer: { upload: async () => { throw Error("Unexpected renderer upload before admission"); }, frames: async () => { throw Error("Local-only clip frames must never reach cloud vision"); }, submit: async () => "fixture", job: async () => ({ jobId: "fixture", status: "done", error: null, duration: 20, publicUrl: null }), publishRef: async () => "https://example.test/test.mp4" },
    judge: { judge: async () => { cloudCalls++; throw Error("Unexpected cloud selection"); } }, footage: { look: async () => { cloudCalls++; throw Error("Unexpected cloud footage look"); } },
    writer: { write: async () => { throw Error("Unexpected drafting"); } }, metricool: { createPost: async () => { throw Error("No posting from Clip Prep"); }, getStatus: async () => "PENDING" },
  });
  const complete = async (m: ClipManifest, id = `desktop-${++sequence}`) => {
    const system = CLIP_SYSTEMS.find((s) => s.id === m.roofSystem)!;
    const roof = system.folderId ? files.get(system.folderId) : await writer.ensureFolder(CLIP_PREP_ROOT, system.name);
    const month = await writer.ensureFolder(roof.id, clipMonth(m.sourceCaptureDate));
    files.set(id, { id, name: m.fileName, mimeType: "video/mp4", size: String(m.byteCount), md5Checksum: m.md5, sha256Checksum: m.sha256, parents: [month.id] }); return id;
  };
  const device = async () => { const p = await clip.pair("George’s Mac"); await clip.approvePair(p.pairingId, "george", p.userCode); const result = await clip.pollPair(p.pairingId, p.deviceCode); assert.equal(result.status, "approved"); const token = result.accessToken!; return { token, device: await clip.authenticate(token), pair: p }; };
  return { repo, studio, clip, deps, files, read, writer, pipeline, complete, device, count: () => ({ uploads, cloudCalls, inspected }), advance: (ms: number) => { now += ms; } };
}

test("month routing uses capture time in Chicago, preserves existing folder names and never invents an undated capture", () => {
  assert.equal(clipMonth("2026-12-01T03:00:00Z"), "2026-11 November");
  assert.equal(clipMonth(null), "Undated");
  const { sourceCaptureDate: _, ...m } = manifest();
  assert.equal(ClipManifestSchema.parse(m).sourceCaptureDate, null);
  assert.equal(CLIP_SYSTEMS.find((s) => s.id === "modified_bitumen")!.name, "Modified Self-Adhered ");
  assert.throws(() => ClipManifestSchema.parse(manifest({ fileName: "../escape.mp4" })));
  assert.throws(() => ClipManifestSchema.parse(manifest({ duration: 12 })));
  assert.throws(() => ClipManifestSchema.parse({ ...manifest(), analysisPolicy: "cloud" }));
});

test("durable filename marker recognizes complete native clip names without changing existing ordinary MCP footage", async () => {
  const h = harness();
  for (const name of ["mcp_video-3994_singular_display.mov", "MCP_notes.mp4", "MCP_2026-12-27_Notes_0-10000_aabbccddeeff.mp4", "MCP_2026-12-27_TPO_0-10000_short.mp4"]) {
    assert.equal(isClipPrepFilename(name), false);
    assert.equal(await isClipPrep(h.repo, { driveFileId: "ordinary", name }), false);
  }
  for (const category of ["Shingles", "Standing-Seam", "Exposed-Fastener-Metal", "Stone-Coated-Metal", "Tile", "TPO", "Self-Adhered-Modified-Bitumen", "Roof-Coatings", "Construction"])
    for (const date of ["2026-12-27", "Undated"]) assert.equal(isClipPrepFilename(`MCP_${date}_${category}_0-30000_aabbccddeeff.mp4`), true);
  const id = await h.complete(manifest({ fileName: "MCP_notes.mp4" }));
  await h.pipeline.intake(); assert.equal((await h.repo.getMediaByDriveId(id))!.status, "new");
});

test("pairing requires both device proof and signed-in code approval, expires, and supports token revocation", async () => {
  const h = harness(); const p = await h.clip.pair("Mac");
  assert.deepEqual(await h.clip.pollPair(p.pairingId, p.deviceCode), { status: "pending" });
  await assert.rejects(h.clip.pollPair(p.pairingId, "0".repeat(64)), /Invalid/);
  await assert.rejects(h.clip.approvePair(p.pairingId, "george", "é".repeat(8)), /does not match/);
  await h.clip.approvePair(p.pairingId, "george", p.userCode);
  const approved = await h.clip.pollPair(p.pairingId, p.deviceCode); assert.ok(approved.accessToken);
  const again = await h.clip.pollPair(p.pairingId, p.deviceCode); assert.equal(again.accessToken, approved.accessToken);
  await h.clip.revoke(approved.accessToken!);
  await assert.rejects(h.clip.authenticate(approved.accessToken!), /expired or was disconnected/);
  h.advance(11 * 60e3); await assert.rejects(h.clip.pollPair(p.pairingId, p.deviceCode), /expired/);
});

test("a fresh pairing survives immediate polls and a new controller using the production key-width limit", async () => {
  const h = harness(); const p = await h.clip.pair("Persistence test Mac");
  const restarted = new ClipPrep(h.deps);
  assert.deepEqual(await h.clip.pollPair(p.pairingId, p.deviceCode), { status: "pending" });
  assert.deepEqual(await restarted.pollPair(p.pairingId, p.deviceCode), { status: "pending" });
  await restarted.approvePair(p.pairingId, "george", p.userCode);
  const approved = await h.clip.pollPair(p.pairingId, p.deviceCode); assert.equal(approved.status, "approved");
  assert.equal((await restarted.authenticate(approved.accessToken!)).owner, "george");
});

test("desktop copy is not acknowledged until the remote destination, size and checksums match", async () => {
  const h = harness(), { device } = await h.device(), m = manifest();
  const receipt = await h.clip.create(m, device); assert.equal(receipt.uploadMethod, "drive_desktop"); assert.equal(receipt.status, "awaiting_upload");
  await assert.rejects(h.clip.verify(m.clipId, device), /not reached Drive/);
  const id = await h.complete(m); h.files.get(id).md5Checksum = "0".repeat(32);
  await assert.rejects(h.clip.verify(m.clipId, device), /checksum does not match/);
  h.files.get(id).md5Checksum = m.md5; h.files.get(id).parents = [CLIP_PREP_ROOT];
  await assert.rejects(h.clip.verify(m.clipId, device, id), /checksum does not match/);
  await h.complete(m, id);
  const good = await h.clip.verify(m.clipId, device); assert.equal(good.status, "studio_review"); assert.equal(typeof good.mediaId, "string");
  const item = await h.repo.getMedia(good.mediaId!); assert.equal(item!.status, "rejected");
  const again = await h.clip.verify(m.clipId, device); assert.equal(again.mediaId, good.mediaId); assert.equal((await h.repo.listMedia()).length, 1);
  assert.equal(h.count().cloudCalls, 0); assert.equal(h.count().inspected, 0);
});

test("receipt retries survive restart, reject conflicting manifests and exact-output duplicates", async () => {
  const h = harness(), { device } = await h.device(), m = manifest();
  const a = await h.clip.create(m, device); const restarted = new ClipPrep(h.deps);
  assert.deepEqual(await restarted.create(m, device), a);
  await assert.rejects(restarted.create({ ...m, workType: "repair" }, device), /different content/);
  await assert.rejects(restarted.create(manifest({ clipId: "e".repeat(64), fileName: "different.mp4" }), device), /exact clip bytes/);
  await assert.rejects(restarted.get(m.clipId, { ...device, owner: "someone-else" }), /not found/);
});

test("verification recovers both analyzing and failed review holds after a crash before finishAnalysis", async () => {
  for (const failedAfterCrash of [false, true]) {
    const h = harness(), { device } = await h.device(), m = manifest();
    await h.clip.create(m, device); const id = await h.complete(m);
    const finish = h.studio.finishAnalysis.bind(h.studio);
    h.studio.finishAnalysis = () => { throw Error("power loss before review hold completed"); };
    await assert.rejects(h.clip.verify(m.clipId, device), /power loss/);
    const interrupted = (await h.repo.getMediaByDriveId(id))!; assert.equal(interrupted.status, "analyzing");
    if (failedAfterCrash) await h.studio.failAnalysis(interrupted.id, "Analysis was interrupted.");
    h.studio.finishAnalysis = finish;
    const restarted = new ClipPrep(h.deps);
    const recovered = await restarted.verify(m.clipId, device); assert.equal(recovered.status, "studio_review");
    assert.equal((await h.repo.getMedia(interrupted.id))!.status, "rejected");
    await restarted.admit(m.clipId, "george", { visuallyReviewed: true, system: "tpo", standingSeam: false, allowAutopilot: false, description: "TPO field membrane and welded seams visible throughout." });
    assert.equal((await h.pipeline.pickable(true)).length, 1); assert.equal(h.count().cloudCalls, 0);
  }
});

test("direct upload preflights all existing roof folders, stores its file ID before upload and reconciles uncertain completion", async () => {
  const h = harness(true), { device } = await h.device(), m = manifest();
  const r = await h.clip.create(m, device); assert.equal(r.uploadMethod, "direct"); assert.match(r.uploadUrl!, /^https:\/\/www.googleapis.com\//);
  const origin = await clipPrepRecord(h.repo, { driveFileId: r.driveFileId!, name: m.fileName }); assert.equal(origin!.manifest.sourceSHA256, m.sourceSHA256);
  assert.equal(h.count().uploads, 1); await h.clip.create(m, device); assert.equal(h.count().uploads, 1);
  await h.complete(m, r.driveFileId); const resumed = await h.clip.resume(m.clipId, device); assert.equal(resumed.status, "studio_review"); assert.equal(resumed.uploadUrl, undefined); assert.equal(h.count().uploads, 1);
  const other = harness(true); other.files.get(CLIP_SYSTEMS[0].folderId!).capabilities.canAddChildren = false;
  assert.equal((await other.clip.configuration()).directUploadAvailable, false); assert.equal((await other.clip.configuration()).desktopUploadAvailable, true);
});

test("interrupted session creation can resume safely, but unavailable Drive verification cannot create another session", async () => {
  const h = harness(true), { device } = await h.device(), m = manifest();
  const original = h.writer.startUpload; h.writer.startUpload = async () => { throw Error("temporary network interruption"); };
  await assert.rejects(h.clip.create(m, device), /interruption/);
  const retry = await h.clip.create(m, device); assert.equal(retry.uploadUrl, undefined); assert.ok(retry.driveFileId);
  h.writer.startUpload = original; const resumed = await h.clip.resume(m.clipId, device); assert.ok(resumed.uploadUrl); assert.equal(resumed.driveFileId, retry.driveFileId);
  h.read.fileInfo = async () => { throw Object.assign(Error("Drive unavailable"), { httpStatus: 503 }); };
  await assert.rejects(h.clip.resume(m.clipId, device), /unavailable/); assert.equal(h.count().uploads, 1);
});

test("intake and retry never send local-only clips to a cloud looker, including Drive-origin files after registry loss", async () => {
  const h = harness(), { device } = await h.device(), m = manifest();
  await h.clip.create(m, device); await h.complete(m);
  await h.pipeline.intake(); const item = (await h.repo.listMedia())[0]!;
  assert.equal(item.status, "rejected"); await h.pipeline.reanalyze(item.id);
  await assert.rejects(h.pipeline.useAnyway(item.id, "george"), /Clip Prep review/);
  await assert.rejects(h.pipeline.setRoofSystem(item.id, "metal", "george"), /Clip Prep review/);
  const unknown = manifest({ fileName: "recover-after-server-restore.mp4" }); const unknownId = await h.complete(unknown);
  h.files.get(unknownId).properties = { marvaClipPrep: "lost-record" }; await h.pipeline.intake();
  const orphan = (await h.repo.getMediaByDriveId(unknownId))!; await h.pipeline.reanalyze(orphan.id);
  assert.equal((await h.repo.getMedia(orphan.id))!.status, "rejected"); assert.equal(h.count().cloudCalls, 0);
  // Desktop sync has no custom Drive property. The native filename is its durable marker.
  const desktopId = await h.complete(manifest({ fileName: "MCP_2026-12-12_TPO_0-20000_aabbccddeeff.mp4" }));
  await h.pipeline.intake();
  const desktop = (await h.repo.getMediaByDriveId(desktopId))!; await h.pipeline.reanalyze(desktop.id);
  assert.equal((await h.repo.getMedia(desktop.id))!.status, "rejected");
  await assert.rejects(h.pipeline.useAnyway(desktop.id, "george"), /Clip Prep review/); assert.equal(h.count().cloudCalls, 0);
});

test("explicit manual visual review makes clips usable in Studio while withholding automatic posting by default", async () => {
  const h = harness(), { device } = await h.device(), m = manifest();
  await h.clip.create(m, device); await h.complete(m); const receipt = await h.clip.verify(m.clipId, device);
  await assert.rejects(h.clip.admit(m.clipId, "george", { visuallyReviewed: true, system: "shingles", standingSeam: false, allowAutopilot: false, description: "This contradicts the destination roof folder." }), /does not match/);
  await h.clip.admit(m.clipId, "george", { visuallyReviewed: true, system: "tpo", standingSeam: false, allowAutopilot: false, description: "White TPO membrane field with seam welding throughout." });
  assert.equal((await h.repo.getMedia(receipt.mediaId!))!.status, "selected");
  assert.equal((await h.pipeline.pickable()).length, 0); assert.equal((await h.pipeline.reusable()).length, 0); assert.equal((await h.pipeline.showcasable()).length, 0);
  const manual = await h.pipeline.pickable(true); assert.equal(manual.length, 1); assert.equal(manual[0]!.footage!.state, "ok");
  await h.pipeline.lookSome(); assert.equal(h.count().cloudCalls, 0);
  const current = await h.repo.getSetting(FOOTAGE_KEY) as any; assert.equal(current[receipt.mediaId!].by, "person");
  await h.clip.admit(m.clipId, "george", { visuallyReviewed: true, system: "tpo", standingSeam: false, allowAutopilot: true, description: "White TPO membrane field with seam welding throughout." });
  assert.equal((await h.pipeline.pickable()).length, 1); assert.equal((await h.pipeline.reusable()).length, 1); assert.equal((await h.repo.listPosts()).length, 0);
});

test("old or forged cloud-look cache cannot bypass a local review hold, and standing seam needs an explicit visual confirmation", async () => {
  const h = harness(), { device } = await h.device(), m = manifest({ roofSystem: "standing_seam" });
  await h.clip.create(m, device); await h.complete(m); const receipt = await h.clip.verify(m.clipId, device);
  const review = { visuallyReviewed: true as const, system: "metal", standingSeam: false, allowAutopilot: false, description: "Finished standing seam panels visible along full roof." };
  await assert.rejects(h.clip.admit(m.clipId, "george", review), /Confirm/);
  await h.repo.setSetting(FOOTAGE_KEY, { [receipt.mediaId!]: { v: LOOK_VERSION, at: new Date().toISOString(), ok: true, system: "metal", standingSeam: true, why: null } });
  const item = (await h.repo.getMedia(receipt.mediaId!))!;
  await assert.rejects((h.pipeline as any).onSubject([item], { hook: "Standing seam", body: "", draftAngle: "" }), /None of these clips/);
  await h.clip.admit(m.clipId, "george", { ...review, standingSeam: true });
  const subject = await (h.pipeline as any).onSubject([(await h.repo.getMedia(receipt.mediaId!))!], { hook: "Standing seam", body: "", draftAngle: "" });
  assert.equal(subject.standingSeam, true); assert.equal(h.count().cloudCalls, 0);
});

test("admission verifies bytes again, refuses failed quality checks, and fails closed after an interrupted database update", async () => {
  const h = harness(), { device } = await h.device(), m = manifest();
  await h.clip.create(m, device); const id = await h.complete(m); await h.clip.verify(m.clipId, device);
  const review = { visuallyReviewed: true as const, system: "tpo", standingSeam: false, allowAutopilot: true, description: "TPO membrane and field seams across the whole clip." };
  h.files.get(id).md5Checksum = "0".repeat(32); await assert.rejects(h.clip.admit(m.clipId, "george", review), /checksum/); h.files.get(id).md5Checksum = m.md5;
  h.deps.inspect = async () => ({ sourceId: "src", duration: 20, qualityIssue: "Low quality: too dark." });
  await assert.rejects(h.clip.admit(m.clipId, "george", review), /too dark/);
  h.deps.inspect = async () => ({ sourceId: "src", duration: 20 });
  const describe = h.studio.describeMedia; h.studio.describeMedia = async () => { throw Error("interrupted DB"); };
  await assert.rejects(h.clip.admit(m.clipId, "george", review), /interrupted DB/);
  assert.equal((await h.pipeline.pickable()).length, 0); assert.equal((await h.pipeline.pickable(true)).length, 0);
  h.studio.describeMedia = describe; await h.clip.admit(m.clipId, "george", review); assert.equal((await h.pipeline.pickable()).length, 1);
});

test("native token cannot approve pairing, admit media or mutate ordinary Studio APIs; browser approval requires CSRF", async () => {
  const h = harness(), { token, pair } = await h.device();
  const app = buildApp({ studio: h.studio, repo: h.repo, pipeline: h.pipeline, clipPrep: h.clip, users: new Map(), sessionSecret: secret, secureCookies: true, preview: () => ({ url: "https://example.test", headers: {} }) });
  const cookie = `${COOKIE}=${makeSession("george", secret)}`, auth = { authorization: `Bearer ${token}` };
  const config = await app.inject({ url: "/clip-prep/config", headers: auth }); assert.equal(config.statusCode, 200); assert.equal(config.headers["cache-control"], "no-store");
  assert.equal((await app.inject({ url: "/clip-prep/config" })).statusCode, 401);
  assert.equal((await app.inject({ method: "POST", url: `/api/clip-prep/pairings/${pair.pairingId}/approve`, headers: auth, payload: { userCode: pair.userCode } })).statusCode, 401);
  assert.equal((await app.inject({ method: "POST", url: `/api/clip-prep/pairings/${pair.pairingId}/approve`, headers: { cookie }, payload: { userCode: pair.userCode } })).statusCode, 403);
  assert.equal((await app.inject({ method: "POST", url: `/api/clip-prep/pairings/${pair.pairingId}/approve`, headers: { cookie, "x-requested-with": "ss2" }, payload: { userCode: pair.userCode } })).statusCode, 200);
  assert.equal((await app.inject({ method: "POST", url: `/api/clip-prep/clips/${"a".repeat(64)}/admit`, headers: auth, payload: {} })).statusCode, 401);
  assert.equal((await app.inject({ method: "POST", url: "/api/posts", headers: auth, payload: {} })).statusCode, 401);
  const pairResult = await app.inject({ method: "POST", url: "/clip-prep/pair", payload: { deviceName: "Mac" } }); assert.equal(pairResult.headers["cache-control"], "no-store");
  const page = await app.inject({ url: "/clip-prep/review", headers: { cookie } }); assert.equal(page.statusCode, 200); assert.match(page.body, /I watched the entire clip/); assert.doesNotMatch(page.body, /checked="checked"/);
  await app.close();
});

test("human OAuth upload returns only a validated Google resumable capability, with local-only provenance and fixed parent", async () => {
  const calls: { url: string; init: RequestInit }[] = []; let badHost = false;
  const fetcher: typeof fetch = async (u, init) => { const url = String(u); calls.push({ url, init: init ?? {} });
    if (url.includes("oauth2.googleapis.com")) return Response.json({ access_token: "fixture-access-token", expires_in: 3600 });
    return new Response(null, { status: 200, headers: { location: badHost ? "https://attacker.example/upload" : "https://www.googleapis.com/upload?upload_id=fixture" } });
  };
  const drive = new DriveClipClient({ clientId: "fixture", clientSecret: "fixture", redirectUri: "https://example.test/callback" }, "fixture-refresh", fetcher);
  const input = { id: "allocated", name: "clip.mp4", parent: "fixed-roof-month", bytes: 100, clipId: "a".repeat(64), roofSystem: "tpo" };
  assert.match(await drive.startUpload(input), /^https:\/\/www.googleapis.com/);
  const body = JSON.parse(String(calls.at(-1)!.init.body)); assert.deepEqual(body.parents, ["fixed-roof-month"]); assert.equal(body.properties.analysisPolicy, "local_only"); assert.equal(body.id, "allocated");
  badHost = true; await assert.rejects(drive.startUpload(input), /unexpected upload host/);
});

test("production database lock serializes intake across workers and never returns an uncertain held lock to the pool", async () => {
  const calls: string[] = []; let available = true, releaseFails = false;
  const connection = { query: async (sql: string) => { calls.push(sql); if (sql.includes("GET_LOCK")) return [[{ acquired: available ? 1 : 0 }]]; if (releaseFails) throw Error("connection lost"); return [[{ released: 1 }]]; }, release: () => calls.push("pool-release"), destroy: () => calls.push("destroy") };
  const pool = { getConnection: async () => connection } as any;
  assert.equal(await withClipPrepLock(pool, async () => { calls.push("work"); return "saved"; }), "saved");
  assert.match(calls[0]!, /GET_LOCK/); assert.equal(calls[1], "work"); assert.match(calls[2]!, /RELEASE_LOCK/); assert.equal(calls[3], "pool-release");
  calls.length = 0; available = false;
  await assert.rejects(withClipPrepLock(pool, async () => { throw Error("must not run"); }), /another operation/); assert.equal(calls.at(-1), "pool-release");
  calls.length = 0; available = true; releaseFails = true;
  assert.equal(await withClipPrepLock(pool, async () => true), true); assert.equal(calls.at(-1), "destroy");
  calls.length = 0; releaseFails = false;
  await assert.rejects(withClipPrepLock(pool, async () => { throw Error("interrupted operation"); }), /interrupted operation/); assert.match(calls[1]!, /RELEASE_LOCK/); assert.equal(calls.at(-1), "pool-release");
});

test("admission hashes the actual downloaded bytes before any renderer upload or inspection", async () => {
  const bytes = Buffer.from("test-only-video-byte-fixture"), calls: string[] = [];
  const m = manifest({ byteCount: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") });
  const renderer = {
    upload: async (b: Buffer) => { calls.push("upload"); assert.deepEqual(b, bytes); return { sourceId: "verified-source", duration: 20 }; },
    inspect: async (id: string) => { calls.push("inspect"); assert.equal(id, "verified-source"); return { version: 1, width: 1920, height: 1080, isImage: false, duration: 20, fps: 30 }; },
  };
  const changed = Buffer.from(bytes); changed[0] = changed[0]! ^ 1;
  await assert.rejects(inspectClipDownload(changed, m, renderer), /no longer matches/); assert.deepEqual(calls, []);
  await assert.rejects(inspectClipDownload(bytes.subarray(1), m, renderer), /no longer matches/); assert.deepEqual(calls, []);
  assert.deepEqual(await inspectClipDownload(bytes, m, renderer), { sourceId: "verified-source", duration: 20, qualityIssue: undefined }); assert.deepEqual(calls, ["upload", "inspect"]);
});
