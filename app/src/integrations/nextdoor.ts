// Nextdoor Publish API (developer.nextdoor.com, read Dec 11 2026). Access is granted per company by
// Nextdoor, which emails a client id and secret. One sign-in gives a token for about a year.
// Posts go out from a Business Page (secure_profile_id from /me/profiles).

export const AUTHORIZE_URL = "https://www.nextdoor.com/v3/authorize/";
export const TOKEN_URL = "https://auth.nextdoor.com/v2/token";
export const API = "https://nextdoor.com/external/api/partner/v1";
export const SCOPES = "openid post:write post:read profile:read";

export interface NextdoorApp { clientId: string; clientSecret: string; redirectUri: string }
export interface NextdoorProfile { id: string; name: string; business: boolean }

export class NextdoorError extends Error {}

export function authorizeUrl(app: Pick<NextdoorApp, "clientId" | "redirectUri">): string {
  const q = new URLSearchParams({ scope: SCOPES, client_id: app.clientId, redirect_uri: app.redirectUri });
  return `${AUTHORIZE_URL}?${q.toString().replace(/\+/g, "%20")}`;
}

const basic = (app: NextdoorApp) => `Basic ${Buffer.from(`${app.clientId}:${app.clientSecret}`).toString("base64")}`;

export async function exchangeCode(app: NextdoorApp, code: string, f: typeof fetch = fetch, now = Date.now()): Promise<{ accessToken: string; expiresAt: string }> {
  const res = await f(TOKEN_URL, {
    method: "POST",
    headers: { Authorization: basic(app), "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, client_id: app.clientId, redirect_uri: app.redirectUri }).toString(),
    signal: AbortSignal.timeout(20_000),
  });
  const j = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number };
  if (!res.ok || !j.access_token) throw new NextdoorError(`Nextdoor didn't accept the sign-in (${res.status}). Check the client id and secret Nextdoor sent.`);
  return { accessToken: j.access_token, expiresAt: new Date(now + (j.expires_in ?? 365 * 86400) * 1000).toISOString() };
}

async function call<T>(token: string, method: "GET" | "POST", path: string, body: unknown, f: typeof fetch): Promise<T> {
  const res = await f(`${API}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json", ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  if (!res.ok) throw new NextdoorError(`Nextdoor said ${res.status}${text && text !== "{}" ? `: ${text.slice(0, 200)}` : ""}`);
  return (text ? JSON.parse(text) : {}) as T;
}

/** The Business Page to post from: the first business profile, else the primary one. */
export async function businessProfile(token: string, f: typeof fetch = fetch): Promise<NextdoorProfile | null> {
  type P = { id: string | number; first_name?: string; last_name?: string; business_name?: string; is_business_profile?: boolean; entity_page?: { name?: string } };
  const r = await call<{ primary_profile_id?: string | number; profile_list?: P[] }>(token, "GET", "/me/profiles", null, f);
  const list = r.profile_list ?? [];
  const p = list.find((x) => x.is_business_profile) ?? list.find((x) => String(x.id) === String(r.primary_profile_id)) ?? list[0];
  if (!p) return null;
  return { id: String(p.id), name: p.business_name || p.entity_page?.name || [p.first_name, p.last_name].filter(Boolean).join(" ") || "Nextdoor profile", business: Boolean(p.is_business_profile) };
}

export async function createPost(token: string, post: { profileId: string; body: string; media?: string[]; link?: string }, f: typeof fetch = fetch): Promise<string> {
  const r = await call<{ result?: string; share_link?: string }>(token, "POST", "/post/create/", {
    body_text: post.body.slice(0, 8000),
    secure_profile_id: post.profileId,
    ...(post.media?.length ? { media_attachments: post.media.slice(0, 10) } : {}),
    ...(post.link ? { smartlink_url: post.link } : {}),
  }, f);
  if (r.result && r.result !== "success") throw new NextdoorError(`Nextdoor said ${r.result}`);
  return r.share_link ?? "";
}
