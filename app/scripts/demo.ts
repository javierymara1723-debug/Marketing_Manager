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
import { EVICTED_KEY, Storage, STORAGE_LOG_KEY } from "../src/storage.ts";
import { Alerts } from "../src/alerts.ts";
import { Backup } from "../src/backup.ts";
import { hashPassword } from "../src/web/auth.ts";
import type { DraftRequest } from "../src/ai/drafts.ts";
import { Performance } from "../src/performance.ts";
import { Planner } from "../src/plan.ts";
import type { StatRow } from "../src/integrations/metricoolStats.ts";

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
// Sample numbers for "What's working" (shaped like Marva's real November Facebook results).
const SAMPLE_TEXT = [
  ["New ridge cap going on at the peak today. Check yours for wear!", "Hoy pusimos cumbrera nueva en lo alto del techo."],
  ["That pipe sticking out of your roof needs a good seal around it.", "Ese tubo que sale de tu techo necesita un buen sello."],
  ["Metal roof panels going on in Edinburg.", "Láminas de techo de metal en Edinburg."],
  ["A flat TPO roof seam check before the storm.", "Revisión de costuras de techo plano TPO."],
  ["Ask your contractor for an inspection photo record.", "Pide fotos de la inspección a tu contratista."],
];
const sampleRows = (): StatRow[] => {
  const rows: StatRow[] = [];
  const now = Date.now();
  for (let d = 1; d <= 40; d++)
    for (const [i, net] of (["facebook:reel", "tiktok:video", "youtube:video", "facebook:post"] as const).entries()) {
      const [network, kind] = net.split(":") as [StatRow["network"], StatRow["kind"]];
      const [en, es] = SAMPLE_TEXT[(d + i) % SAMPLE_TEXT.length]!;
      const spanish = d % 2 === 0;
      const base = { "facebook:reel": 120, "tiktok:video": 300, "youtube:video": 20, "facebook:post": 60 }[net];
      const lift = (spanish ? 1.6 : 1) * (/[Mm]etal/.test(en) ? 1.8 : /TPO/.test(en) ? 0.5 : 1) * (0.6 + ((d * 7 + i * 3) % 10) / 10);
      rows.push({ network, kind, networkId: `${net}-${d}`, publishedAt: new Date(now - d * 86400e3 - (i * 3 + 2) * 3600e3).toISOString(), text: spanish ? es : en,
        url: null, views: Math.round(base * lift), reach: null, likes: 3, comments: 0, shares: 0, clicks: network === "facebook" && kind === "post" ? d % 3 : null,
        avgWatchSeconds: kind === "post" ? null : 3 + (d % 5), postId: null, fetchedAt: new Date().toISOString() });
    }
  return rows;
};
const performance = new Performance({ repo, metricool: { stats: async () => ({ rows: sampleRows(), errors: [] }) } });
await performance.collect(true);
// Posting plan with a fake Metricool calendar (one post "made elsewhere" tomorrow morning).
const tomorrowMorning = new Date(Date.now() + 86400e3);
tomorrowMorning.setUTCHours(15, 31, 0, 0);
const elsewhere = [{ id: "mc1", uuid: "mcu1", at: tomorrowMorning.toISOString(), text: "Does your metal roof pop in the heat?", networks: ["facebook"], facebookType: "POST", draft: false }];
const planner = new Planner({
  repo, studio, pipeline,
  metricool: {
    listScheduled: async () => elsewhere,
    moveScheduled: async (id: string, at: string) => { const e = elsewhere.find((x) => x.id === id); if (e) e.at = at; return id; },
  },
});
// Video storage page: a disk like the real one on Dec 10 (75% full), with one cleanup done.
const GB = 1e9;
const storage = new Storage({
  repo,
  renderer: {
    storage: async () => ({ total: 214.7 * GB, used: 139 * GB, free: 75.7 * GB, percent: 64.7, dirs: { sources: 88 * GB, renders: 3.1 * GB, out: 1.2 * GB, tmp: 0 }, sources: [], renders: [{ id: "r1", bytes: 35e6, created: 0, status: "done", published: true, outBytes: 0 }] }),
    deleteFiles: async (l) => ({ ...l, kept: [], freed: 0, percent: 64.7 }),
  },
});
await repo.setSetting(STORAGE_LOG_KEY, [{ at: new Date().toISOString(), percentBefore: 75.3, percentAfter: 64.7, freed: 22.8 * GB, summary: "41 public copies of videos already posted (1.4 GB); 12 copies of files the Studio skipped (2.1 GB); 37 copies of raw Drive footage (they come back from Drive when needed) (19.3 GB)", short: false }]);
await repo.setSetting(EVICTED_KEY, Object.fromEntries(Array.from({ length: 37 }, (_, i) => [`s${i}`, `m${i}`])));
// Alerts (emails only go to the log here) and the Drive backup card (not connected).
const alerts = new Alerts({ repo, secret: "demo".repeat(10), snapshot: async () => { throw new Error("demo"); }, mailer: async (m) => console.log(`[demo mail] ${m.subject}`) });
const demoOauth = { clientId: "demo", clientSecret: "demo", redirectUri: "http://localhost/youtube/callback" };
const backup = new Backup({ repo, oauth: demoOauth, secret: "demo".repeat(10), video: async () => null });
const app = buildApp({
  performance, planner, storage, alerts, backup,
  studio, repo, pipeline, users: new Map([["demo", hashPassword("demo-password-123")]]),
  preview: (ref) => ({ url: `http://127.0.0.1:3999/${ref}`, headers: {} }), sessionSecret: "demo".repeat(8), secureCookies: false,
});
await app.listen({ port: Number(process.env.PORT ?? 3000), host: "127.0.0.1" });
console.log("Demo on http://localhost:" + (process.env.PORT ?? 3000));
