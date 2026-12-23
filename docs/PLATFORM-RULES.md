# Platform posting rules (built into the Studio)

Researched December 4, 2026; checked again against the platforms' own pages December 23, 2026 (see
"December 23 check" below). The numbers live in `app/src/domain/platformRules.ts`; every
draft is written with them, checked against them, and checked again right before it goes to
Metricool. A post that breaks a rule can't be approved or sent.

## Every platform
- Caption must match the photo or video. No unrelated hashtags.
- The video itself (voice and on-screen words) asks for a call, never for a comment: one video goes to every platform, and Meta demotes posts that ask for comments.
- No engagement bait: never "like/share/tag/comment YES if...". (Meta, TikTok, YouTube all demote it.)
- No reused captions: the same text can't go to the same platform twice within 90 days.
- No fake reviews, fake urgency, ALL-CAPS strings or repeated punctuation.
- Only marvaroofing.com links. Marva's Texas insurance rules (rules.ts) apply on top of all of this.
- Footage must be our own and clean: no other app's watermark (CapCut, TikTok, InShot), no baked-in music.

## Google Business Profile
- Up to 1,500 characters; Marva writes 2-3 plain sentences.
- **No phone numbers in the text** (Google rejects posts with contact info it can't verify; the profile's Call button covers it). No hashtags, no emoji.
- **Learn more button:** the matching marvaroofing.com page goes alone on the last line. Metricool turns it into Google's Learn more button and removes it from the text. Checked on 67 live posts: every post with the link on its own last line got the button; every post with the link anywhere else did not.
- Photo only (JPG/PNG, under 5 MB). Metricool can't attach a video to a post.
- Sent as `gmbData.type = "publication"`. Event and offer posts aren't available through Metricool.
- At most 2 a day.

## Facebook (posts, Reels, Stories)
- Reels: 3-90 seconds, 9:16, 1080x1920 recommended. Meta caps API Reels at 30 per Page per day; we stop at 25.
- Stories: no caption; video 3-60 seconds.
- 4 hashtags (Meta flags long captions with lots of hashtags as spam; 5 or fewer is their own advice).
- Call to action: "Send us a message for a free inspection" instead of "Comment ROOF" (Meta calls asking for a comment word "comment baiting" and shows those posts to fewer people). Decided by George Dec 4.
- Reach (2026): original footage, short vertical video, shares to DMs and real comments count most; captions open with the words homeowners search (roof leak, hail damage, the city) and may end with one real question about their roof.
- Mentions: Metricool can tag up to 3 Facebook Pages per post (not personal profiles), written as @[page id]. Only tag a manufacturer when the job really used their product.
- Reels carry a video title (`facebookData.title`, up to 100 characters).

## TikTok
- 5 hashtags, always #MarvaRoofing #RGV #956 #RioGrandeValley plus the topic (the pattern on our best TikToks).
- Caption up to 2,000 characters through Metricool (TikTok's own API: 2,200). Written as one line because the API drops line breaks.
- Video 3 seconds to 10 minutes, 9:16.
- "Your brand" disclosure on (`commercialContentOwnBrand`): required when a business promotes itself; TikTok labels it "Promotional content".
- AI label on (`isAigc`): reels use an AI voiceover, and TikTok requires a label on realistic AI audio.
- Business accounts may only use TikTok's Commercial Music Library or music we hold a commercial license for. Our Drive music must be licensed for business use.
- About 15 API posts per account per day (shared by every app); we stop at 12, at least 5 minutes apart.
- Don't push people off TikTok ("link in bio" is fine; no URLs in the caption).

## YouTube Shorts
- Up to 3 minutes, vertical or square. Music claims block Shorts over 1 minute.
- Title: an AI-written search question (what a homeowner would type), under 60 characters ending "| Marva Roofing" (YouTube's limit is 100; no < or >). Modeled on our best Shorts ("¿Tu techo está listo para el calor de Texas?").
- Tags: the same 32-tag set every time (496 of YouTube's 500 characters), the set that scored 100% in vidIQ on the Nov 22-24 Shorts. It lives in YOUTUBE_TAGS in metricool.ts.
- Description up to 5,000; 6 hashtags (YouTube ignores all hashtags past 60; 3 show above the title).
- Uploaded **Private**, Made for kids = No, category Howto & Style. The twice-daily finishing task makes them Public.
- AI disclosure is off: YouTube asks for it on realistic AI scenes, altered real events or real people made to say things. AI help with scripts, titles and color is exempt. A stock AI narrator over real footage is in neither of its lists (Dec 23), so check this page again if YouTube adds narration.
- Metricool allows 20 uploads a day; we stop at 8.

## Instagram (back Dec 8 2026)
- On only while Metricool shows an Instagram account connected to the brand (checked at start and every tick; /health shows it).
- Max 5 hashtags (since Dec 2025), caption 2,200, Reels 3 s-15 min. Links in captions aren't clickable.
- Same 5 tags as TikTok: #MarvaRoofing #RGV #956 #RioGrandeValley + one topic tag.
- Caption call to action: "Send us a DM for a free inspection." (Meta's comment-bait rule; nothing answers comments automatically). The video itself asks for a call.
- Photo posts share the Facebook photo caption; reels share the reel caption. Photos are centre-cropped to Instagram's allowed shapes (4:5 tall to 1.91:1 wide); a phone's 3:4 photo is otherwise refused.
- Reels carry Meta's "AI info" label (isAiGenerated) because of the AI voiceover.
- Trial Reels: one language a day (English on odd dates, Spanish on even) goes out as TRIAL_REEL, shown to non-followers first. Metricool drafts are never trials.
- Carousels: a photo post sends every photo picked (up to 10) on Instagram and Facebook; Autopilot picks 4 photos when a roof system has 8 or more fresh ones, else 1. Google Business keeps one photo.
- Alt text on every Instagram photo, from what the AI saw in it (up to 100 characters).
- Showcase (George, Dec 9): one extra Instagram post a day from the best finished shingle, metal or commercial roof photos (score 70+, the AI description says finished, nothing about damage, crew or tear-off). It takes turns: photo post EN, photo reel ES, photo reel EN, photo post ES (a reel never in that day's Trial Reel language). Its own time (12:25 PM, else 8:15 PM or 9:40 AM), counted first in Instagram's daily limit. A photo is shown again only after 60 days. Photo reels show 3-6 photos, each again with a new motion. Switch: Autopilot page, "Instagram showcase".
- Valley cities (George, Dec 9: "connect this to work in the Rio Grande Valley"): every Autopilot piece names one Valley city in its first line, in turn (McAllen, Edinburg, Mission, Pharr, Weslaco, Harlingen, Brownsville, San Juan, Mercedes, Rio Grande City), as a city we serve, never as where the job was unless the facts say so. Instagram location tags are not in Metricool's API (planner only), so the city goes in the caption.
- George approved this plan Dec 8 2026 ("Yes, the full plan").
- Autopilot: reels in English and Spanish (2 reels = 4 posts a day); photo posts in ONE language each, alternating, at most 2 a day, so the grid never shows the same photo twice.

## LinkedIn company page (on since Dec 9 2026)
- Audience: property and facility managers, building owners, general contractors, future sales hires. The ask is a free commercial roof assessment with a photo report.
- **No links** anywhere in the post: one outside link cuts reach about 19% (van der Blom, 1.3M posts), and the link-in-first-comment trick was penalized from early 2026. Phone number instead; the page's Contact us button carries the tracked link.
- 3 hashtags: #CommercialRoofing (#TechosComerciales in Spanish) + topic + #RGV. Body up to ~1,000 characters, 3 to 8 short lines, first line a hook (it shows before "see more"). LinkedIn's limit is 3,000.
- Photos only for now (reels are made for homeowners). One post a day at most; the plan is Tue-Fri 11 AM Central (Metricool best-time data for Marva's page).
- Banned: engagement pods, comments posted by tools, any software that automates invites, messages, profile visits or scraping. Invites and messages to buyers are sent by a person.
- Metricool: provider `linkedin` (company page urn:li:organization:67328938), `linkedinData: { type: "post", previewIncluded: false }`.
- ON since Dec 9 2026 (George approved, chose automatic). LinkedIn autopilot (app/src/linkedin.ts, plan in app/src/domain/linkedin.ts): Tue commercial job, Wed facility tip, Thu hiring (EN/ES alternating weeks), Fri customer care, 11 AM CT, made from noon the day before. Stop/Start on the Autopilot page.

## Pinterest (on since Dec 16 2026)

George's plan (Dec 16, approved on a card): finished-job photos only, one pin a day.

- Autopilot picks one finished photo a day (same "finished, score 70+" check as the Instagram showcase), not pinned in the last 90 days, a different roof system than the last pin when possible, about 8:05 PM Central. English and Spanish take turns by day (opposite to the showcase).
- Board per roof system, matched by name: Shingle -> "Shingles Roof System", Metal -> "Standing Seam Metal Roof System", Flat/TPO -> a board with Flat, TPO or Commercial in its name. No board, no pin for that system.
- Title (Pinterest's 100-character field): search words + Valley city + "| Marva Roofing", e.g. "New Metal Roof in McAllen, TX | Marva Roofing".
- Description: up to 500 characters, no hashtags (they no longer help on Pinterest), no emoji, no links in the text; phone and marvaroofing.com in the sign-off.
- Link: the roof system's marvaroofing.com page with utm_source=pinterest, utm_campaign=studio_<system>, utm_content=pin_<language>.
- Only while Metricool shows Pinterest on the brand; Autopilot page has a Pinterest box to turn it off.
- Metricool: boards from GET /v2/scheduler/boards/pinterest; post field pinterestData {boardId, pinTitle, pinLink}.

## December 23 check

What was read: YouTube's spam, AI disclosure and tags pages; TikTok's API sharing rules, brand disclosure and AI label pages; Meta's Reels API, Instagram publishing, original content, engagement bait and AI label pages; Google Business posts and content policy; Pinterest community guidelines; LinkedIn's 2026 authentic content post; Metricool's limits and media requirements. TikTok's Community Guidelines and LinkedIn's Professional Community Policies block automated reading, so a person has to read those.

Now enforced:
- Video length is checked with the real length, at approval and again before sending (before, only photo or video was checked). Facebook Reels: 3 to 90 seconds.
- Reels no longer say "Comment ROOF" / "Comenta TECHO". They say "Call us for a free inspection" / "Llámanos para una inspección gratis". TikTok and YouTube captions keep "Comment ROOF" (YouTube says asking for comments is fine).

Open:
- **Facebook AI label.** Meta requires a label on "a reel narrated with a realistic AI-generated voiceover", and since Dec 2, 2026 unlabeled posts can be left out of recommendations on Instagram and Facebook. Instagram reels and stories carry the label. Metricool has no such setting for Facebook, so Facebook Reels and Stories go out without it. Meta's own API has `is_ai_generated` on `/{page-id}/video_reels`, only when the reel is created.

Limits per rolling 24 hours: Facebook 30 API Reels per Page, Instagram 100 API posts, TikTok about 15, YouTube 20 through Metricool. Metricool's own YouTube quota can also run out for the day.

## Sources
- Dec 23: support.google.com/youtube/answer/2801973, /14328491, /146402; developers.tiktok.com/docs/en/content-sharing-guidelines; support.tiktok.com (promoting a brand; AI-generated content); help.instagram.com/761121959519495; about.fb.com/news/2024/04/metas-approach-to-labeling-ai-generated-content-and-manipulated-media (Dec 2, 2026 update); transparency.meta.com engagement bait; developers.facebook.com/docs/graph-api/reference/page/video_reels; support.google.com/business/answer/7213077; policy.pinterest.com/en/community-guidelines; help.metricool.com daily posting limits and publishing requirements
- LinkedIn: news.linkedin.com/2026/authentic-content-and-conversations (Mar 2026); agilitypr.com "The LinkedIn link tax" (Aug 2026); socialinsider.io LinkedIn best practices 2026; news.designrush.com LinkedIn connection request limits
- Google: support.google.com/business/answer/7213077 and /7342169
- Meta: developers.facebook.com/docs/video-api/guides/reels-publishing, developers.facebook.com/documentation/video-api/page-stories-api, creators.facebook.com/blog/combating-unoriginal-content (Jul 2025), Meta engagement-bait guidelines (transparency.meta.com), TechCrunch Apr 24 2025 on Meta spam rules
- TikTok: developers.tiktok.com/doc/content-posting-api-reference-direct-post and /content-sharing-guidelines (Nov 2026), support.tiktok.com AI-generated content, ads.tiktok.com Commercial Music Library
- YouTube: support.google.com/youtube/answer/15424877, /10059070, /14328491, /6390658, /9528076; inauthentic-content update Jul 15 2025
- Metricool: help.metricool.com daily posting limits (Nov 2026), character limits, publishing requirements, API limitations; Metricool's createScheduledPost API description for field names
- Instagram 5-hashtag cap: Social Media Today, Dec 2025
