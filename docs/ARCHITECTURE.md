# Marva Social Studio 2 — Architecture

A clean rebuild of social.marvaroofing.com. It replaces the old Social Studio code and keeps the
existing hosting: Hostinger Node.js web hosting for the app, the Hostinger VPS for video rendering.

## Goal

Drop job photos and videos into one Google Drive folder. The system picks the best ones, edits
them, writes English and Spanish posts under Marva's rules, and puts every post in one approval
queue. A person approves. Approved posts go to Metricool as drafts or scheduled posts. Nothing
publishes without a human approval, and every item always has exactly one visible status.

## Parts

```
Google Drive  ──►  app (Hostinger Node.js)  ──►  Metricool  ──►  Facebook / TikTok / YouTube / GBP
  "Marketing         │  intake, AI selection,
   Inbox" folder     │  drafting, rule checks,
                     │  approval queue, sending
                     ▼
              renderer (Hostinger VPS, Docker + ffmpeg)
                 multi-clip vertical reels, captions, voice
```

| Part | Where | Job |
|---|---|---|
| `app/` | Hostinger Node.js hosting, social.marvaroofing.com | Web app, database, Claude calls, Drive intake, Metricool sending |
| `renderer/` | VPS `video.marvaroofing.com` | Turns approved clip plans into MP4s; serves finished files at unguessable URLs |
| MariaDB | Hostinger | Media items, posts, status history |
| Claude API | Anthropic | Photo/video selection, captions, rule self-review |
| Metricool API | Metricool (Advanced plan) | Scheduling and publishing; the only publisher |

## Statuses (the spine)

Every source file is a **media item**; every caption-plus-media for one platform and one language
is a **post**. Allowed status changes are defined in `app/src/domain/status.ts`; anything else is
refused and logged.

Media: `new → analyzing → selected | rejected | failed`

Post: `drafting → needs_fix | ready_for_review → approved → sending → scheduled → published`,
with `failed` and `rejected` as exits. Editing an approved post sends it back to rule checks and
review. A post is marked `scheduled` only after Metricool returns a post id.

## Media filtering (Dec 6, 2026)

Every Drive file passes these, cheapest first; a file that fails never costs a Claude call.
The reason shows in the Photo library, where "Use it anyway" overrides it for good.

1. Intake: export names from editing apps, files over 1 GB, and byte-for-byte copies (Drive md5).
2. Video server `POST /inspect`: under 720p, under 23 fps, under 2.5 s, heavily compressed copies,
   mostly dark/blurry/shaky, more than 2 hard cuts, or a mastered soundtrack (music or voiceover)
   on a clip that has cuts or lacks camera tags. Rules: `app/src/domain/mediaQuality.ts`.
3. Duplicates across the library (`app/src/domain/duplicates.ts`): same photo, a still grabbed from
   a video, a Live Photo's motion clip, the same video again. The copy in a post or the bigger/longer one stays.
4. Claude sees 10 frames per video plus a zoom of any logo or text that stays fixed while the camera
   moves, with the measured hints, and rejects captions, watermarks and app logos.

Files picked before these checks get them once (`recheckLibrary`), except files in a post or kept by a person.

## Rules

`app/src/domain/rules.ts` is the single rulebook. Claude is given the rules when drafting, and the
same file runs automatic checks on every draft (Texas insurance-law language, insurer names,
coverage promises, signature, hashtags, length, links). A post with a blocking violation cannot be
approved.

## Safety defaults

- Originals in Drive are never modified or deleted.
- Metricool posts are created with `draft: true` unless the approver chooses a time.
- Media sent to Metricool must be a public, non-expiring URL; the renderer issues a random
  128-bit path only for approved outputs.
- Secrets live only in Hostinger environment variables, never in the repo or browser.

## Build order

1. Core: statuses, rulebook, database, tests. 
2. AI drafting and selection (Claude). 
3. Renderer v2 on the VPS. 
4. Drive intake, approval screen, Metricool sending. 
5. Back up the live site, deploy to a staging subdomain, then switch over with the owner's OK.

## What's working (Dec 6, 2026)

Every 6 hours (on the VPS cron's `/cron/tick`) the app reads per-post numbers from Metricool's
analytics for Facebook reels and posts, TikTok and YouTube (`app/src/integrations/metricoolStats.ts`),
links each item to the Studio post with the same words, platform and time (`app/src/domain/results.ts`),
and stores the latest numbers in `ss2_post_stats`. The "What's working" page scores every item
against a typical item on its own platform and turns topic, language and time-of-day groups into
"make more" and "make less" calls. It also compares the 2 + 2 a day volume test (Dec 7 to Jan 3)
with the same number of days before it.

Google Business "Learn more" links carry `utm_source=google&utm_medium=organic&utm_campaign=gbp_post`
so Google Analytics can count visits from Studio posts.

Every pull request runs the app's type check and tests and the renderer's tests (`.github/workflows/test.yml`).
