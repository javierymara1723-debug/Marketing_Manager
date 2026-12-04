// Local demo with fake Drive, Claude, renderer and Metricool. Nothing leaves the machine.
// Run: node scripts/demo.ts   then open http://localhost:3000  (demo / demo-password-123)
import { MemoryRepository } from "../src/db/repository.ts";
import { Studio } from "../src/domain/studio.ts";
import { Pipeline } from "../src/pipeline.ts";
import { buildApp } from "../src/web/app.ts";
import { hashPassword } from "../src/web/auth.ts";
import type { DraftRequest } from "../src/ai/drafts.ts";

const repo = new MemoryRepository();
const studio = new Studio(repo);
const files = [
  { id: "f1", name: "ridge-vent-install.mp4", mimeType: "video/mp4", size: 1, createdTime: "" },
  { id: "f2", name: "hail-bruise-closeup.jpg", mimeType: "image/jpeg", size: 1, createdTime: "" },
  { id: "f3", name: "blurry-truck.jpg", mimeType: "image/jpeg", size: 1, createdTime: "" },
];
const sent: unknown[] = [];
const pipeline = new Pipeline({
  studio, repo, folderId: "demo",
  drive: { listMedia: async () => files, download: async (id) => Buffer.from(id) },
  renderer: {
    upload: async (b) => ({ sourceId: `src_${b}_demo000000000`, width: 1, height: 1, duration: String(b) === "f1" ? 24 : 0, hasAudio: true, isImage: String(b) !== "f1" }),
    frames: async () => [{ mediaType: "image/jpeg", base64: "" }],
    submit: async () => "job_demo_000000000000",
    job: async (id) => ({ jobId: id, status: "done", error: null, duration: 8, publicUrl: null }),
    publishRef: async () => "https://video.marvaroofing.com/out/demo.mp4",
  },
  judge: {
    judge: async ({ item }) =>
      item.name.includes("blurry")
        ? { keep: false, score: 20, description: "Blurry photo of a work truck", roofSystem: "unknown", reason: "Too blurry to use.", privacyConcern: false }
        : { keep: true, score: 88, description: item.name.includes("hail") ? "Close-up of asphalt shingles with round hail bruises" : "Crew installing a ridge vent on a shingle roof, wearing harnesses", roofSystem: "shingles", reason: null, privacyConcern: false },
  },
  writer: {
    write: async (r: DraftRequest) =>
      r.language === "es"
        ? { body: "Las ventilas de cumbrera dejan salir el aire caliente del ático. Pregúntale a tu techero si tu techo tiene entrada y salida de aire.", topicTag: "VentilaciónDelTecho", sitePath: null }
        : { body: "Ridge vents let hot attic air escape along the peak. Ask your roofer whether your roof has both intake and exhaust.", topicTag: "RoofVentilation", sitePath: "/roof-repair-mcallen/" },
  },
  metricool: { createPost: async (p) => (sent.push(p), "demo-1"), getStatus: async () => "PENDING" },
  log: console.log,
});
const app = buildApp({
  studio, repo, pipeline, users: new Map([["demo", hashPassword("demo-password-123")]]),
  preview: () => ({ url: "http://127.0.0.1:1/none", headers: {} }), sessionSecret: "demo".repeat(8), secureCookies: false,
});
await app.listen({ port: Number(process.env.PORT ?? 3000), host: "127.0.0.1" });
console.log("Demo on http://localhost:" + (process.env.PORT ?? 3000));
