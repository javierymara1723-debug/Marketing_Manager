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
| `app/` | Hostinger Node.js hosting, social.marvaroofing.com | Web app, built-in rules, Drive intake, caption templates, Metricool sending |
| `renderer/` | VPS `video.marvaroofing.com` | Measures footage, renders clip plans, and serves finished files at unguessable URLs |
| MariaDB | Hostinger | Media items, posts, status history |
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

The app applies these checks before using Drive footage. The Photo library shows the
reason a file needs attention and offers a review control.

1. Intake: export names from editing apps, files over 1 GB, and byte-for-byte copies (Drive md5).
2. Video server `POST /inspect`: under 720p, under 23 fps, under 2.5 s, heavily compressed copies,
   mostly dark/blurry/shaky, more than 2 hard cuts, or a mastered soundtrack (music or voiceover)
   on a clip that has cuts or lacks camera tags. Rules: `app/src/domain/mediaQuality.ts`.
3. Duplicates across the library (`app/src/domain/duplicates.ts`): same photo, a still grabbed from
   a video, a Live Photo's motion clip, the same video again. The copy in a post or the bigger/longer one stays.
4. The Studio uses measured quality and unambiguous folder and file labels. Claude then looks at frames
   of each picked clip, corrects its roof-system label, and keeps clips that do not show it out of reels. Review new footage
   in the Photo library or put footage someone already reviewed in a Drive subfolder named
   `Reviewed for posting`. The Studio still checks file quality and looks for a roof-system label.

Files picked before these checks get them once (`recheckLibrary`), except files in a post or kept by a person.

## Rules

`app/src/domain/rules.ts` is the single rulebook. The Studio drafts from bilingual templates and
checks each draft (Texas insurance-law language, insurer names,
coverage promises, signature, hashtags, length, links). A post with a blocking violation cannot be
approved.

The built-in reel editor keeps the recorded intro and outro, music, logo, and contact details.
The renderer scores sharpness, motion, light, and shake before the Studio picks usable fresh
segments. The reel body uses timed bilingual on-screen copy.

## Safety defaults

- Originals in Drive are never modified or deleted.
- Metricool posts are created with `draft: true` unless the approver chooses a time.
- Media sent to Metricool must be a public, non-expiring URL; the renderer issues a random
  128-bit path only for approved outputs.
- Secrets live only in Hostinger environment variables, never in the repo or browser.

## Build order

1. Core: statuses, rulebook, database, tests. 
2. Bilingual drafting and rules-based footage selection.
3. Renderer v2 on the VPS. 
4. Drive intake, approval screen, Metricool sending. 
5. Back up the live site, deploy to a staging subdomain, then switch over with the owner's OK.

## What's working

Every 6 hours (on the VPS cron's `/cron/tick`) the app reads per-post numbers from Metricool's
analytics for Facebook and Instagram reels and posts, TikTok and YouTube
(`app/src/integrations/metricoolStats.ts`), links each item to its Studio post when possible, and
stores the latest numbers in `ss2_post_stats`. The score compares available metrics with peers on
the same platform and format. Watch share and social actions carry more weight than views.
Each verified lead tied to a specific reel adds 20 points. The page also compares the 2 + 2 a day
volume test (Dec 7 to Jan 3) with the same number of days before it.

New reels store the opening shot, cuts, length, hook style, angle, music, voice, language, roof
system, and scheduled local time where known. The Facebook Reel link and YouTube Shorts contact
line carry the Studio post ID in `utm_campaign=studio_<topic>_reel_<postId>`. The website keeps
the first campaign seen in the tab. A signed CRM `lead.created` event for a new contact can credit
that post. Existing contacts, direct calls, and messages may still have topic or platform attribution.
YouTube displays ordinary Shorts description links as text.

Every reel has a voice over (vidIQ voices: Chris in English, Francisco in Spanish; `VIDIQ_API_KEY`).
A reel is never made or sent without one: with no voice connected `ReelMaker.make` fails with a
plain reason, an empty voice stops the reel, approval and the Metricool send both refuse a reel
whose recipe has no voice, and a waiting silent reel is made again on the next tick. Claude writes
the spoken script when `ANTHROPIC_API_KEY` is set; otherwise the checked caption is read
(`app/src/reels/localBody.ts`). The video server also listens to the voice track itself
(`voice_check` in `renderer/renderer.py`) and refuses a silent or nearly silent one, whatever the
app sends. Public `/health` reports `reelVoice`, and the hourly watchdog fails when it is false or
when the video server no longer lists the `voicecheck` feature. `AGENTS.md` holds George's standing
rules for anyone changing the code.

Google Business "Learn more" links carry `utm_source=google&utm_medium=organic&utm_campaign=gbp_post`
so Google Analytics can count visits from Studio posts.

Every pull request runs the app's type check and tests and the renderer's tests (`.github/workflows/test.yml`).

## Safe areas (Dec 22, 2026)

The review screen checks where a branded reel's words and logo land against what Instagram and Facebook cover.

1. `measure_layout` in `renderer/renderer.py` draws the same captions and logo overlays on black and reads their
   pixels back at 30 fps, after each render. `POST /jobs/<id>/layout` returns the boxes as shares of the frame
   (saved in `job_layouts`; older reels are measured on first request).
2. `app/src/domain/safeAreas.ts` holds one versioned profile per destination and `checkLayout`, which reports the
   item, the seconds and the move. Paid profiles use Meta's Reels ad advice (14% top, 35% bottom, 6% sides).
   Organic profiles are a drawing, not a published limit. TikTok and Shorts have no profile.
3. The choice of destination, marked roof details and a written OK are saved on the post (`ss2_posts.reel_review`)
   and in its history. An OK or a mark counts only for the video it was given for.
4. `Pipeline.approve` holds a reel only when a person picked an ad destination and something is outside with no
   written OK. Organic reels, including everything Autopilot makes, only get warnings.
5. `textPosition` ("approved" or "safe") moves the words and logo. The default is "approved", the Dec 3 look.
   Changing the default changes every reel, so George decides (AGENTS.md rule 1).

Not checked: faces and roof features are never detected, so the screen offers an eye line guide and hand-made marks
instead. The simple cut and Stories are not measured.
