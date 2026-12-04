// Production wiring. All secrets come from Hostinger environment variables.
import { ClaudeClient } from "./ai/claude.ts";
import { ClaudeDraftWriter } from "./ai/drafts.ts";
import { ClaudeMediaJudge } from "./ai/selection.ts";
import { createPool, migrate, MysqlRepository } from "./db/mysql.ts";
import { Studio } from "./domain/studio.ts";
import { DriveClient } from "./integrations/drive.ts";
import { MetricoolClient } from "./integrations/metricool.ts";
import { RendererClient } from "./integrations/renderer.ts";
import { Pipeline } from "./pipeline.ts";
import { parseUsers } from "./web/auth.ts";
import { buildApp } from "./web/app.ts";

function need(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing environment variable ${name}`);
  return v;
}

export async function start() {
  const pool = createPool();
  await migrate(pool);
  const repo = new MysqlRepository(pool);
  const studio = new Studio(repo);
  const claude = new ClaudeClient(); // reads ANTHROPIC_API_KEY
  need("ANTHROPIC_API_KEY");
  const renderer = new RendererClient({ baseUrl: need("RENDERER_URL").replace(/\/$/, ""), secret: need("RENDERER_SECRET") });
  const pipeline = new Pipeline({
    studio,
    repo,
    folderId: need("DRIVE_FOLDER_ID"),
    drive: new DriveClient(JSON.parse(Buffer.from(need("GOOGLE_SERVICE_ACCOUNT_B64"), "base64").toString())),
    renderer,
    judge: new ClaudeMediaJudge(claude),
    writer: new ClaudeDraftWriter(claude),
    metricool: new MetricoolClient({ token: need("METRICOOL_TOKEN"), userId: need("METRICOOL_USER_ID"), blogId: need("METRICOOL_BLOG_ID") }),
    log: (m) => console.log(`[pipeline] ${m}`),
  });
  const users = parseUsers(need("APP_USERS"));
  if (users.size === 0) throw new Error("APP_USERS has no users");
  const app = buildApp({
    studio, repo, pipeline, users,
    preview: (ref) => renderer.previewRequest(ref),
    sessionSecret: need("SESSION_SECRET"),
    secureCookies: process.env.INSECURE_COOKIES !== "1",
  });
  const port = Number(process.env.PORT ?? 3000);
  await app.listen({ port, host: "0.0.0.0" });
  console.log(`Marva Social Studio 2 on :${port}`);
  const minutes = Number(process.env.TICK_MINUTES ?? 5);
  if (minutes > 0) setInterval(() => void pipeline.tick(), minutes * 60e3).unref();
  void pipeline.tick();
}
