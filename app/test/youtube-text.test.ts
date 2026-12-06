import { test } from "node:test";
import assert from "node:assert/strict";
import { YoutubeClient } from "../src/integrations/youtube.ts";

test("replaceInDescription swaps only the phrase and keeps title, tags, category, language", async () => {
  const calls: { method: string; url: string; body?: any }[] = [];
  const fake = (async (url: string, init: any = {}) => {
    const method = init.method ?? "GET";
    calls.push({ method, url, body: typeof init.body === "string" ? JSON.parse(init.body) : undefined });
    if (url.includes("oauth2")) return new Response(JSON.stringify({ access_token: "t", expires_in: 3600 }));
    if (method === "GET") return new Response(JSON.stringify({ items: [{ snippet: { title: "T", description: "clava el bajo techo sintético hoy", tags: ["a"], categoryId: "26", defaultLanguage: "es" } }] }));
    return new Response("{}");
  }) as unknown as typeof fetch;
  const yt = new YoutubeClient({ clientId: "c", clientSecret: "s", redirectUri: "r" } as any, "rt", fake);
  const r = await yt.replaceInDescription("s2OMH5KLGvs", "bajo techo sintético", "papel sintético");
  assert.equal(r.changed, true);
  const put = calls.find((c) => c.method === "PUT")!;
  assert.match(put.url, /part=snippet$/);
  assert.deepEqual(put.body, { id: "s2OMH5KLGvs", snippet: { title: "T", description: "clava el papel sintético hoy", categoryId: "26", tags: ["a"], defaultLanguage: "es" } });
  const again = await yt.replaceInDescription("s2OMH5KLGvs", "nope", "x");
  assert.equal(again.changed, false);
});
