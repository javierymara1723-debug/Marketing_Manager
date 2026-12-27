import { Readable } from "node:stream";
import { readFile } from "node:fs/promises";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { ClipPrep, ClipPrepError } from "../clipPrep.ts";
import { ROOF_SYSTEMS } from "../ai/selection.ts";

const clipParams = z.object({ id: z.string().regex(/^[a-f0-9]{64}$/) });
const pairParams = z.object({ id: z.string().uuid() });
const bearer = (r: FastifyRequest) => {
  const m = /^Bearer ([a-f0-9]{64})$/.exec(r.headers.authorization ?? "");
  if (!m) throw new ClipPrepError(401, "Connect this Mac to Studio first.");
  return m[1]!;
};

/** Native requests use a revocable, intake-only token. Browser approval retains the existing session + CSRF checks. */
export function registerClipPrep(app: FastifyInstance, clip: ClipPrep, userOf: (r: FastifyRequest) => string | null) {
  const rates = new Map<string, { at: number; count: number }>();
  app.addHook("onRequest", async (req, reply) => {
    if (req.url.startsWith("/clip-prep") || req.url.startsWith("/api/clip-prep")) reply.header("Cache-Control", "no-store");
  });
  app.post("/clip-prep/pair", async (req) => {
    const now = Date.now();
    for (const [ip, rate] of rates) if (rate.at < now - 60e3) rates.delete(ip);
    const rate = rates.get(req.ip) ?? { at: now, count: 0 };
    if (rates.size >= 1000 || ++rate.count > 6) throw new ClipPrepError(429, "Too many connection attempts. Try again in a minute.");
    rates.set(req.ip, rate);
    const b = z.object({ deviceName: z.string().trim().min(1).max(100) }).strict().parse(req.body);
    return clip.pair(b.deviceName);
  });
  app.get("/clip-prep/pair/:id", async (req) => clip.pollPair(pairParams.parse(req.params).id, bearer(req)));
  app.get("/clip-prep/config", async (req) => { await clip.authenticate(bearer(req)); return clip.configuration(); });
  app.delete("/clip-prep/connection", async (req) => clip.revoke(bearer(req)));
  app.post("/clip-prep/clips", async (req) => clip.create(req.body, await clip.authenticate(bearer(req))));
  app.get("/clip-prep/clips/:id", async (req) => clip.get(clipParams.parse(req.params).id, await clip.authenticate(bearer(req))));
  app.post("/clip-prep/clips/:id/resume", async (req) => clip.resume(clipParams.parse(req.params).id, await clip.authenticate(bearer(req))));
  app.post("/clip-prep/clips/:id/verify", async (req) => {
    const b = z.object({ driveFileId: z.string().regex(/^[A-Za-z0-9_-]+$/).max(200).optional() }).strict().parse(req.body ?? {});
    return clip.verify(clipParams.parse(req.params).id, await clip.authenticate(bearer(req)), b.driveFileId);
  });

  for (const path of ["/clip-prep/connect", "/clip-prep/review"]) app.get(path, async (req, reply) => {
    if (!userOf(req)) return reply.type("text/html").send('<!doctype html><meta charset="utf-8"><title>Sign in to Studio</title><p style="font:18px system-ui;margin:3rem">Sign in to <a href="/" target="_blank" rel="noopener">Marva Studio</a>, then return here and reload this page.</p>');
    reply.header("Content-Security-Policy", "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; media-src 'self'; frame-ancestors 'none'").type("text/html");
    return readFile(new URL("./clipPrep.html", import.meta.url), "utf8");
  });
  app.get("/api/clip-prep/pairings/:id", async (req) => clip.pairingInfo(pairParams.parse(req.params).id));
  app.post("/api/clip-prep/pairings/:id/approve", async (req) => {
    const b = z.object({ userCode: z.string().regex(/^[A-F0-9]{8}$/) }).strict().parse(req.body);
    return clip.approvePair(pairParams.parse(req.params).id, userOf(req)!, b.userCode);
  });
  app.get("/api/clip-prep/review", async (req) => {
    const q = z.object({ page: z.coerce.number().int().min(0).max(100000).default(0) }).parse(req.query);
    return clip.reviewList(userOf(req)!, q.page);
  });
  app.get("/api/clip-prep/clips/:id/preview", async (req, reply) => {
    const response = await clip.preview(clipParams.parse(req.params).id, userOf(req)!, req.headers.range);
    if (!response.ok || !response.body) throw new ClipPrepError(response.status === 416 ? 416 : 502, "Drive could not stream this clip. Try again.");
    for (const h of ["content-type", "content-length", "content-range", "accept-ranges"]) if (response.headers.has(h)) reply.header(h, response.headers.get(h)!);
    return reply.code(response.status).send(Readable.fromWeb(response.body as any));
  });
  app.post("/api/clip-prep/clips/:id/admit", async (req) => {
    const b = z.object({ visuallyReviewed: z.literal(true), system: z.enum(ROOF_SYSTEMS), standingSeam: z.boolean(), allowAutopilot: z.boolean().default(false), description: z.string().trim().min(12).max(1000) }).strict().parse(req.body);
    return clip.admit(clipParams.parse(req.params).id, userOf(req)!, b);
  });
}
