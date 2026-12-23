import type { Storage } from "../storage.ts";
import type { Backup } from "../backup.ts";
import type { Alerts } from "../alerts.ts";
import { DRIVE_FILE_SCOPE } from "../integrations/driveBackup.ts";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { DEPLOY_MARKER } from "../version.ts";
import { reelVoiceConfigured } from "../domain/reelRecipe.ts";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { z } from "zod";
import type { Repository } from "../db/repository.ts";
import { ConflictError, NotFoundError, RuleError, type Studio } from "../domain/studio.ts";
import { TransitionError, MEDIA_STATUSES, POST_STATUSES, POST_STATUS_LABEL } from "../domain/status.ts";
import { LANGUAGES, PLATFORMS, PLATFORM_INFO, type Platform } from "../domain/rules.ts";
import { ANALYZE_CHOICES, ANALYZE_PER_DAY_KEY, MAX_UPLOAD_BYTES, type Pipeline } from "../pipeline.ts";
import { ROOF_SYSTEMS } from "../ai/selection.ts";
import { DESTINATIONS } from "../domain/safeAreas.ts";
import { DEFAULT_REEL_RULES, REEL_RULES_KEY, ReelRulesSchema } from "../domain/reelRules.ts";
import type { Planner } from "../plan.ts";
import { TOPICS, TOPIC_LABEL } from "../domain/planner.ts";
import { checkPassword, makeSession, readSession, sessionCookie, COOKIE } from "./auth.ts";
import { authUrl, exchangeCode, type OAuthApp } from "../integrations/youtube.ts";
import { MARVA_SSO_START, MARVA_SSO_CALLBACK, studioName, type MarvaSsoClient } from "./marvaSso.ts";
import type { ShortsFinisher } from "../shortsFinisher.ts";
import type { Performance } from "../performance.ts";
import type { Autopilot } from "../autopilot.ts";
import type { LinkedInAutopilot } from "../linkedin.ts";
import type { Stories } from "../stories.ts";
import type { Leads } from "../leads.ts";
import type { SocialInquiries } from "../socialInquiries.ts";
import type { Neighbors } from "../neighbors.ts";
import type { NextdoorPoster } from "../nextdoor.ts";
import { CHANNELS } from "../domain/neighbors.ts";
import { enabledPlatforms } from "../domain/enabled.ts";

/** Key for the VPS cron that keeps the Studio awake and runs its jobs (only the hash is stored here). */
const CRON_KEY_SHA256 = "c50ec41852a65342622a70284281ab6079428227be5f6c467acd762b334b87f4";
const INSTALL_KEY_SHA256 = "c8d2e9ba10756d6a301f8514b0f4b4ffb23f1f04f08a08ec97e9df1850a5d74c";
const INSTALL_UNTIL = Date.parse("2026-12-14T00:00:00Z");

const share = z.number().min(0).max(1);
const ReviewInput = z.object({
  destination: z.enum(DESTINATIONS).nullable().optional(),
  marks: z.array(z.object({
    id: z.string().min(1).max(40), label: z.string().trim().min(1).max(60),
    box: z.tuple([share, share, share, share]).refine(([l, t, r, b]) => l < r && t < b, "Mark a spot on the video."),
    start: z.number().min(0).max(120), end: z.number().min(0).max(120),
  }).refine((m) => m.start < m.end, "Mark a spot on the video.")).max(10).optional(),
  override: z.object({ reason: z.string().trim().min(3).max(300) }).nullable().optional(),
});
/** When the VPS last woke the Studio (GET /cron/tick). */
export const LAST_TICK_KEY = "last_tick";

export interface AppDeps {
  studio: Studio;
  repo: Repository;
  pipeline: Pick<Pipeline, "createPosts" | "startPosts" | "prepareMedia" | "reelRules" | "mediaState" | "thumb" | "approveAndSend" | "send" | "tick" | "reanalyze" | "pickable" | "addUpload" | "library" | "setRoofSystem" | "continuePosts" | "useAnyway"> & Partial<Pick<Pipeline, "safeAreas" | "reviewReel" | "moveReelText">>;
  /** The posting plan (calendar of slots). Optional so older tests keep working. */
  planner?: Pick<Planner, "add" | "view" | "remove" | "setTopic" | "send" | "move" | "moveTo" | "moveToDay" | "fixDay">;
  preview: (mediaRef: string) => { url: string; headers: Record<string, string> };
  users: Map<string, string>;
  sessionSecret: string;
  secureCookies: boolean;
  /** Marva staff sign-in through the CRM (Google or CRM password). Optional: off in tests and local runs. */
  marvaSso?: MarvaSsoClient | null;
  fetch?: typeof fetch;
  /** Connection checks shown on /health (no secrets, read-only). */
  healthChecks?: () => Promise<Record<string, { ok: boolean; detail: string }>>;
  /** Post and reel numbers from Metricool ("What's working"). Optional so older tests keep working. */
  performance?: Pick<Performance, "collect" | "view">;
  /** Re-reads which networks are connected in Metricool (Instagram on/off). Optional. */
  refreshNetworks?: () => Promise<unknown>;
  /** Automatic daily posts per roof system. Optional so older tests keep working. */
  autopilot?: Pick<Autopilot, "view" | "set" | "run">;
  /** LinkedIn company page posts, Tue to Fri (George, Dec 9). Optional. */
  linkedin?: Pick<LinkedInAutopilot, "view" | "set" | "run">;
  /** Stories every 6 hours (George, Dec 14 2026). */
  stories?: Pick<Stories, "view" | "set" | "run">;
  /** Leads from Marva CRM (signed lead.created events). Optional. */
  leads?: Pick<Leads, "receive" | "connect" | "view">;
  inquiries?: Pick<SocialInquiries, "run" | "view">;
  /** Neighbors page: finds local roof conversations and writes replies a person posts. Optional. */
  /** Nextdoor Business Page posts through Nextdoor's Publish API (or text to paste by hand). Optional. */
  nextdoor?: Pick<NextdoorPoster, "view" | "saveApp" | "connectUrl" | "finishConnect" | "set" | "disconnect" | "postedByHand" | "run">;
  neighbors?: Pick<Neighbors, "view" | "addGroup" | "removeGroup" | "addFeed" | "removeFeed" | "scan" | "draft" | "posted" | "mark" | "stormDraft">;
  /** Video server disk: check, cleanup at the line George sets (Dec 10). Optional. */
  storage?: Pick<Storage, "run" | "view" | "set">;
  /** Google Drive backup of reels that went out (Dec 10). Optional. */
  backup?: Pick<Backup, "run" | "view" | "set" | "saveToken" | "disconnect">;
  /** Alert emails and the morning summary (Dec 10). Optional. */
  alerts?: Pick<Alerts, "run" | "view" | "set" | "test">;
  /** YouTube finishing step (Private Shorts -> fixed settings -> Public). Optional. */
  youtube?: { oauth: OAuthApp | null; finisher: Pick<ShortsFinisher, "status" | "run" | "saveToken" | "disconnect"> & Partial<Pick<ShortsFinisher, "replaceText" | "applySettings">> };
}

export { enabledPlatforms };

const PostInput = z.object({
  mediaIds: z.array(z.string().uuid()).min(1).max(12),
  platforms: z.array(z.enum(PLATFORMS)).min(1),
  languages: z.array(z.enum(LANGUAGES)).min(1),
  angle: z.string().max(300).nullable().default(null),
  /** Set when a person comes back from step 3: keep what worked, redo only what failed. */
  postIds: z.array(z.string()).max(40).optional(),
  /** Finished reels to make again with the new clips. */
  redoIds: z.array(z.string()).max(40).optional(),
});
const EditInput = z.object({ body: z.string().min(1).max(3000), topicTag: z.string().max(60), sitePath: z.string().max(200).nullable().optional(), hook: z.string().max(120).optional(), title: z.string().max(100).optional() });
const ApproveInput = z.object({ scheduledFor: z.string().datetime({ offset: true }).nullable().default(null) });

function statusFor(err: unknown): number {
  if (err instanceof NotFoundError) return 404;
  if (err instanceof ConflictError) return 409;
  if (err instanceof RuleError || err instanceof TransitionError || err instanceof z.ZodError) return 422;
  const code = (err as { statusCode?: number }).statusCode;
  return typeof code === "number" && code >= 400 && code < 500 ? code : 500;
}

export function buildApp(deps: AppDeps): FastifyInstance {
  const app = Fastify({ logger: false, bodyLimit: 1 << 20, trustProxy: true });
  const userOf = (req: FastifyRequest) => readSession(req.headers.cookie, deps.sessionSecret);

  app.setErrorHandler((err, _req, reply) => {
    const code = statusFor(err);
    const message = err instanceof z.ZodError ? "Some fields are missing or wrong." : code === 500 ? `Something went wrong: ${(err as Error).message}` : (err as Error).message;
    if (code === 500) console.error(err);
    reply.code(code).send({ error: message });
  });

  // Everything under /api needs a signed-in person. State-changing calls must
  // also come from our own page (SameSite cookie + this header).
  app.addHook("onRequest", async (req, reply) => {
    if (!req.url.startsWith("/api/")) return;
    if (!userOf(req)) return reply.code(401).send({ error: "Sign in first." });
    if (req.method !== "GET" && req.headers["x-requested-with"] !== "ss2") return reply.code(403).send({ error: "Bad request origin." });
  });

  // Public: the outside watchdog (GitHub Actions, hourly) checks the VPS still wakes the Studio every 10 minutes.
  app.get("/health", async () => {
    const last = await deps.repo.getSetting(LAST_TICK_KEY).catch(() => null);
    const tickMinutesAgo = typeof last === "string" ? Math.round((Date.now() - Date.parse(last)) / 60e3) : null;
    // reelVoice false = no reel is being made (a reel never goes out without a voice over); the watchdog emails on it.
    return { ok: true, build: DEPLOY_MARKER, tickMinutesAgo, reelVoice: reelVoiceConfigured() };
  });

  // One-time VPS install for renderer v2 (Dec 2026). The script carries RENDERER_SECRET from this
  // app's own settings, so it is only served for the right key and only until the cutoff date.
  app.get("/setup/route-renderer.sh", async (req, reply) => {
    const key = String((req.query as { key?: string }).key ?? "");
    if (createHash("sha256").update(key).digest("hex") !== INSTALL_KEY_SHA256 || Date.now() > INSTALL_UNTIL)
      return reply.code(404).send({ error: "not found" });
    const script = await readFile(new URL("../../setup/route-renderer.sh", import.meta.url), "utf8");
    reply.header("Cache-Control", "no-store").type("text/x-shellscript").send(script);
  });

  app.get("/setup/install-renderer.sh", async (req, reply) => {
    const key = String((req.query as { key?: string }).key ?? "");
    const hash = createHash("sha256").update(key).digest("hex");
    const secret = process.env.RENDERER_SECRET;
    if (hash !== INSTALL_KEY_SHA256 || Date.now() > INSTALL_UNTIL || !secret || !/^[0-9a-f]{64}$/.test(secret))
      return reply.code(404).send({ error: "not found" });
    const dir = new URL("../../setup/", import.meta.url);
    const [tmpl, py, unit] = await Promise.all([
      readFile(new URL("install-renderer.sh.tmpl", dir), "utf8"),
      readFile(new URL("renderer.py", dir)),
      readFile(new URL("marva-renderer.service", dir)),
    ]);
    const script = tmpl
      .replace("__RENDERER_B64__", py.toString("base64"))
      .replace("__UNIT_B64__", unit.toString("base64"))
      .replace("__SECRET__", secret);
    reply.header("Cache-Control", "no-store").type("text/x-shellscript").send(script);
  });
  // Connection details for signed-in people only; cached a minute so it can't be used to hammer the services.
  let cached: { at: number; body: unknown } | null = null;
  app.get("/api/health", async () => {
    if (!deps.healthChecks) return { ok: true, checks: {} };
    if (!cached || Date.now() - cached.at > 60e3) {
      const checks = await deps.healthChecks();
      cached = { at: Date.now(), body: { ok: Object.values(checks).every((c) => c.ok), checks } };
    }
    return cached.body;
  });

  app.get("/", async (_req, reply) => {
    const html = await readFile(new URL("./ui.html", import.meta.url), "utf8");
    reply.header("Content-Security-Policy", "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; media-src 'self'; img-src 'self' data:");
    reply.header("Cache-Control", "no-store").type("text/html").send(html);
  });

  const attempts = new Map<string, { n: number; until: number }>();
  app.post("/login", async (req, reply) => {
    const { user, password } = z.object({ user: z.string().max(64), password: z.string().max(200) }).parse(req.body);
    const key = `${req.ip}:${user}`;
    const a = attempts.get(key);
    if (a && a.n >= 5 && a.until > Date.now()) return reply.code(429).send({ error: "Too many tries. Wait 15 minutes." });
    const stored = deps.users.get(user);
    if (!stored || !checkPassword(password, stored)) {
      attempts.set(key, { n: (a?.n ?? 0) + 1, until: Date.now() + 15 * 60e3 });
      return reply.code(401).send({ error: "Wrong name or password." });
    }
    attempts.delete(key);
    reply.header("Set-Cookie", sessionCookie(makeSession(user, deps.sessionSecret), deps.secureCookies)).send({ user });
  });
  // Marva staff: sign in through the CRM. The CRM lets in only people with Social Studio turned on.
  app.get(MARVA_SSO_START, async (_req, reply) => {
    if (!deps.marvaSso) return reply.code(404).send({ error: "not found" });
    const { location, cookie } = deps.marvaSso.start();
    reply.header("Set-Cookie", cookie).header("Cache-Control", "no-store").redirect(location, 303);
  });
  app.get(MARVA_SSO_CALLBACK, async (req, reply) => {
    if (!deps.marvaSso) return reply.code(404).send({ error: "not found" });
    const cookies = [deps.marvaSso.clearCookie];
    let to = "/?staffSignIn=failed";
    try {
      const crm = await deps.marvaSso.finish(req.headers.cookie ?? "", new URL(req.url, "https://studio.invalid"));
      cookies.push(sessionCookie(makeSession(studioName(crm), deps.sessionSecret), deps.secureCookies));
      to = "/";
    } catch { /* the page says sign-in could not be completed */ }
    reply.header("Set-Cookie", cookies).header("Cache-Control", "no-store").header("Referrer-Policy", "no-referrer").redirect(to, 303);
  });
  app.post("/logout", async (_req, reply) => reply.header("Set-Cookie", sessionCookie("", deps.secureCookies)).send({ ok: true }));

  app.get("/api/me", async (req) => ({
    user: userOf(req),
    // Instagram Stories are made by the Stories schedule (Autopilot page), not in the guided flow.
    platforms: enabledPlatforms().filter((p) => p !== "instagram_story").map((p) => ({ id: p, ...PLATFORM_INFO[p] })),
    postStatuses: POST_STATUSES.map((s) => ({ id: s, label: POST_STATUS_LABEL[s] })),
  }));

  // The Reel rules page: how reels are cut and Claude's writing guide. The posting
  // rules (insurance law, no invented damage) are separate and can't be turned off here.
  app.get("/api/settings/reel-rules", async () => ({ rules: await deps.pipeline.reelRules(), defaults: DEFAULT_REEL_RULES }));
  app.put("/api/settings/reel-rules", async (req) => {
    const rules = ReelRulesSchema.parse(req.body);
    await deps.repo.setSetting(REEL_RULES_KEY, rules, userOf(req)!);
    return { rules };
  });

  app.get("/api/media", async (req) => {
    const { status } = z.object({ status: z.enum(MEDIA_STATUSES).optional() }).parse(req.query);
    return deps.repo.listMedia(status);
  });
  // Step 1's list: good files, one per group of look-alikes.
  app.get("/api/media/pickable", async () => deps.pipeline.pickable());
  app.get("/api/library", async () => ({
    ...await deps.pipeline.library(),
    roofSystems: ROOF_SYSTEMS.map((id) => ({ id, label: TOPIC_LABEL[id] })),
  }));
  app.put("/api/settings/analyze-per-day", async (req) => {
    const { perDay } = z.object({ perDay: z.number().refine((n) => (ANALYZE_CHOICES as readonly number[]).includes(n)) }).parse(req.body);
    await deps.repo.setSetting(ANALYZE_PER_DAY_KEY, perDay, userOf(req)!);
    return { perDay };
  });
  app.post("/api/media/:id/override", async (req) => {
    const { id } = req.params as { id: string };
    const { keep, reason } = z.object({ keep: z.boolean(), reason: z.string().max(200).optional() }).parse(req.body);
    if (keep) return deps.pipeline.useAnyway(id, userOf(req)!);
    return deps.studio.overrideMedia(id, keep, userOf(req)!, reason ?? null);
  });
  app.put("/api/media/:id/roof-system", async (req) => {
    const { id } = req.params as { id: string };
    const { roofSystem } = z.object({ roofSystem: z.enum(ROOF_SYSTEMS).nullable() }).parse(req.body);
    return deps.pipeline.setRoofSystem(id, roofSystem, userOf(req)!);
  });
  // Many files at once: "Don't use" (with a reason) or "Use it anyway". Files already in that state are skipped.
  app.post("/api/media/bulk", async (req) => {
    const { ids, keep, reason } = z.object({ ids: z.array(z.string()).min(1).max(500), keep: z.boolean(), reason: z.string().max(200).optional() }).parse(req.body);
    let changed = 0;
    for (const id of ids) {
      try {
        if (keep) await deps.pipeline.useAnyway(id, userOf(req)!, false);
        else await deps.studio.overrideMedia(id, keep, userOf(req)!, reason ?? null);
        changed++;
      } catch {
        // not found, or already in that state
      }
    }
    return { changed, skipped: ids.length - changed };
  });
  // A photo or video from the person's computer: the raw file is the body.
  app.register(async (scope) => {
    scope.addContentTypeParser(/^(image|video)\//, { parseAs: "buffer", bodyLimit: MAX_UPLOAD_BYTES }, (_req, body, done) => done(null, body));
    scope.post("/api/media/upload", { bodyLimit: MAX_UPLOAD_BYTES }, async (req) => {
      const mime = String(req.headers["content-type"] ?? "").split(";")[0]!.trim();
      if (!/^(image|video)\//.test(mime) || !Buffer.isBuffer(req.body)) throw new RuleError("Pick a photo or video file.");
      const name = decodeURIComponent(String(req.headers["x-file-name"] ?? "Upload"));
      return deps.pipeline.addUpload(req.body, name, mime);
    });
  });
  app.get("/api/media/:id/thumb", async (req, reply) => {
    const jpeg = await deps.pipeline.thumb((req.params as { id: string }).id).catch(() => null);
    if (!jpeg) return reply.code(404).send({ error: "No preview yet." });
    reply.header("Cache-Control", "private, max-age=604800").type("image/jpeg").send(jpeg);
  });
  app.post("/api/media/:id/retry", async (req) => deps.pipeline.reanalyze((req.params as { id: string }).id));

  app.get("/api/posts", async (req) => {
    const { status } = z.object({ status: z.enum(POST_STATUSES).optional() }).parse(req.query);
    return deps.repo.listPosts(status);
  });
  app.get("/api/posts/:id", async (req) => {
    const { id } = req.params as { id: string };
    const post = await deps.repo.getPost(id);
    if (!post) throw new NotFoundError("Post");
    return { post, events: await deps.repo.listEvents(id) };
  });
  app.post("/api/posts", async (req) => {
    const input = PostInput.parse(req.body);
    const off = input.platforms.filter((p) => !enabledPlatforms().includes(p));
    if (off.length) throw new RuleError(`Not turned on yet: ${off.map((p) => PLATFORM_INFO[p].label).join(", ")}.`);
    const { postIds, redoIds, ...rest } = input;
    return postIds?.length ? deps.pipeline.continuePosts({ ...rest, postIds, redoIds }) : deps.pipeline.startPosts(rest);
  });
  // The guided flow polls this while Claude writes and the video renders.
  app.get("/api/posts/:id/progress", async (req) => {
    const post = await deps.repo.getPost((req.params as { id: string }).id);
    if (!post) throw new NotFoundError("Post");
    const media = await deps.pipeline.mediaState(post).catch((err) => ({ state: "rendering" as const, error: String(err.message) }));
    return { post, media };
  });
  // A text change can change the video's captions, so the video is made again right away.
  app.put("/api/posts/:id", async (req) =>
    deps.pipeline.prepareMedia(await deps.studio.editPost((req.params as { id: string }).id, EditInput.parse(req.body), userOf(req)!)));
  app.post("/api/posts/:id/approve", async (req) => {
    const { scheduledFor } = ApproveInput.parse(req.body ?? {});
    return deps.pipeline.approveAndSend((req.params as { id: string }).id, userOf(req)!, scheduledFor);
  });
  app.post("/api/posts/:id/reject", async (req) => {
    const { reason } = z.object({ reason: z.string().min(1).max(300) }).parse(req.body);
    return deps.studio.reject((req.params as { id: string }).id, userOf(req)!, reason);
  });
  app.post("/api/posts/:id/retry", async (req) => {
    const { id } = req.params as { id: string };
    try {
      await deps.studio.retry(id, userOf(req)!);
    } catch (err) {
      await deps.studio.noteError(id, (err as Error).message).catch(() => {});
      throw err;
    }
    return deps.pipeline.send(id);
  });
  // "Take it off the list": a failed post nobody wants sent (e.g. it can never pass, or its footage is stale).
  app.post("/api/posts/remove", async (req) => {
    const { postIds } = z.object({ postIds: z.array(z.string()).min(1).max(40) }).parse(req.body);
    const actor = userOf(req)!;
    let removed = 0;
    for (const id of postIds) {
      const p = await deps.repo.getPost(id);
      if (!p || !["failed", "needs_fix"].includes(p.status)) continue;
      await deps.studio.reject(id, actor, `Taken off the list by ${actor}`);
      removed++;
    }
    return { removed };
  });
  // "Fix and try again" on Home: the text is rebuilt; posts whose time already passed go back into
  // the posting plan (one batch, so English and Spanish stay together), the rest go to Metricool at their time.
  app.post("/api/posts/retry", async (req) => {
    const { postIds } = z.object({ postIds: z.array(z.string()).min(1).max(40) }).parse(req.body);
    const actor = userOf(req)!;
    const late: string[] = [];
    let sent = 0;
    const errors: string[] = [];
    for (const id of postIds) {
      try {
        const p = await deps.studio.retry(id, actor);
        if (!p.scheduledFor || Date.parse(p.scheduledFor) < Date.now() + 30 * 60e3) { late.push(id); continue; }
        const r = await deps.pipeline.send(id);
        if (r.status === "scheduled") sent++; else errors.push(r.error ?? r.status);
      } catch (err) {
        errors.push((err as Error).message);
        // The card shows this reason from now on, not the older one.
        await deps.studio.noteError(id, (err as Error).message).catch(() => {});
      }
    }
    const placed = late.length && deps.planner ? await deps.planner.add(late, actor).catch((err) => (errors.push((err as Error).message), [])) : [];
    return { sent, placed, errors };
  });
  // A person asks for a failed video again (a voiced reel is only retried when someone asks).
  app.post("/api/posts/:id/remake", async (req) => {
    const id = (req.params as { id: string }).id;
    const post = await deps.studio.setMediaError(id, null);
    if (post.mediaRef) throw new RuleError("This post already has its video.");
    return deps.pipeline.prepareMedia(post);
  });
  // Safe areas (George, Dec 22 2026): what the app covers on a phone, checked against the finished video.
  const safe = () => {
    const { pipeline } = deps;
    if (!pipeline.safeAreas || !pipeline.reviewReel || !pipeline.moveReelText) throw new NotFoundError("Safe areas");
    return pipeline as Pick<Pipeline, "safeAreas" | "reviewReel" | "moveReelText">;
  };
  app.get("/api/posts/:id/safe-areas", async (req) => safe().safeAreas((req.params as { id: string }).id));
  app.put("/api/posts/:id/safe-areas", async (req) => safe().reviewReel((req.params as { id: string }).id, ReviewInput.parse(req.body), userOf(req)!));
  app.post("/api/posts/:id/move-text", async (req) => {
    const { textPosition } = z.object({ textPosition: z.enum(["approved", "safe"]) }).parse(req.body);
    return { posts: await safe().moveReelText((req.params as { id: string }).id, textPosition, userOf(req)!) };
  });
  // Posting plan: Claude places approved batches into the day's slots; a person sends them.
  const plan = () => {
    if (!deps.planner) throw new RuleError("The posting plan isn't set up.");
    return deps.planner;
  };
  const Day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
  app.get("/api/plan", async (req) => {
    const { start, days } = z.object({ start: Day.optional(), days: z.coerce.number().int().min(1).max(21).default(7) }).parse(req.query);
    return plan().view(start ?? null, days);
  });
  app.post("/api/plan/add", async (req) => {
    const { postIds } = z.object({ postIds: z.array(z.string()).min(1).max(40) }).parse(req.body);
    return { placed: await plan().add(postIds, userOf(req)!) };
  });
  app.post("/api/plan/remove", async (req) => {
    const { piece } = z.object({ piece: z.string().max(80) }).parse(req.body);
    return plan().remove(piece, userOf(req)!);
  });
  app.post("/api/plan/topic", async (req) => {
    const { piece, topic } = z.object({ piece: z.string().max(80), topic: z.enum(TOPICS) }).parse(req.body);
    return { placed: await plan().setTopic(piece, topic, userOf(req)!) };
  });
  app.post("/api/plan/move", async (req) => {
    const { entry, to, day } = z.object({ entry: z.string().max(80), to: z.string().datetime({ offset: true }).optional(), day: Day.optional() }).parse(req.body);
    return to ? plan().moveTo(entry, to, userOf(req)!) : day ? plan().moveToDay(entry, day, userOf(req)!) : plan().move(entry, userOf(req)!);
  });
  app.post("/api/plan/fix-day", async (req) => {
    const { day } = z.object({ day: Day }).parse(req.body);
    return plan().fixDay(day, userOf(req)!);
  });
  app.post("/api/plan/send", async (req) => {
    const { day } = z.object({ day: Day.nullable().default(null) }).parse(req.body ?? {});
    return plan().send(day, userOf(req)!);
  });
  app.post("/api/tick", async () => (await deps.pipeline.tick(), { ok: true }));

  // What's working: each post's numbers, compared fairly, turned into make-more / make-less calls.
  app.get("/api/results", async (req) => {
    if (!deps.performance) throw new RuleError("Results aren't set up.");
    const { days } = z.object({ days: z.coerce.number().int().min(7).max(90).default(28) }).parse(req.query);
    return deps.performance.view(days);
  });
  app.post("/api/results/refresh", async () => {
    if (!deps.performance) throw new RuleError("Results aren't set up.");
    return (await deps.performance.collect(true)) ?? { saved: 0, errors: ["A read is already running. Try again in a minute."] };
  });

  // Leads from Marva CRM: what "What's working" counts per platform and topic.
  app.get("/api/leads", async (req) => {
    if (!deps.leads) throw new RuleError("Leads aren't set up.");
    const { days } = z.object({ days: z.coerce.number().int().min(7).max(90).default(28) }).parse(req.query);
    return deps.leads.view(days);
  });
  app.post("/api/leads/connect", async (req) => {
    if (!deps.leads) throw new RuleError("Leads aren't set up.");
    const { secret, subscriberId } = z.object({ secret: z.string().max(300).default(""), subscriberId: z.string().max(60).optional() }).parse(req.body);
    try { await deps.leads.connect(secret, userOf(req) ?? "unknown", subscriberId); } catch (err) { throw new RuleError((err as Error).message); }
    return { ok: true };
  });
  // YouTube comments asking for a quote, sent to the CRM as leads.
  app.get("/api/social-inquiries", async (_req, reply) => (deps.inquiries ? deps.inquiries.view() : reply.code(404).send({ error: "Not set up." })));
  app.post("/api/social-inquiries/run", async (_req, reply) => (deps.inquiries ? (await deps.inquiries.run(true)) ?? { busy: true } : reply.code(404).send({ error: "Not set up." })));
  // The CRM's signed event deliveries. Outside /api (no sign-in): the signature is the check, so the raw body is kept.
  app.register(async (scope) => {
    scope.addContentTypeParser("application/json", { parseAs: "string" }, (_req, body, done) => done(null, body));
    scope.post("/hooks/crm-events", async (req, reply) => {
      if (!deps.leads) return reply.code(503).send({ error: "Leads aren't set up." });
      const r = await deps.leads.receive(req.headers as Record<string, unknown>, typeof req.body === "string" ? req.body : "");
      return reply.code(r.status).send(r.body);
    });
  });

  // Neighbors: local conversations. The Studio finds and drafts; a person posts. Nothing here posts anywhere.
  const nb = () => { if (!deps.neighbors) throw new RuleError("The Neighbors page isn't set up."); return deps.neighbors; };
  const asRule = async <T>(f: () => Promise<T>) => { try { return await f(); } catch (err) { if (err instanceof z.ZodError) throw err; throw new RuleError((err as Error).message); } };
  app.get("/api/neighbors", async () => nb().view());
  app.post("/api/neighbors/groups", async (req) => {
    const { url, name } = z.object({ url: z.string().min(8).max(500), name: z.string().max(80).default("") }).parse(req.body);
    return asRule(() => nb().addGroup(url, name, userOf(req)!));
  });
  app.post("/api/neighbors/groups/remove", async (req) => nb().removeGroup(z.object({ id: z.string().max(60) }).parse(req.body).id, userOf(req)!));
  app.post("/api/neighbors/feeds", async (req) => {
    const { url, label } = z.object({ url: z.string().min(8).max(500), label: z.string().max(80).default("") }).parse(req.body);
    return asRule(() => nb().addFeed(url, label, userOf(req)!));
  });
  app.post("/api/neighbors/feeds/remove", async (req) => nb().removeFeed(z.object({ id: z.string().max(60) }).parse(req.body).id, userOf(req)!));
  app.post("/api/neighbors/scan", async () => (await nb().scan(true)) ?? { added: 0, errors: ["Add a Google Alerts feed first."] });
  app.post("/api/neighbors/draft", async (req) => {
    const input = z.object({ text: z.string().min(1).max(6000), channel: z.enum(CHANNELS), note: z.string().max(300).optional() }).parse(req.body);
    return asRule(() => nb().draft(input));
  });
  app.post("/api/neighbors/storm-draft", async () => asRule(() => nb().stormDraft()));
  app.post("/api/neighbors/posted", async (req) => {
    const input = z.object({ channel: z.enum(CHANNELS), url: z.string().max(500).nullable().optional(), foundId: z.string().max(40).nullable().optional() }).parse(req.body);
    return nb().posted(input, userOf(req)!);
  });
  // Nextdoor. The return address (/nextdoor/callback) is typed into Nextdoor's application form; opened by
  // hand it only explains itself. The sign-in cookie is SameSite=Strict, so it isn't sent on Nextdoor's
  // redirect: the page finishes with a same-site call from the browser instead.
  const nd = () => { if (!deps.nextdoor) throw new RuleError("Nextdoor isn't set up."); return deps.nextdoor; };
  app.get("/api/nextdoor", async () => nd().view());
  app.post("/api/nextdoor/app", async (req) => {
    const { clientId, clientSecret } = z.object({ clientId: z.string().min(1).max(300), clientSecret: z.string().min(1).max(400) }).parse(req.body);
    await asRule(() => nd().saveApp(clientId, clientSecret, userOf(req)!));
    return nd().view();
  });
  app.put("/api/nextdoor", async (req) => nd().set(z.object({ on: z.boolean() }).parse(req.body).on, userOf(req)!));
  app.post("/api/nextdoor/disconnect", async (req) => nd().disconnect(userOf(req)!));
  app.post("/api/nextdoor/posted", async (req) => nd().postedByHand(z.object({ postId: z.string().max(60) }).parse(req.body).postId, userOf(req)!));
  app.post("/api/nextdoor/finish", async (req) => {
    const { code } = z.object({ code: z.string().regex(/^[\w.\-~]{4,500}$/) }).parse(req.body);
    const name = await asRule(() => nd().finishConnect(code, userOf(req)!));
    void nd().run().catch(() => {});
    return { ok: true, profile: name };
  });
  app.get("/nextdoor/connect", async (req, reply) => {
    if (!userOf(req)) return reply.redirect("/");
    try { return reply.redirect(await nd().connectUrl()); } catch (err) { return reply.code(409).type("text/plain").send((err as Error).message); }
  });
  app.get("/nextdoor/callback", async (req, reply) => {
    const q = req.query as { code?: string; error?: string };
    const page = (title: string, body: string, script = "") => reply.type("text/html").send(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><style>body{font-family:system-ui,sans-serif;max-width:560px;margin:60px auto;padding:0 20px;line-height:1.5}a{color:#b3261e}</style></head><body><h2>${title}</h2><p id="m">${body}</p><p><a href="/">Back to the Studio</a></p>${script}</body></html>`);
    if (q.error) return page("Nextdoor wasn't connected", "Nextdoor sign-in was cancelled. Go back to the Studio and click Connect Nextdoor to try again.");
    if (!q.code || !/^[\w.\-~]{4,500}$/.test(q.code))
      return page("Nextdoor return address", "This is the address Nextdoor sends you back to after you connect it in the Studio. You don't need to open it yourself. Paste it into Nextdoor's form as the Redirect URI.");
    const script = `<script>fetch("/api/nextdoor/finish",{method:"POST",headers:{"Content-Type":"application/json","X-Requested-With":"ss2"},body:JSON.stringify({code:${JSON.stringify(q.code)}})}).then(r=>r.json().then(j=>{document.getElementById("m").textContent=r.ok?"Nextdoor is connected"+(j.profile?" as "+j.profile:"")+". Posts go out Tuesday, Thursday and Saturday from 10 AM.":(r.status===401?"Sign in to the Studio in this browser first, then click Connect Nextdoor again.":(j.error||"Something went wrong."));}))</script>`;
    return page("Connecting Nextdoor...", "One moment.", script);
  });

  app.post("/api/neighbors/skip", async (req) => nb().mark(z.object({ id: z.string().max(40) }).parse(req.body).id, "skipped", userOf(req)!));

  // Hostinger stops the app after a few idle minutes, so timers alone don't run overnight.
  // A cron on the VPS calls this every 10 minutes: it wakes the app and runs the jobs.
  app.get("/cron/tick", async (req, reply) => {
    const key = String((req.query as { key?: string }).key ?? "");
    if (createHash("sha256").update(key).digest("hex") !== CRON_KEY_SHA256) return reply.code(403).send({ error: "bad key" });
    await deps.refreshNetworks?.().catch(() => {});
    await deps.repo.setSetting(LAST_TICK_KEY, new Date().toISOString(), "cron").catch(() => {});
    // Autopilot runs beside the library work, not after it: that work can outlast the app's idle timeout.
    const [youtube, results, , autopilot, linkedin, neighbors, nextdoor, inquiries, storage, stories] = await Promise.all([
      deps.youtube?.finisher.run().catch((err: Error) => ({ error: err.message })) ?? null,
      deps.performance?.collect().catch((err: Error) => ({ error: err.message })) ?? null,
      deps.pipeline.tick().catch(() => {}),
      deps.autopilot?.run().catch((err: Error) => ({ error: err.message })) ?? null,
      deps.linkedin?.run().catch((err: Error) => ({ error: err.message })) ?? null,
      deps.neighbors?.scan().catch((err: Error) => ({ error: err.message })) ?? null,
      deps.nextdoor?.run().catch((err: Error) => ({ error: err.message })) ?? null,
      deps.inquiries?.run().catch((err: Error) => ({ error: err.message })) ?? null,
      // The backup runs first, so the cleanup sees which reels are already safe in Drive.
      (async () => ({
        backup: await (deps.backup?.run().catch((err: Error) => ({ error: err.message })) ?? null),
        disk: await (deps.storage?.run().catch((err: Error) => ({ error: err.message })) ?? null),
        alerts: await (deps.alerts?.run().catch((err: Error) => ({ error: err.message })) ?? null),
      }))(),
      deps.stories?.run().catch((err: Error) => ({ error: err.message })) ?? null,
    ]);
    return { ok: true, at: new Date().toISOString(), youtube, results, autopilot, linkedin, neighbors, nextdoor, inquiries, storage, stories };
  });

  app.get("/api/storage", async (_req, reply) => (deps.storage ? deps.storage.view() : reply.code(404).send({ error: "Storage isn't set up." })));
  app.put("/api/storage", async (req, reply) => {
    if (!deps.storage) return reply.code(404).send({ error: "Storage isn't set up." });
    const change = z.object({ limitPercent: z.number().int().min(50).max(90) }).parse(req.body);
    const settings = await deps.storage.set(change, userOf(req)!);
    void deps.storage.run();
    return settings;
  });

  app.get("/api/alerts", async (_req, reply) => (deps.alerts ? deps.alerts.view() : reply.code(404).send({ error: "Alerts aren't set up." })));
  app.put("/api/alerts", async (req, reply) => {
    if (!deps.alerts) return reply.code(404).send({ error: "Alerts aren't set up." });
    const email = z.string().trim().email().max(200);
    const change = z.object({
      to: z.array(email).max(5).optional(), from: email.optional(), password: z.string().min(1).max(200).optional(),
      on: z.boolean().optional(), summary: z.boolean().optional(),
      via: z.enum(["hostinger", "office365"]).optional(),
      tenantId: z.string().trim().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, "That doesn't look like a Directory (tenant) ID.").optional(),
      clientId: z.string().trim().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, "That doesn't look like an Application (client) ID.").optional(),
    }).parse(req.body);
    return deps.alerts.set(change, userOf(req)!);
  });
  app.post("/api/alerts/test", async (_req, reply) => {
    if (!deps.alerts) return reply.code(404).send({ error: "Alerts aren't set up." });
    try { return await deps.alerts.test(); } catch (err) { return reply.code(502).send({ error: `The email didn't send: ${(err as Error).message}` }); }
  });

  app.get("/api/backup", async () => (deps.backup ? deps.backup.view() : { configured: false, connected: false }));
  app.put("/api/backup", async (req, reply) => {
    if (!deps.backup) return reply.code(404).send({ error: "Backups aren't set up." });
    const change = z.object({ on: z.boolean().optional(), what: z.enum(["reels", "all"]).optional() }).parse(req.body);
    const settings = await deps.backup.set(change, userOf(req)!);
    void deps.backup.run();
    return settings;
  });
  app.post("/api/backup/disconnect", async (req) => {
    await deps.backup?.disconnect(userOf(req)!);
    return { ok: true };
  });

  app.get("/api/linkedin", async (_req, reply) => (deps.linkedin ? deps.linkedin.view() : reply.code(404).send({ error: "LinkedIn isn't set up." })));
  app.put("/api/linkedin", async (req, reply) => {
    if (!deps.linkedin) return reply.code(404).send({ error: "LinkedIn isn't set up." });
    const { on } = z.object({ on: z.boolean() }).parse(req.body);
    const settings = await deps.linkedin.set(on, userOf(req)!);
    if (on) void deps.linkedin.run(true);
    return settings;
  });

  app.get("/api/stories", async (_req, reply) => (deps.stories ? deps.stories.view() : reply.code(404).send({ error: "Stories aren't set up." })));
  app.put("/api/stories", async (req, reply) => {
    if (!deps.stories) return reply.code(404).send({ error: "Stories aren't set up." });
    const { on } = z.object({ on: z.boolean() }).parse(req.body);
    const settings = await deps.stories.set({ on }, userOf(req)!);
    if (on) void deps.stories.run();
    return settings;
  });

  app.get("/api/autopilot", async (_req, reply) => (deps.autopilot ? deps.autopilot.view() : reply.code(404).send({ error: "Autopilot isn't set up." })));
  app.put("/api/autopilot", async (req, reply) => {
    if (!deps.autopilot) return reply.code(404).send({ error: "Autopilot isn't set up." });
    const change = z.object({ on: z.boolean().optional(), topicsPerDay: z.number().int().min(1).max(5).optional(), reelsPerDay: z.number().int().min(0).max(5).optional(), showcase: z.boolean().optional(), pinterest: z.boolean().optional() }).parse(req.body);
    const settings = await deps.autopilot.set(change, userOf(req)!);
    // Turned on: tomorrow's posts start right away instead of waiting for the afternoon.
    if (change.on) void deps.autopilot.run(true);
    return settings;
  });

  // Same key: fix one phrase in a published video's description (wording corrections George approves).
  app.post("/cron/youtube-text", async (req, reply) => {
    const key = String((req.query as { key?: string }).key ?? "");
    if (createHash("sha256").update(key).digest("hex") !== CRON_KEY_SHA256) return reply.code(403).send({ error: "bad key" });
    const b = z.object({ id: z.string().regex(/^[\w-]{11}$/), from: z.string().min(2).max(200), to: z.string().max(200) }).parse(req.body ?? {});
    if (!deps.youtube?.finisher.replaceText) return reply.code(409).send({ error: "YouTube is not set up." });
    return deps.youtube.finisher.replaceText(b.id, b.from, b.to);
  });

  // Same key: bring an already-posted Short up to today's settings (category, languages, AI and paid promotion = No).
  app.post("/cron/youtube-settings", async (req, reply) => {
    const key = String((req.query as { key?: string }).key ?? "");
    if (createHash("sha256").update(key).digest("hex") !== CRON_KEY_SHA256) return reply.code(403).send({ error: "bad key" });
    const b = z.object({ id: z.string().regex(/^[\w-]{11}$/) }).parse(req.body ?? {});
    if (!deps.youtube?.finisher.applySettings) return reply.code(409).send({ error: "YouTube is not set up." });
    return deps.youtube.finisher.applySettings(b.id);
  });

  // ---- YouTube: connect Marva's channel once, then Shorts are finished and published on a schedule.
  const yt = deps.youtube;
  const ytSecret = `${deps.sessionSecret}:youtube-state`;
  app.get("/api/youtube", async () => (yt ? yt.finisher.status() : { configured: false, connected: false, lastRun: null }));
  app.post("/api/youtube/run", async () => {
    if (!yt) throw Object.assign(new Error("YouTube is not set up."), { statusCode: 409 });
    return (await yt.finisher.run()) ?? { results: [], error: "Not connected yet, or a run is already going." };
  });
  app.post("/api/youtube/disconnect", async (req) => {
    await yt?.finisher.disconnect(userOf(req)!);
    return { ok: true };
  });
  // Plain page links (not /api): the session cookie is checked here, and Google's redirect back
  // carries a signed state instead, because a SameSite=Strict cookie is not sent on that redirect.
  app.get("/youtube/connect", async (req, reply) => {
    const user = userOf(req);
    if (!user) return reply.redirect("/");
    if (!yt?.oauth) return reply.code(409).type("text/plain").send("YouTube is not set up yet: YOUTUBE_CLIENT_ID and YOUTUBE_CLIENT_SECRET are missing.");
    return reply.redirect(authUrl(yt.oauth, makeSession(user, ytSecret)));
  });
  // Google Drive backup: same Google sign-in app and the same return address as YouTube (already allowed in
  // Google Cloud), told apart by how the state is signed. Scope drive.file: only files the Studio makes.
  const driveSecret = `${deps.sessionSecret}:drive-state`;
  app.get("/drive/connect", async (req, reply) => {
    const user = userOf(req);
    if (!user) return reply.redirect("/");
    if (!yt?.oauth || !deps.backup) return reply.code(409).type("text/plain").send("Google sign-in is not set up yet: YOUTUBE_CLIENT_ID and YOUTUBE_CLIENT_SECRET are missing.");
    return reply.redirect(authUrl(yt.oauth, makeSession(user, driveSecret), DRIVE_FILE_SCOPE));
  });
  app.get("/youtube/callback", async (req, reply) => {
    const q = req.query as { code?: string; state?: string; error?: string };
    const driveUser = deps.backup ? readSession(`${COOKIE}=${q.state ?? ""}`, driveSecret) : null;
    if (driveUser && yt?.oauth) {
      if (q.error || !q.code) return reply.redirect("/#drive-cancelled");
      await deps.backup!.saveToken(await exchangeCode(yt.oauth, q.code, deps.fetch), driveUser);
      void deps.backup!.run();
      return reply.redirect("/#drive-connected");
    }
    const user = readSession(`${COOKIE}=${q.state ?? ""}`, ytSecret);
    if (!yt?.oauth || !user) return reply.code(400).type("text/plain").send("This sign-in link expired. Go back to the Studio and click Connect YouTube again.");
    if (q.error || !q.code) return reply.redirect("/#youtube-cancelled");
    await yt.finisher.saveToken(await exchangeCode(yt.oauth, q.code, deps.fetch), user);
    void yt.finisher.run();
    return reply.redirect("/#youtube-connected");
  });

  // The private render or photo, streamed through the app for signed-in people only.
  app.get("/api/posts/:id/preview", async (req, reply: FastifyReply) => {
    const post = await deps.repo.getPost((req.params as { id: string }).id);
    if (!post?.mediaRef) throw new NotFoundError("Preview");
    const { url, headers } = deps.preview(post.mediaRef);
    // A browser asks for parts of a video to jump to a moment (iPhones always do). The part is passed on;
    // a video server that sends the whole file is cut here.
    const want = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? "");
    const res = await (deps.fetch ?? fetch)(url, { headers: want ? { ...headers, Range: want[0] } : headers, signal: AbortSignal.timeout(60_000) }).catch(() => null);
    if (!res) return reply.code(502).send({ error: "The video server can't be reached right now." });
    if (!res.ok || !res.body) return reply.code(res.status === 404 ? 404 : 502).send({ error: "Preview not ready yet." });
    reply.header("Content-Type", res.headers.get("content-type") ?? "application/octet-stream");
    reply.header("Cache-Control", "private, no-store");
    reply.header("Accept-Ranges", "bytes");
    const bytes = Buffer.from(await res.arrayBuffer());
    if (res.status === 206) return reply.code(206).header("Content-Range", res.headers.get("content-range") ?? "").send(bytes);
    if (!want) return reply.send(bytes);
    const start = Number(want[1]), end = Math.min(want[2] ? Number(want[2]) : bytes.length - 1, bytes.length - 1);
    if (start > end) return reply.code(416).header("Content-Range", `bytes */${bytes.length}`).send();
    return reply.code(206).header("Content-Range", `bytes ${start}-${end}/${bytes.length}`).send(bytes.subarray(start, end + 1));
  });

  return app;
}
