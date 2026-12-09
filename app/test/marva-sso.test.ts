import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { MemoryRepository } from "../src/db/repository.ts";
import { Studio } from "../src/domain/studio.ts";
import { buildApp } from "../src/web/app.ts";
import { readSession } from "../src/web/auth.ts";
import { createMarvaSsoClient, ssoClientFor, studioName } from "../src/web/marvaSso.ts";

// Marva staff sign in through the CRM (Dec 9): the CRM's signed answer becomes a Studio session.
const crm = "https://crm.marvaroofing.com";
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const spki = publicKey.export({ type: "spki", format: "der" }).toString("base64");
const transport = (async () => new Response(JSON.stringify({ issuer: crm, keys: [{ kid: "k1", alg: "EdDSA", spki }] }))) as typeof fetch;
const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
function answer(client: string, nonce: string, user: object, key = privateKey) {
  const now = Math.floor(Date.now() / 1000);
  const head = b64({ alg: "EdDSA", kid: "k1" }), body = b64({ v: 1, iss: crm, aud: client, iat: now, exp: now + 120, nonce, user });
  return `${head}.${body}.${sign(null, Buffer.from(head + "." + body), key).toString("base64url")}`;
}
function app() {
  const repo = new MemoryRepository();
  return buildApp({ studio: new Studio(repo), repo, pipeline: {} as any, users: new Map(), preview: () => ({ url: "", headers: {} }),
    sessionSecret: "s".repeat(32), secureCookies: true, marvaSso: createMarvaSsoClient({ client: "social-staging", transport }) });
}

test("the site picks its CRM client and approvals keep George's Studio name", () => {
  assert.equal(ssoClientFor(undefined), "social-staging");
  assert.equal(ssoClientFor("https://social.marvaroofing.com/"), "social");
  assert.equal(ssoClientFor("http://localhost:3000"), null);
  assert.equal(studioName({ id: "1", username: "georgev", email: "george@marvaroofing.com", admin: true }), "george");
  assert.equal(studioName({ id: "2", username: "martha", email: null, admin: false }), "martha");
});

test("start goes to the CRM and a good answer signs the person in once", async () => {
  const a = app();
  const start = await a.inject({ method: "GET", url: "/staff-sign-in/start" });
  assert.equal(start.statusCode, 303);
  const to = new URL(start.headers.location as string);
  assert.equal(to.origin + to.pathname, crm + "/sso/authorize");
  assert.equal(to.searchParams.get("client"), "social-staging");
  const flow = String(start.headers["set-cookie"]).split(";")[0];
  const state = to.searchParams.get("state")!, nonce = to.searchParams.get("nonce")!;
  const url = `/staff-sign-in/marva?state=${state}&assertion=${answer("social-staging", nonce, { id: "1", username: "georgev", email: "george@marvaroofing.com", admin: true })}`;
  const done = await a.inject({ method: "GET", url, headers: { cookie: flow } });
  assert.equal(done.headers.location, "/");
  const session = ([] as string[]).concat(done.headers["set-cookie"] as any).find((c) => c.startsWith("ss2_session="))!;
  assert.equal(readSession(session.split(";")[0], "s".repeat(32)), "george");
  const again = await a.inject({ method: "GET", url, headers: { cookie: flow } });
  assert.equal(again.headers.location, "/?staffSignIn=failed", "an answer works once");
});

test("an answer for another app or with a wrong key is refused", async () => {
  const a = app();
  const start = await a.inject({ method: "GET", url: "/staff-sign-in/start" });
  const to = new URL(start.headers.location as string), flow = String(start.headers["set-cookie"]).split(";")[0];
  const state = to.searchParams.get("state")!, nonce = to.searchParams.get("nonce")!;
  const other = generateKeyPairSync("ed25519").privateKey;
  for (const assertion of [answer("canvass", nonce, { id: "1" }), answer("social-staging", nonce, { id: "1" }, other)]) {
    const r = await a.inject({ method: "GET", url: `/staff-sign-in/marva?state=${state}&assertion=${assertion}`, headers: { cookie: flow } });
    assert.equal(r.headers.location, "/?staffSignIn=failed");
  }
});

test("without the CRM sign-in configured the routes are off", async () => {
  const repo = new MemoryRepository();
  const a = buildApp({ studio: new Studio(repo), repo, pipeline: {} as any, users: new Map(), preview: () => ({ url: "", headers: {} }), sessionSecret: "s".repeat(32), secureCookies: true });
  assert.equal((await a.inject({ method: "GET", url: "/staff-sign-in/start" })).statusCode, 404);
});
