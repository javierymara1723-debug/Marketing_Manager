import { test } from "node:test";
import assert from "node:assert/strict";
import { vidiqHealth } from "../src/integrations/vidiq.ts";

function fakeFetch(tools: string[], status = 200): typeof fetch {
  return (async (_url: string, init: RequestInit) => {
    const msg = JSON.parse(String(init.body));
    const headers = new Headers({ "content-type": "application/json", "mcp-session-id": "s1" });
    if (status !== 200) return new Response("no", { status, headers });
    if (msg.id === undefined) return new Response(null, { status: 202, headers });
    const result = msg.method === "tools/list" ? { tools: tools.map((name) => ({ name })) }
      : msg.method === "tools/call" ? { content: [{ type: "text", text: JSON.stringify({ balance: 5873 }) }] } : {};
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }), { headers });
  }) as typeof fetch;
}

test("vidiq health: all reel tools present", async () => {
  const r = await vidiqHealth("k", fakeFetch(["vidiq_voiceover_generate", "vidiq_edit_media", "vidiq_job_poll", "vidiq_balance"]));
  assert.equal(r.ok, true);
  assert.match(r.detail, /5873 credits/);
});
test("vidiq health: read-only key lacks voiceover", async () => {
  const r = await vidiqHealth("k", fakeFetch(["vidiq_balance", "vidiq_job_poll"]));
  assert.equal(r.ok, false);
  assert.match(r.detail, /vidiq_voiceover_generate/);
});
test("vidiq health: refused key and missing key", async () => {
  assert.match((await vidiqHealth("k", fakeFetch([], 401))).detail, /refused the key/);
  assert.match((await vidiqHealth(undefined)).detail, /not set/);
});
