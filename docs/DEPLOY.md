# Deploying Social Studio 2

## How deploys work (Dec 8 2026): GitHub only

Every change goes in through a pull request into `claude/project-thread-9akcdl` (the deploy branch).
The **Tests** workflow runs on the pull request; merge only when it is green. Nobody copies files
to Hostinger or the VPS by hand any more.

| Part | How it deploys | How to see what is live |
|---|---|---|
| Studio app (studio-staging.marvaroofing.com) | Hostinger Git auto-deploy rebuilds the Node.js site on every push to the deploy branch (root `app`, entry `server.mjs`). | `GET /health` shows `build` (the `DEPLOY_MARKER` in `app/src/version.ts`); hPanel > Websites > studio-staging > Deployments shows the commit. |
| Video server (renderer v2 on the VPS) | `deploy/vps/marva-autodeploy.sh` runs every 5 minutes on the VPS, installs the newest deploy-branch commit whose `renderer` tests passed, checks `/health`, and rolls back if it does not answer. It waits while a video is rendering. One-time setup: `deploy/vps/install-autodeploy.sh`. | https://video.marvaroofing.com/v2/health shows `commit`. Logs: `journalctl -u marva-autodeploy`. |

The keyed `/setup/*.sh` install scripts served by the app are the old hand-deploy path; they stop
working on Dec 14 2026 and should not be used.

Nothing here touches the live site until the owner says so. Order:

1. **Back up** the live social.marvaroofing.com files and the old database (`u557323427_socialstudio`).
2. **Renderer v2** on the VPS: see `renderer/README.md`. It runs beside the old renderer on its own port.
3. **Staging app**: a new Node.js site on Hostinger (for example `studio-staging.marvaroofing.com`),
   entry file `app/server.mjs`, Node 22.18 or newer, deployed from this repository's `app/` folder.
4. Set the environment variables below in hPanel, open the staging site, sign in, and run one real
   photo and one real video through to a Metricool **draft**.
5. With the owner's OK: point social.marvaroofing.com at the new app. The old files stay in the backup.

## Environment variables (hPanel only, never in the repo)

| Name | What |
|---|---|
| `DB_HOST`, `DB_PORT` | `127.0.0.1`, `3306` |
| `DB_USER`, `DB_PASSWORD`, `DB_NAME` | A new MariaDB database for Studio 2 (tables are prefixed `ss2_`) |
| `RENDERER_URL` | `https://video.marvaroofing.com` |
| `RENDERER_SECRET` | Same 32+ character secret as on the VPS |
| `DRIVE_FOLDER_ID` | The "Marketing Inbox" folder id |
| `GOOGLE_SERVICE_ACCOUNT_B64` | Service account JSON key, base64. Share the inbox folder with its email as Viewer. |
| `METRICOOL_TOKEN`, `METRICOOL_USER_ID`, `METRICOOL_BLOG_ID` | Metricool API access (Advanced plan) |
| `APP_USERS` | `george:scrypt$...` lines from `node scripts/hash-password.ts george` |
| `SESSION_SECRET` | 32+ random characters |
| `TICK_MINUTES` | How often to check Drive (default 5) |
| `ANALYZE_PER_DAY` | Most Drive files the Studio checks per day, newest first (default 30) |

The Studio applies its own rules for footage review, captions, reels, posting, and performance.
The rules run on the Studio and renderer. They require no Claude or vidIQ account.
Share the recorded intro and outro, logo, and music folder with the Drive service account for branded reels.

## Local checks

```
cd app && npm ci && npm run check          # typecheck + tests
node scripts/demo.ts                        # demo with fake services at http://localhost:3000
cd ../renderer && python3 -m unittest test_renderer
```

## YouTube finishing step (optional)

Shorts upload Private through Metricool. The Studio checks Marva's channel every
`YOUTUBE_FINISH_MINUTES` (default 30), fixes each new Private Short's description sign-off,
category (Howto & Style), made-for-kids (No) and language, keeps Metricool's title and tags, and
then makes it Public. Anything that breaks the Texas insurance rules stays Private and is shown
on the home page.

Env vars: `YOUTUBE_CLIENT_ID`, `YOUTUBE_CLIENT_SECRET` (Google Cloud OAuth "Web application"
client with redirect URI `<PUBLIC_URL>/youtube/callback`), optional `PUBLIC_URL` (defaults to
https://studio-staging.marvaroofing.com). Then sign in and click **Connect YouTube** on the home
page. The refresh token is stored encrypted in `ss2_settings` with a key from `SESSION_SECRET`.
