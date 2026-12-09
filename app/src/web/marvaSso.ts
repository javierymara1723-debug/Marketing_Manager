// "Sign in with Google or your CRM account" for Marva staff, through the Marva CRM (crm.marvaroofing.com). The CRM
// signs the person in (their marvaroofing.com Google account or their CRM password), checks that Social Studio is
// turned on for them in People & settings, and sends back a two-minute Ed25519-signed assertion with their CRM user.
// Same flow as the other Marva apps (marva-crm apps/*/marva-sso-client.mjs). Nothing secret is configured here.
import { createPublicKey, randomBytes, verify, type KeyObject } from "node:crypto";

export const MARVA_SSO_START = "/staff-sign-in/start";
export const MARVA_SSO_CALLBACK = "/staff-sign-in/marva";
const opaque = /^[\w-]{43}$/;
const cookieName = "__Host-marva-app-sso";
const json = (value: string) => JSON.parse(Buffer.from(value, "base64url").toString("utf8"));

export interface CrmUser { id: string; name?: string; username?: string; email: string | null; role?: string; admin: boolean }
export interface MarvaSsoClient {
  clearCookie: string;
  start(): { location: string; cookie: string };
  finish(cookieHeader: string, url: URL): Promise<CrmUser>;
}

/** The CRM client id for this site, or null where the CRM does not send people back here. */
export function ssoClientFor(publicUrl: string | undefined): string | null {
  const origin = (publicUrl ?? "https://studio-staging.marvaroofing.com").replace(/\/$/, "");
  return origin === "https://social.marvaroofing.com" ? "social" : origin === "https://studio-staging.marvaroofing.com" ? "social-staging" : null;
}

/** The name approvals are recorded under: the part of their Marva email before the @ (george@ -> george). */
export function studioName(crm: CrmUser): string {
  const local = crm.email?.split("@")[0];
  return (local || crm.username || crm.name || crm.id).toLowerCase().slice(0, 64);
}

export function createMarvaSsoClient({ client, crmOrigin = "https://crm.marvaroofing.com", transport = globalThis.fetch, clock = Date.now }:
  { client: string; crmOrigin?: string; transport?: typeof fetch; clock?: () => number }): MarvaSsoClient {
  let cache: { until: number; keys: Map<string, KeyObject> } | null = null;
  const used = new Map<string, number>();
  async function keys(force = false) {
    if (!force && cache && cache.until > clock()) return cache.keys;
    const response = await transport(new URL("/.well-known/marva-sso.json", crmOrigin).href, { redirect: "error", signal: AbortSignal.timeout(8000) });
    if (!response.ok) throw Error("Marva sign-in keys are unavailable.");
    const body = (await response.json()) as { issuer?: string; keys?: { alg?: string; kid?: string; spki?: string }[] };
    if (body?.issuer !== crmOrigin || !Array.isArray(body.keys)) throw Error("Marva sign-in keys are invalid.");
    cache = { until: clock() + 600000, keys: new Map(body.keys.filter((k) => k?.alg === "EdDSA" && typeof k.kid === "string" && typeof k.spki === "string")
      .map((k) => [k.kid!, createPublicKey({ key: Buffer.from(k.spki!, "base64"), format: "der", type: "spki" })])) };
    return cache.keys;
  }
  function readCookie(header = "") {
    const found = header.split(";").map((part) => part.trim()).filter((part) => part.startsWith(cookieName + "="));
    const [state, nonce] = found.length === 1 ? found[0].slice(cookieName.length + 1).split(".") : [];
    return opaque.test(state || "") && opaque.test(nonce || "") ? { state, nonce } : null;
  }
  return {
    clearCookie: `${cookieName}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0; Secure`,
    start() {
      const state = randomBytes(32).toString("base64url"), nonce = randomBytes(32).toString("base64url");
      const location = new URL("/sso/authorize", crmOrigin);
      location.search = new URLSearchParams({ client, state, nonce }).toString();
      return { location: location.href, cookie: `${cookieName}=${state}.${nonce}; Path=/; HttpOnly; SameSite=Lax; Max-Age=300; Secure` };
    },
    async finish(cookieHeader, url) {
      const saved = readCookie(cookieHeader);
      const states = url.searchParams.getAll("state"), assertions = url.searchParams.getAll("assertion");
      if (!saved || states.length !== 1 || states[0] !== saved.state || assertions.length !== 1) throw Error("Sign-in request does not match.");
      const parts = assertions[0].split(".");
      if (parts.length !== 3) throw Error("Sign-in answer is malformed.");
      const header = json(parts[0]), payload = json(parts[1]);
      if (header?.alg !== "EdDSA") throw Error("Sign-in answer is malformed.");
      let key = (await keys()).get(header.kid);
      if (!key) key = (await keys(true)).get(header.kid);
      if (!key || !verify(null, Buffer.from(parts[0] + "." + parts[1]), key, Buffer.from(parts[2], "base64url"))) throw Error("Sign-in answer is not from the Marva CRM.");
      const now = Math.floor(clock() / 1000);
      if (payload?.v !== 1 || payload.iss !== crmOrigin || payload.aud !== client || payload.nonce !== saved.nonce ||
          !Number.isInteger(payload.exp) || payload.exp < now || payload.iat > now + 60 || typeof payload.user?.id !== "string")
        throw Error("Sign-in answer is not valid here.");
      for (const [nonce, until] of used) if (until < now) used.delete(nonce);
      if (used.has(payload.nonce)) throw Error("Sign-in answer was already used.");
      used.set(payload.nonce, payload.exp);
      const email = typeof payload.user.email === "string" && /^[a-z0-9._%+-]+@marvaroofing\.com$/.test(payload.user.email) ? payload.user.email : null;
      return { ...payload.user, email, admin: payload.user.admin === true };
    },
  };
}
