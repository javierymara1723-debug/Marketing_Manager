import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryRepository } from "../src/db/repository.ts";
import { Studio } from "../src/domain/studio.ts";
import { buildApp } from "../src/web/app.ts";
import { hashPassword, makeSession } from "../src/web/auth.ts";
import { Neighbors, feedUrlOk, type ReplyWriter } from "../src/neighbors.ts";
import {
  channelOf, channelOfCampaign, countReplies, finishReply, looksRelevant, neighborsLink, parseFeed, parseGroup, searchLink, unwrapLink,
} from "../src/domain/neighbors.ts";
import { summarizeLeads, type Lead } from "../src/domain/leads.ts";

const NOW = Date.parse("2026-12-09T15:00:00Z");
const FEED = "https://www.google.com/alerts/feeds/123456789/987654321";
const ATOM = `<?xml version="1.0" encoding="utf-8"?><feed xmlns="http://www.w3.org/2005/Atom">
<entry><id>tag:1</id><title type="html">Anyone know a good &lt;b&gt;roofer&lt;/b&gt; in McAllen?</title>
<link href="https://www.google.com/url?rct=j&amp;sa=t&amp;url=https://www.reddit.com/r/McAllen/comments/abc/anyone_know_a_good_roofer/&amp;ct=ga"/>
<published>2026-12-09T12:00:00Z</published><content type="html">Hail hit our street last night, need someone to check the &lt;b&gt;roof&lt;/b&gt;</content></entry>
<entry><id>tag:2</id><title>Best rooftop bar in Edinburg</title><link href="https://www.google.com/url?url=https://www.reddit.com/r/RGV/comments/xyz/"/><content>rooftop bar roof deck</content></entry>
<entry><id>tag:3</id><title>City council meeting</title><link href="https://example.com/news"/><content>budget</content></entry>
</feed>`;

test("group links become one-tap searches; other links are refused", () => {
  const fb = parseGroup("https://www.facebook.com/groups/mcallenhomeowners/?ref=share", "McAllen Homeowners", "g1")!;
  assert.equal(fb.url, "https://www.facebook.com/groups/mcallenhomeowners/");
  assert.equal(searchLink(fb, "roof leak"), "https://www.facebook.com/groups/mcallenhomeowners/search/?q=roof%20leak");
  const rd = parseGroup("https://www.reddit.com/r/RGV/comments/1", "", "g2")!;
  assert.equal(rd.name, "r/RGV");
  assert.equal(searchLink(rd, "techo"), "https://www.reddit.com/r/RGV/search/?q=techo&restrict_sr=1&sort=new");
  assert.equal(searchLink(parseGroup("https://nextdoor.com/news_feed/", "", "g3")!, "roofer"), "https://nextdoor.com/search/posts/?query=roofer");
  assert.equal(parseGroup("https://www.facebook.com/marvaroofing", "", "x"), null);
  assert.equal(parseGroup("javascript:alert(1)", "", "x"), null);
  assert.equal(channelOf("https://m.facebook.com/groups/1"), "facebook_group");
});

test("Google Alerts feeds are read, links unwrapped, and only roof talk is kept", () => {
  const entries = parseFeed(ATOM);
  assert.equal(entries.length, 3);
  assert.equal(entries[0]!.url, "https://www.reddit.com/r/McAllen/comments/abc/anyone_know_a_good_roofer/");
  assert.equal(entries[0]!.title, "Anyone know a good roofer in McAllen?");
  assert.ok(looksRelevant(`${entries[0]!.title} ${entries[0]!.text}`));
  assert.ok(!looksRelevant(`${entries[1]!.title} ${entries[1]!.text}`), "rooftop bar is not a roof job");
  assert.ok(!looksRelevant("City council budget"));
  assert.ok(looksRelevant("Se me está metiendo el agua, tengo goteras"));
  assert.equal(unwrapLink("https://example.com/a"), "https://example.com/a");
  assert.ok(feedUrlOk(FEED));
  assert.ok(!feedUrlOk("https://evil.example/alerts/feeds/1"));
  assert.ok(!feedUrlOk("http://www.google.com/alerts/feeds/1/2"));
});

test("replies keep Texas insurance rules and the Spanish glossary", () => {
  const bad = finishReply({ worthReplying: true, why: "", language: "en", reply: "We can cover your deductible, call 956-217-9989 #roof" });
  assert.ok(bad.problems.some((p) => p.rule === "texas-claims-law" && p.severity === "block"));
  assert.ok(bad.problems.some((p) => p.rule === "no-hashtags"));
  const es = finishReply({ worthReplying: true, why: "", language: "es", reply: "Revisa si tu techo tiene bajo techo sintético. Llama al 956-217-9989." });
  assert.match(es.reply, /papel sintético/);
  assert.equal(es.problems.filter((p) => p.severity === "block").length, 0);
});

test("tracked links credit leads to the community channel", () => {
  const link = neighborsLink("nextdoor");
  assert.equal(link, "https://marvaroofing.com/?utm_source=nextdoor&utm_medium=community&utm_campaign=neighbors_nextdoor");
  assert.match(neighborsLink("facebook_group"), /utm_source=facebook&/);
  assert.equal(channelOfCampaign("neighbors_reddit"), "reddit");
  assert.equal(channelOfCampaign("studio_metal"), null);
  const lead: Lead = { id: "1", at: "2026-12-09T10:00:00Z", customerId: "c", source: "website", sourceLabel: "Website", channel: "website", utmSource: "nextdoor", utmMedium: "community", utmCampaign: "neighbors_nextdoor" };
  assert.equal(summarizeLeads([lead], NOW, 28, true).bySource[0]!.label, "Nextdoor (Neighbors)");
});

test("weekly count only counts the last 7 days", () => {
  const log = [
    { at: "2026-12-09T10:00:00Z", channel: "reddit" as const, by: "george", url: null },
    { at: "2026-12-08T10:00:00Z", channel: "reddit" as const, by: "george", url: null },
    { at: "2026-11-20T10:00:00Z", channel: "nextdoor" as const, by: "george", url: null },
  ];
  assert.deepEqual(countReplies(log, NOW), [{ channel: "reddit", label: "Reddit", replies: 2 }]);
});

async function setup(writer: ReplyWriter | null = null) {
  const repo = new MemoryRepository();
  const fetched: string[] = [];
  const neighbors = new Neighbors({
    repo, writer, now: () => NOW,
    fetch: (async (url: string) => { fetched.push(url); return new Response(ATOM, { status: 200 }); }) as unknown as typeof fetch,
  });
  const app = buildApp({
    studio: new Studio(repo), repo, pipeline: {} as any, users: new Map([["george", hashPassword("correct horse battery")]]),
    preview: () => ({ url: "", headers: {} }), sessionSecret: "s".repeat(32), secureCookies: true, neighbors,
  });
  const headers = { cookie: `ss2_session=${makeSession("george", "s".repeat(32))}`, "x-requested-with": "ss2" };
  return { app, neighbors, headers, fetched };
}

test("Neighbors page: groups, alert scan, draft, posted and skip", async () => {
  const writer: ReplyWriter = { write: async (_s, prompt) => {
    assert.match(prompt, /Reddit users dislike businesses/);
    return { worthReplying: true, why: "Asks for a roofer", language: "en", reply: "George here, with Marva Roofing in Edinburg. After hail, check for dented vents and loose granules in the gutters. Happy to take a look for free: 956-217-9989." };
  } };
  const { app, headers, fetched } = await setup(writer);
  assert.equal((await app.inject({ method: "GET", url: "/api/neighbors" })).statusCode, 401);

  let r = await app.inject({ method: "POST", url: "/api/neighbors/groups", headers, payload: { url: "https://www.reddit.com/r/McAllen/", name: "" } });
  assert.equal(r.statusCode, 200);
  r = await app.inject({ method: "POST", url: "/api/neighbors/groups", headers, payload: { url: "https://www.facebook.com/marvaroofing" } });
  assert.equal(r.statusCode, 422);
  r = await app.inject({ method: "POST", url: "/api/neighbors/feeds", headers, payload: { url: "https://example.com/feed", label: "x" } });
  assert.equal(r.statusCode, 422);
  r = await app.inject({ method: "POST", url: "/api/neighbors/feeds", headers, payload: { url: FEED, label: "roofer McAllen" } });
  assert.equal(r.statusCode, 200);
  // Adding an alert checks it right away.
  for (let i = 0; i < 50 && !fetched.length; i++) await new Promise((res) => setTimeout(res, 10));
  await new Promise((res) => setTimeout(res, 50));
  r = await app.inject({ method: "POST", url: "/api/neighbors/scan", headers });
  assert.equal(r.json().added, 0, "same post is not found twice");
  assert.ok(fetched.every((u) => u === FEED));

  let v = (await app.inject({ method: "GET", url: "/api/neighbors", headers })).json();
  assert.equal(v.found.length, 1);
  assert.equal(v.found[0].channel, "reddit");
  assert.equal(v.checklist[0].name, "r/McAllen");
  assert.ok(v.checklist[0].searches.length >= 4);

  r = await app.inject({ method: "POST", url: "/api/neighbors/draft", headers, payload: { text: v.found[0].title + " " + v.found[0].text, channel: "reddit" } });
  assert.equal(r.statusCode, 200);
  assert.match(r.json().reply, /Marva Roofing/);
  assert.equal(r.json().problems.length, 0);
  assert.match(r.json().link, /neighbors_reddit/);

  r = await app.inject({ method: "POST", url: "/api/neighbors/posted", headers, payload: { channel: "reddit", url: v.found[0].url, foundId: v.found[0].id } });
  assert.equal(r.statusCode, 200);
  v = (await app.inject({ method: "GET", url: "/api/neighbors", headers })).json();
  assert.equal(v.found.length, 0, "answered post leaves the list");
  assert.deepEqual(v.week, [{ channel: "reddit", label: "Reddit", replies: 1 }]);
});

test("a post not worth answering gets no reply text", async () => {
  const { app, headers } = await setup({ write: async () => ({ worthReplying: false, why: "It's about a rooftop bar", language: "en", reply: "ignored" }) });
  const r = await app.inject({ method: "POST", url: "/api/neighbors/draft", headers, payload: { text: "Best rooftop bar downtown?", channel: "facebook_group" } });
  assert.equal(r.json().reply, "");
  assert.equal(r.json().worthReplying, false);
});

test("the Studio drafts bilingual Neighbors replies without a connected provider", async () => {
  const { app, headers } = await setup();
  const request = (text: string, note?: string) => app.inject({
    method: "POST", url: "/api/neighbors/draft", headers, payload: { text, channel: "facebook_group", note },
  });
  const english = await request("Does anyone recommend a roofer to inspect my roof after the hail?");
  assert.equal(english.statusCode, 200);
  assert.match(english.json().reply, /From the ground.*Marva Roofing.*free inspection/);
  assert.deepEqual(english.json().problems.filter((p: { severity: string }) => p.severity === "block"), []);
  const spanish = await request("Busco un techero porque tengo goteras en mi techo.");
  assert.equal(spanish.json().language, "es");
  assert.match(spanish.json().reply, /desde adentro.*inspección gratis/);
  const removed = await request("Does anyone recommend a roofer after the hail?", "No business replies");
  assert.equal(removed.json().worthReplying, false);
  assert.equal(removed.json().reply, "");
});
