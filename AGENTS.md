# Rules for anyone (or any AI tool) changing this code

This repository runs Marva Roofing's Social Studio. It makes posts and reels and sends them to
Metricool on its own, every day, with nobody approving each one. A mistake here goes public.

Read this before you change anything. These are George's standing rules. A pull request that breaks
one of them must not be merged, even when every test is green.

## 1. What gets posted does not change as a side effect

George approves changes to what gets posted (Dec 6, 2026). If your change alters how a post or reel
looks, sounds or reads, or removes or swaps an outside service the Studio depends on (the vidIQ
voice, Claude writing, Metricool, YouTube finishing, Google Drive, the CRM), then:

- say so in plain words in the first lines of the pull request description, and
- get George's yes before it merges.

Why this rule is first: on Dec 11, 2026 a large change removed the reel voice over and the script
writer from `app/src/server.ts`, and rewrote the tests to expect a silent track. Every test passed.
Reels went out with no voice for three days before anyone noticed.

## 2. Never delete or weaken a test to get green

Some tests are George's rules written as code (they say so in a comment). If one fails, the change
is wrong, not the test. If you believe a rule should change, stop and ask George.

## 3. Every reel has a voice over

A reel is never made or sent without a voice over (George, Dec 13, 2026). This is enforced in
several places, and all of them stay:

- `ReelMaker.make` (`app/src/reels/marvaReel.ts`) fails when no voice is connected or the voice
  comes back empty.
- The video server (`renderer/renderer.py`, `voice_check`) listens to the voice track and refuses
  a silent one.
- Approval (`Pipeline.approve`) and the Metricool send (`sendApproved`) refuse a reel whose recipe
  has no voice.
- `app/src/server.ts` must pass a `voice` to `ReelMaker`. `silentReelsOk` is for the demo and the
  tests only.
- Stories have a voice over too (George, Dec 14, 2026): `Stories` (`app/src/stories.ts`) holds a story
  when no voice is connected, the video server refuses a `marva_story` with a silent voice track, and
  `app/src/server.ts` must pass a `voice` to `Stories` (tripwire test in `app/test/web.test.ts`).
- The hourly watchdog (`.github/workflows/watchdog.yml`) fails when the voice is not connected or
  the video server lost its voice check.

## 4. Other standing rules

- Safety: no post tells people to climb or get on their roof. Say to look from the ground or call
  for a free inspection (Dec 9, 2026).
- Insurance (Texas): never name insurance companies, never promise insurance pays, never say Marva
  files or handles claims or covers deductibles.
- Spanish: "synthetic underlayment" is "papel sintético", and "standing seam" stays in English
  (`app/src/domain/glossary.ts`).
- The English and Spanish versions of a reel never use the same clip order or the same opening
  shot. This is enforced when the reel is edited, before it renders (Dec 7 and Dec 9, 2026).
- Reels keep the approved style: George's recorded intro and outro, MusicForSocial music, the Marva
  logo and phone number, raw job footage only.
- New reels put the words and logos where Instagram and Facebook don't cover them, as a regular reel
  and as an ad: `REEL_LAYOUT` in `app/src/domain/safeArea.ts` (George, Dec 23, 2026).
- Anything office staff use is a simple guided 1-2-3-4 flow.

## 5. The footage matches the subject

Every clip is looked at closely before a reel uses it (George, Dec 22, 2026). Standing seam reels went
out showing metal deck from a commercial job, because clips were picked by file and folder names only.

- Metal deck is never a metal roof and never standing seam (`FOOTAGE_SYSTEM` in `app/src/ai/footage.ts`).
- Autopilot uses only clips that were looked at and fit. Its metal reels use only standing seam clips.
- Clips that show only tear-off, plywood or underlayment keep the roof system of their job folder. They are
  never used as standing seam.
- `Pipeline.prepareMedia` checks again when a reel is made, also for clips a person picked. It leaves out
  clips that don't match, and makes no reel when none match.
- `app/src/server.ts` must pass a `footage` looker to `Pipeline` (tripwire test in `app/test/web.test.ts`).
  When Claude isn't connected, no reel is made.

## 6. The day is always full

"No matter what, the day has to be full every day. If we have to reuse and repackage videos, then we can.
Just they cannot have the same opening screen and be the exact same as before as other reels." (George, Dec 25, 2026.)
On Dec 24 and 25 Autopilot made one reel a day, because it only used files that had never been posted.

- New files go first. When they run out, `Autopilot.build` fills the day (`nextFill`) with files posted before,
  the ones seen longest ago first, up to the roof systems a day George chose.
- A repackaged reel never opens on a shot another reel opened on (remembered for a year) and never repeats
  another reel's mix (`reuseShots` in `app/src/reels/marvaReel.ts`). If that can't be done, that reel isn't made
  and other files are tried. A repackaged photo post is never the same post again (`reusePhotos`).
- Stories bring back their oldest photos in a new mix when new ones run out (`repackPhotos`).
- Every other rule here still holds for repackaged posts: voice over, footage match, safety, insurance, Spanish.

## 7. A reel shows different clips

A gutters Short was one clip in different zooms (George, Dec 30, 2026): "We need to have different clips. Even if
we have to reuse them, just reorder them."

- Within a reel, the clip shown least goes next, and never the same clip twice in a row while another still has a
  section (`collectShots` in `app/src/reels/marvaReel.ts`).
- Autopilot makes a reel from at least 4 different clips (`REEL_MIN_CLIPS`) and aims for 6. New clips are topped up
  with clips posted before (`topUpClips`).
- A roof system with fewer clips gets a photo post, and another system gets the reel. Only when nothing else can
  fill the day is a reel made from fewer.

## 8. Deploys

Everything deploys from GitHub (Dec 8, 2026). Pushing to the deploy branch
`claude/project-thread-9akcdl` puts the Studio live within minutes, and the video server installs
the newest commit whose `renderer` check passed. Hostinger does not wait for tests, so merge only
after the Tests workflow is green. `app/setup/renderer.py` must stay an exact copy of
`renderer/renderer.py`.
