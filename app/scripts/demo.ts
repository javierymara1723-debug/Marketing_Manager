// Local demo with fake Drive, Claude, renderer and Metricool. Nothing leaves the machine.
// Run: node scripts/demo.ts   then open http://localhost:3000  (demo / demo-password-123)
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryRepository } from "../src/db/repository.ts";
import { Studio } from "../src/domain/studio.ts";
import { Pipeline } from "../src/pipeline.ts";
import { buildApp } from "../src/web/app.ts";
import { hashPassword } from "../src/web/auth.ts";
import type { DraftRequest } from "../src/ai/drafts.ts";

// Sample pictures and a short clip, made with ffmpeg so the demo looks like the real thing.
const dir = mkdtempSync(join(tmpdir(), "ss2demo-"));
const colors = ["0x8a5a3c", "0x4b5d6b", "0x7a2e22", "0x3f6b4a", "0x6b6b6b", "0x2f4f7f"];
colors.forEach((c, i) =>
  execFileSync("ffmpeg", ["-loglevel", "error", "-y", "-f", "lavfi", "-i", `gradients=s=768x768:c0=${c}:c1=0xdddddd:n=2:seed=${i}`, "-frames:v", "1", join(dir, `p${i}.jpg`)]),
);
execFileSync("ffmpeg", ["-loglevel", "error", "-y", "-f", "lavfi", "-i", "gradients=s=540x960:c0=0x7a2e22:c1=0x4b5d6b:speed=0.05:d=6", "-pix_fmt", "yuv420p", join(dir, "reel.mp4")]);
const media = createServer((req, res) => {
  const f = req.url!.includes("job") ? "reel.mp4" : "p1.jpg";
  res.writeHead(200, { "content-type": f.endsWith("mp4") ? "video/mp4" : "image/jpeg" }).end(readFileSync(join(dir, f)));
}).listen(3999, "127.0.0.1");
media.unref();

const repo = new MemoryRepository();
const studio = new Studio(repo);
const files = [
  { id: "f1", name: "ridge-vent-install.mp4", mimeType: "video/mp4", size: 1, createdTime: "" },
  { id: "f2", name: "hail-bruise-closeup.jpg", mimeType: "image/jpeg", size: 1, createdTime: "" },
  { id: "f3", name: "blurry-truck.jpg", mimeType: "image/jpeg", size: 1, createdTime: "" },
  { id: "f4", name: "metal-roof-finished.jpg", mimeType: "image/jpeg", size: 1, createdTime: "" },
  { id: "f5", name: "tear-off-day-1.mp4", mimeType: "video/mp4", size: 1, createdTime: "" },
  { id: "f6", name: "new-shingles-mcallen.jpg", mimeType: "image/jpeg", size: 1, createdTime: "" },
  { id: "f7", name: "hail-bruise-closeup-2.jpg", mimeType: "image/jpeg", size: 1, createdTime: "" },
  { id: "f8", name: "CapCut_roof_promo.mp4", mimeType: "video/mp4", size: 1, createdTime: "" },
];
const DESCRIPTIONS: Record<string, string> = {
  f1: "Crew installing a ridge vent on a shingle roof, wearing harnesses",
  f2: "Close-up of asphalt shingles with round hail bruises",
  f4: "Finished standing-seam metal roof on a one-story home",
  f5: "Crew tearing off old shingles, dumpster in the driveway",
  f6: "New architectural shingles, clean ridge line, blue sky",
  f7: "Close-up of asphalt shingles with round hail bruises, second shot",
};
const sent: unknown[] = [];
const jobsStarted = new Map<string, number>();
const write = (r: DraftRequest) =>
  r.language === "es"
    ? { body: "Las ventilas de cumbrera dejan salir el aire caliente del ático. Pregúntale a tu techero si tu techo tiene entrada y salida de aire.", topicTag: "VentilaciónDelTecho", sitePath: null }
    : { body: "Ridge vents let hot attic air escape along the peak. Ask your roofer whether your roof has both intake and exhaust.", topicTag: "RoofVentilation", sitePath: "/roof-repair-mcallen/" };
const pipeline = new Pipeline({
  studio, repo, folderId: "demo",
  drive: { listMedia: async () => files, download: async (id) => Buffer.from(id) },
  renderer: {
    upload: async (b) => (b.length > 64 ? { sourceId: "src_u3upload_demo0", width: 1, height: 1, duration: 0, hasAudio: false, isImage: true } : { sourceId: `src_${b}_demo000000000`, width: 1, height: 1, duration: String(b).match(/f[15]/) ? 24 : 0, hasAudio: true, isImage: !String(b).match(/f[15]/) }),
    frames: async (sid) => [{ mediaType: "image/jpeg", base64: readFileSync(join(dir, `p${sid.startsWith("src_f7") ? 2 : Number(sid.slice(5, 6)) % 6}.jpg`)).toString("base64") }],
    submit: async () => { jobsStarted.set(`job_demo_${jobsStarted.size}_00000000000`, Date.now()); return `job_demo_${jobsStarted.size - 1}_00000000000`; },
    job: async (id) => ({ jobId: id, status: Date.now() - (jobsStarted.get(id) ?? 0) > 8000 ? "done" : "rendering", error: null, duration: 8, publicUrl: null }),
    publishRef: async () => "https://video.marvaroofing.com/out/demo.mp4",
  },
  judge: {
    judge: async ({ item }) =>
      item.name.includes("blurry")
        ? { keep: false, score: 20, description: "Blurry photo of a work truck", roofSystem: "unknown", reason: "Too blurry to use.", privacyConcern: false, bakedInEdits: false }
        : { keep: true, score: item.driveFileId === "f6" ? 72 : 90, description: DESCRIPTIONS[item.driveFileId] ?? item.name, roofSystem: "shingles", reason: null, privacyConcern: false, bakedInEdits: false },
  },
  writer: {
    write: async (r: DraftRequest) => (await new Promise((ok) => setTimeout(ok, 2500)), write(r)),
    writeBatch: async () => {
      await new Promise((ok) => setTimeout(ok, 2500));
      const en = write({ language: "en" } as DraftRequest).body, es = write({ language: "es" } as DraftRequest).body;
      const pair = { en, es };
      return { tags: { en: "RoofVentilation", es: "VentilacionDelTecho" }, link: "/roof-ventilation-mcallen/", body: { facebook: pair, google: pair, reel: pair },
        hooks: [{ text: "YOUR ATTIC RIGHT NOW:", say: "Walk in, let the camera fog.", textEs: "TU ÁTICO AHORITA:", sayEs: "Entra, deja que la cámara se empañe." }] };
    },
  },
  metricool: { createPost: async (p) => (sent.push(p), "demo-1"), getStatus: async () => "PENDING" },
  log: console.log,
});
const app = buildApp({
  studio, repo, pipeline, users: new Map([["demo", hashPassword("demo-password-123")]]),
  preview: (ref) => ({ url: `http://127.0.0.1:3999/${ref}`, headers: {} }), sessionSecret: "demo".repeat(8), secureCookies: false,
});
await app.listen({ port: Number(process.env.PORT ?? 3000), host: "127.0.0.1" });
console.log("Demo on http://localhost:" + (process.env.PORT ?? 3000));
