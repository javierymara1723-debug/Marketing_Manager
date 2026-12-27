// Production wiring. All secrets come from Hostinger environment variables.
import { ClaudeClient } from "./ai/claude.ts";
import { ClaudeScriptWriter } from "./ai/drafts.ts";
import { vidiqCredits, vidiqHealth, VidiqClient, VidiqVoice } from "./integrations/vidiq.ts";
import { KIT_FILES, ReelMaker } from "./reels/marvaReel.ts";
import { localScriptWriter } from "./reels/localBody.ts";
import { reelVoiceConfigured } from "./domain/reelRecipe.ts";
import { StudioDraftWriter } from "./ai/studioDrafts.ts";
import { RulesMediaJudge } from "./ai/selection.ts";
import { blindLooker, ClaudeFootageLooker } from "./ai/footage.ts";
import { createPool, migrate, MysqlRepository } from "./db/mysql.ts";
import { Studio } from "./domain/studio.ts";
import { DriveClient } from "./integrations/drive.ts";
import { MarvaPhotosClient, withMarvaPhotos } from "./integrations/marvaPhotos.ts";
import { MetricoolClient } from "./integrations/metricool.ts";
import { RendererClient } from "./integrations/renderer.ts";
import { Pipeline } from "./pipeline.ts";
import { Planner } from "./plan.ts";
import { parseUsers } from "./web/auth.ts";
import { buildApp } from "./web/app.ts";
import { createMarvaSsoClient, ssoClientFor } from "./web/marvaSso.ts";
import { ShortsFinisher } from "./shortsFinisher.ts";
import { Leads } from "./leads.ts";
import { SocialInquiries } from "./socialInquiries.ts";
import { Performance } from "./performance.ts";
import { Autopilot } from "./autopilot.ts";
import { LinkedInAutopilot } from "./linkedin.ts";
import { Stories } from "./stories.ts";
import { Neighbors } from "./neighbors.ts";
import { NextdoorPoster } from "./nextdoor.ts";
import { NWS_ALERTS_URL } from "./domain/storm.ts";
import { Storage } from "./storage.ts";
import { Backup, BACKUP_TOKEN_KEY } from "./backup.ts";
import { ClipPrep, CLIP_PREP_ROOT } from "./clipPrep.ts";
import { DriveClipClient } from "./integrations/driveClips.ts";
import { openToken } from "./integrations/youtube.ts";
import { judgeInspection } from "./domain/mediaQuality.ts";
import { withClipPrepLock } from "./db/clipPrepLock.ts";
import { Alerts } from "./alerts.ts";
import { ALARM_PERCENT } from "./domain/storage.ts";
import { connectedNetworks, setConnectedNetworks } from "./domain/enabled.ts";

function need(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing environment variable ${name}`);
  return v;
}

const REQUIRED = [
  "DB_USER", "DB_PASSWORD", "DB_NAME", "RENDERER_URL", "RENDERER_SECRET", "DRIVE_FOLDER_ID",
  "GOOGLE_SERVICE_ACCOUNT_B64", "METRICOOL_TOKEN", "METRICOOL_USER_ID", "METRICOOL_BLOG_ID", "APP_USERS", "SESSION_SECRET",
];

/** Decodes the key, signs in to Google, and lists the inbox folder. Reports the account email so the folder can be shared with it. */
async function checkDrive(b64: string, folderId: string | undefined): Promise<{ ok: boolean; detail: string }> {
  let sa: { client_email?: string; private_key?: string };
  try {
    const raw = b64.trim().startsWith("{") ? b64 : Buffer.from(b64.trim(), "base64").toString("utf8");
    sa = JSON.parse(raw);
  } catch {
    return { ok: false, detail: "GOOGLE_SERVICE_ACCOUNT_B64 is not a valid base64 service-account JSON (it may have been cut off when pasting)." };
  }
  if (!sa.client_email || !sa.private_key) return { ok: false, detail: "The key JSON has no client_email or private_key; use the service account's JSON key file." };
  if (!folderId) return { ok: false, detail: `Key OK for ${sa.client_email}; DRIVE_FOLDER_ID is not set.` };
  try {
    const drive = new DriveClient({ client_email: sa.client_email, private_key: sa.private_key });
    const files = await drive.listMedia(folderId.trim());
    const info = await drive.folderInfo(folderId.trim()).catch(() => null);
    const where = info ? `"${info.name}" (${info.link})` : "inbox folder";
    return { ok: true, detail: `Signed in as ${sa.client_email}; ${where} readable, ${files.length} photos/videos in it.` };
  } catch (err) {
    return { ok: false, detail: `Signed in as ${sa.client_email}, but: ${(err as Error).message.slice(0, 200)}. Share the folder with that email as Viewer.` };
  }
}

// Check whatever is already configured, so each key can be confirmed as it is added.
async function checks(): Promise<Record<string, { ok: boolean; detail: string }>> {
  const out: Record<string, { ok: boolean; detail: string }> = {};
  const e = process.env;
  if (e.METRICOOL_TOKEN && e.METRICOOL_USER_ID && e.METRICOOL_BLOG_ID)
    out.metricool = await new MetricoolClient({ token: e.METRICOOL_TOKEN, userId: e.METRICOOL_USER_ID, blogId: e.METRICOOL_BLOG_ID }).check();
  if (e.GOOGLE_SERVICE_ACCOUNT_B64) out.drive = await checkDrive(e.GOOGLE_SERVICE_ACCOUNT_B64, e.DRIVE_FOLDER_ID);
  if (e.DB_USER && e.DB_PASSWORD && e.DB_NAME) {
    const pool = createPool();
    out.database = await pool.query("SELECT 1").then(() => ({ ok: true, detail: "connected" }), (err) => ({ ok: false, detail: String(err.message).slice(0, 200) }));
    await pool.end().catch(() => {});
  }
  return out;
}

/** Until every setting is in place, show which ones are missing (names only) instead of crashing. */
async function setupMode(missing: string[]) {
  const { default: Fastify } = await import("fastify");
  const app = Fastify();
  const page = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Setup needed</title>
<body style="font:16px system-ui;max-width:640px;margin:40px auto;padding:0 16px"><h1>Marva Social Studio: setup needed</h1>
<p>These settings are not set yet in hPanel (Node.js environment variables):</p><ul>${missing.map((m) => `<li><code>${m}</code></li>`).join("")}</ul></body>`;
  app.get("/health", async () => ({ ok: false, setup: true, missing, checks: await checks() }));
  app.get("/*", async (_req, reply) => reply.code(503).type("text/html").send(page));
  const port = Number(process.env.PORT ?? 3000);
  await app.listen({ port, host: "0.0.0.0" });
  console.log(`Setup mode on :${port}; missing ${missing.join(", ")}`);
}

export async function start() {
  const missing = REQUIRED.filter((k) => !process.env[k]);
  if (missing.length) return setupMode(missing);
  const pool = createPool();
  await migrate(pool);
  const repo = new MysqlRepository(pool);
  const studio = new Studio(repo);
  const renderer = new RendererClient({ baseUrl: need("RENDERER_URL").replace(/\/$/, ""), secret: need("RENDERER_SECRET") });
  const driveInbox = new DriveClient(JSON.parse(need("GOOGLE_SERVICE_ACCOUNT_B64").trim().startsWith("{") ? need("GOOGLE_SERVICE_ACCOUNT_B64") : Buffer.from(need("GOOGLE_SERVICE_ACCOUNT_B64").trim(), "base64").toString()));
  // Marva Photos jobs the office shared with the Studio join the Drive inbox (same checks; autopilot may use them, George Dec 14, 2026).
  // Read through the CRM with the Studio's CRM receiver id and secret (set up for leads, created below).
  const marvaPhotos = new MarvaPhotosClient({ credentials: () => leads.crmCredentials(), log: (m) => console.log(`[marva-photos] ${m}`) });
  const drive = withMarvaPhotos(driveInbox, marvaPhotos, need("DRIVE_FOLDER_ID").trim(), (m) => console.log(`[marva-photos] ${m}`));
  // Every reel has a voice over (George's approved style). The voice is vidIQ (Chris in English, Francisco in Spanish).
  // Without VIDIQ_API_KEY no reel is made at all: it fails with a plain reason instead of going out silent.
  const vidiqKey = reelVoiceConfigured() ? process.env.VIDIQ_API_KEY!.trim() : undefined;
  if (!vidiqKey) console.error("[reels] VIDIQ_API_KEY is not set: reels will NOT be made until it is (a reel is never sent without a voice over).");
  // Claude writes the spoken script when its key is set; if that call fails, the checked caption is read instead.
  const claudeKey = process.env.ANTHROPIC_API_KEY?.trim();
  if (!claudeKey) console.error("[footage] ANTHROPIC_API_KEY is not set: reels will NOT be made until it is (every clip is looked at first).");
  const claudeScripts = claudeKey ? new ClaudeScriptWriter(new ClaudeClient()) : null;
  const reels = new ReelMaker({
    drive, renderer,
    voice: vidiqKey ? new VidiqVoice(new VidiqClient(vidiqKey)) : undefined,
    writer: claudeScripts
      ? { script: (req) => claudeScripts.script(req).catch((err) => { console.log(`[reels] script writer failed, reading the caption instead: ${(err as Error).message}`); return localScriptWriter.script(req); }) }
      : localScriptWriter,
    settings: { get: (k) => repo.getSetting(k), set: (k, v) => repo.setSetting(k, v, "system") },
  });
  const metricool = new MetricoolClient({ token: need("METRICOOL_TOKEN"), userId: need("METRICOOL_USER_ID"), blogId: need("METRICOOL_BLOG_ID") });
  const pipeline = new Pipeline({
    reels,
    analyzePerDay: Number(process.env.ANALYZE_PER_DAY ?? 30),
    studio,
    repo,
    folderId: need("DRIVE_FOLDER_ID").trim(),
    drive,
    renderer,
    judge: new RulesMediaJudge(),
    // Claude looks at every clip before a reel uses it, so the footage matches the subject (George, Dec 22 2026).
    footage: claudeKey ? new ClaudeFootageLooker(new ClaudeClient()) : blindLooker,
    writer: new StudioDraftWriter(),
    metricool,
    log: (m) => console.log(`[pipeline] ${m}`),
  });
  const planner = new Planner({ repo, studio, pipeline, metricool });
  // YouTube finishing step: on when the Google OAuth client is set (YOUTUBE_CLIENT_ID / _SECRET).
  const e = process.env;
  const oauth = e.YOUTUBE_CLIENT_ID && e.YOUTUBE_CLIENT_SECRET
    ? { clientId: e.YOUTUBE_CLIENT_ID.trim(), clientSecret: e.YOUTUBE_CLIENT_SECRET.trim(), redirectUri: `${(e.PUBLIC_URL ?? "https://studio-staging.marvaroofing.com").replace(/\/$/, "")}/youtube/callback` }
    : null;
  const finisher = new ShortsFinisher({ repo, oauth, secret: need("SESSION_SECRET"), log: (m) => console.log(`[youtube] ${m}`) });
  const leads = new Leads({ repo, envSecret: e.CRM_EVENTS_SECRET, envSubscriberId: e.CRM_SUBSCRIBER_ID, log: (m) => console.log(`[leads] ${m}`) });
  const performance = new Performance({ repo, metricool, leads: () => leads.list(), log: (m) => console.log(`[results] ${m}`) });
  // YouTube comments that ask for a quote become CRM leads (nothing is posted or replied).
  const inquiries = new SocialInquiries({
    repo, oauth, secret: need("SESSION_SECRET"),
    credentials: () => leads.crmCredentials(),
    log: (m) => console.log(`[inquiries] ${m}`),
  });
  const autopilot = new Autopilot({
    repo, pipeline, planner,
    results: () => performance.view(28).then((r) => r.groups.topic),
    leadsByTopic: () => leads.byTopic(28, { unattributedOnly: true }),
    // Storm days: NWS active warnings for Hidalgo, Cameron, Willacy and Starr counties (free, no key; NWS asks for a User-Agent).
    alerts: () => fetch(NWS_ALERTS_URL, { headers: { "User-Agent": "MarvaSocialStudio/2.0", Accept: "application/geo+json" }, signal: AbortSignal.timeout(15_000) })
      .then((r) => { if (!r.ok) throw new Error(`weather.gov ${r.status}`); return r.json(); }),
    // Pinterest boards (George, Dec 16 2026: one finished-job pin a day, on the board for its roof system).
    pinterestBoards: () => metricool.pinterestBoards(),
    log: (m) => console.log(`[autopilot] ${m}`),
  });
  const nextdoor = new NextdoorPoster({
    repo, publish: (ref) => renderer.publishRef(ref),
    redirectUri: `${(process.env.PUBLIC_URL ?? "https://studio-staging.marvaroofing.com").replace(/\/$/, "")}/nextdoor/callback`,
    log: (m) => console.log(`[nextdoor] ${m}`),
  });
  const neighbors = new Neighbors({ repo, log: (m) => console.log(`[neighbors] ${m}`) });
  const backup = new Backup({
    repo, oauth, secret: need("SESSION_SECRET"),
    video: async (ref) => {
      const { url, headers } = renderer.previewRequest(ref);
      const res = await fetch(url, { headers, signal: AbortSignal.timeout(5 * 60_000) });
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`video server ${res.status}`);
      return Buffer.from(await res.arrayBuffer());
    },
    log: (m) => console.log(`[backup] ${m}`),
  });
  const clipPrep = new ClipPrep({
    repo, studio, secret: need("SESSION_SECRET"),
    withMutationLock: (work) => withClipPrepLock(pool, work),
    publicUrl: e.PUBLIC_URL ?? "https://studio-staging.marvaroofing.com", rootId: CLIP_PREP_ROOT,
    readDrive: driveInbox,
    writeDrive: async () => {
      const sealed = await repo.getSetting(BACKUP_TOKEN_KEY);
      return oauth && typeof sealed === "string" ? new DriveClipClient(oauth, openToken(sealed, need("SESSION_SECRET"))) : null;
    },
    inspect: async (id) => {
      const source = await renderer.upload(await driveInbox.download(id));
      const report = await renderer.inspect(source.sourceId);
      if (!report || report.isImage) return { sourceId: source.sourceId, duration: source.duration, qualityIssue: "Studio's video quality check is unavailable. Try again when the video server is ready." };
      const checked = judgeInspection(report);
      return { sourceId: source.sourceId, duration: source.duration, qualityIssue: checked.skip ?? undefined };
    },
  });
  const storage = new Storage({ repo, renderer, log: (m) => console.log(`[storage] ${m}`) });
  // vidIQ balance read at most every 6 hours for the alerts (the voice stops when credits run out).
  let credits = { at: 0, n: null as number | null };
  const alerts = new Alerts({
    repo, secret: need("SESSION_SECRET"),
    log: (m) => console.log(`[alerts] ${m}`),
    snapshot: async () => {
      if (Date.now() - credits.at > 6 * 3600e3) credits = { at: Date.now(), n: await vidiqCredits(e.VIDIQ_API_KEY) };
      const [posts, ap, yts, bk, disk, ld] = await Promise.all([
        repo.listPosts(),
        autopilot.view().catch(() => null),
        finisher.status().catch(() => null),
        backup.view().catch(() => null),
        storage.view().catch(() => null),
        leads.view(1).catch(() => null),
      ]);
      return {
        now: Date.now(), posts, credits: credits.n, voice: !!vidiqKey,
        autopilot: ap ? { on: ap.settings.on, reelsPerDay: ap.settings.reelsPerDay, days: ap.days, stock: ap.stock } : null,
        youtube: yts && yts.configured ? { connected: yts.connected, lastRun: yts.lastRun } : null,
        backup: bk && bk.configured ? { connected: bk.connected, waiting: bk.waiting, last: bk.last } : null,
        disk: disk?.disk ? { percent: disk.disk.percent, limitPercent: disk.settings.limitPercent, alarmPercent: ALARM_PERCENT } : null,
        leads: ld ? { total: ld.total, bySource: ld.bySource } : null,
      };
    },
  });
  const linkedin = new LinkedInAutopilot({ repo, pipeline, studio, planner, log: (m) => console.log(`[linkedin] ${m}`) });
  // Stories every 6 hours (George, Dec 14 2026): job photos, animated by the video server, music only (his choice).
  const stories = new Stories({
    repo, studio, pipeline, renderer,
    // Stories have the same vidIQ voice as reels (George, Dec 14 2026). Without the key every story is held.
    voice: vidiqKey ? new VidiqVoice(new VidiqClient(vidiqKey)) : undefined,
    kit: async () => { const kit = await reels.kit(); return { logoSourceId: kit.logo.sourceId, music: await reels.music(kit) }; },
    // Today's forecast for McAllen from the National Weather Service (free, no key).
    forecast: async () => {
      const get = (url: string) => fetch(url, { headers: { "User-Agent": "MarvaSocialStudio/2.0", Accept: "application/geo+json" }, signal: AbortSignal.timeout(15_000) })
        .then((r) => { if (!r.ok) throw new Error(`weather.gov ${r.status}`); return r.json() as Promise<{ properties?: { forecast?: string } }>; });
      const point = await get("https://api.weather.gov/points/26.2034,-98.2300");
      if (!point.properties?.forecast) throw new Error("weather.gov gave no forecast link");
      return get(point.properties.forecast);
    },
    log: (m) => console.log(`[stories] ${m}`),
  });
  // Instagram is offered only while Metricool shows it connected; read at start and on every tick.
  const refreshNetworks = () => metricool.connectedNetworks().then(
    (n) => { setConnectedNetworks(n); return n; },
    (err) => console.log(`[metricool] connected networks: ${(err as Error).message}`),
  );
  await refreshNetworks();
  const users = parseUsers(need("APP_USERS"));
  if (users.size === 0) throw new Error("APP_USERS has no users");
  const app = buildApp({
    studio, repo, pipeline, users, planner, performance, autopilot, linkedin, stories, refreshNetworks, leads, neighbors, nextdoor, inquiries, storage, backup, alerts, clipPrep,
    youtube: { oauth, finisher },
    preview: (ref) => renderer.previewRequest(ref),
    sessionSecret: need("SESSION_SECRET"),
    secureCookies: process.env.INSECURE_COOKIES !== "1",
    marvaSso: (() => { const client = ssoClientFor(process.env.PUBLIC_URL); return client ? createMarvaSsoClient({ client }) : null; })(),
    healthChecks: async () => {
      const out = await checks();
      const r = await fetch(`${need("RENDERER_URL").replace(/\/$/, "")}/health`, { signal: AbortSignal.timeout(10_000) })
        .then((x) => x.json() as Promise<{ version?: number; features?: string[] }>)
        .then((j) => (j.version !== 2 ? { ok: false, detail: "old renderer answering; v2 not installed yet" }
          : j.features?.includes("moments") ? { ok: true, detail: "renderer v2 with shot scoring, quality checks, and disk cleanup" }
          : j.features?.includes("storage") ? { ok: true, detail: "renderer v2 with quality checks and disk cleanup" }
          : j.features?.includes("inspect") ? { ok: true, detail: "renderer v2 with quality checks" }
          : { ok: true, detail: "renderer v2; quality checks need the Dec 6 update (run the install command again)" }))
        .catch((err) => ({ ok: false, detail: String(err.message) }));
      const vidiq = await vidiqHealth(process.env.VIDIQ_API_KEY);
      // Can the studio's Google account read George's intro/outro, logo and music? (Shared separately from the inbox.)
      const reelFiles = await Promise.all([
        drive.listAudio(KIT_FILES.musicFolder).then((t) => t.length),
        ...(["intro", "outro", "logo"] as const).map((k) => drive.download(KIT_FILES[k]).then(() => true, () => k)),
      ]).then(([n, ...rest]) => {
        const missing = rest.filter((x) => x !== true);
        return missing.length || !n
          ? { ok: false, detail: `Share with the studio's Google account: ${[...missing, ...(n ? [] : ["MusicForSocial folder"])].join(", ")}` }
          : { ok: true, detail: `intro, outro, logo and ${n} music tracks readable` };
      }, (err) => ({ ok: false, detail: `Share the MusicForSocial and REQUIRED intro/outro folders with the studio's Google account (${String(err.message).slice(0, 80)})` }));
      const nets = connectedNetworks();
      const instagram = nets === null
        ? { ok: false, detail: "couldn't read Metricool's connected accounts yet" }
        : nets.includes("instagram")
          ? { ok: true, detail: "connected in Metricool; Instagram posts and reels are on" }
          : { ok: false, detail: `not connected in Metricool (connected: ${nets.join(", ") || "none"}); Instagram is off` };
      return { ...out, renderer: r, vidiq, reelFiles, instagram };
    },
  });
  const port = Number(process.env.PORT ?? 3000);
  await app.listen({ port, host: "0.0.0.0" });
  console.log(`Marva Social Studio 2 on :${port}`);
  const minutes = Number(process.env.TICK_MINUTES ?? 5);
  if (minutes > 0) setInterval(() => { void refreshNetworks(); void pipeline.tick(); void autopilot.run(); void linkedin.run(); void stories.run(); void neighbors.scan().catch(() => {}); void nextdoor.run().catch(() => {}); void backup.run().then(() => storage.run()).catch((err) => console.log(`[storage] ${(err as Error).message}`)); void alerts.run().catch(() => {}); }, minutes * 60e3).unref();
  void pipeline.tick();
  void pipeline.footageReport().catch((err) => console.log(`[pipeline] footage report: ${(err as Error).message}`));
  const ytMinutes = Number(process.env.YOUTUBE_FINISH_MINUTES ?? 30);
  if (ytMinutes > 0) setInterval(() => void finisher.run(), ytMinutes * 60e3).unref();
  void performance.collect().catch((err) => console.log(`[results] ${(err as Error).message}`));
}
