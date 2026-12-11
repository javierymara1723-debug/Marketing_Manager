// Alert emails (George, Dec 10, 2026). Checked on every tick: a problem that needs a person is emailed right away
// (each at most once a day), and a morning summary goes out once a day after 7 AM Central.
// Sent either from a Hostinger mailbox (SMTP, password pasted once) or from an Office 365 mailbox through
// Microsoft Graph (an app registration's tenant id, client id and secret pasted once). Microsoft turns plain
// SMTP passwords off by default at the end of December 2026, so Office 365 goes through Graph.

import nodemailer from "nodemailer";
import type { Repository } from "./db/repository.ts";
import { ctDay, ctHour, footageShootList, instantAlerts, morningSummary, SHOOT_LIST_DAYS, type AlertSnapshot } from "./domain/alerts.ts";
import { openToken, sealToken } from "./integrations/youtube.ts";

export const ALERTS_KEY = "alerts";
export const ALERTS_SENT_KEY = "alerts_sent";
export const SUMMARY_HOUR = 7;
const DAY = 86_400_000;

export type MailVia = "hostinger" | "office365";
export interface AlertSettings { to: string[]; from: string; password: string | null; on: boolean; summary: boolean; via: MailVia; tenantId: string; clientId: string }
const EMAIL = /^[^\s@<>,;]+@[^\s@<>,;]+\.[a-z]{2,}$/i;
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function readAlertSettings(v: unknown): AlertSettings {
  const x = (v ?? {}) as Partial<AlertSettings>;
  return {
    to: Array.isArray(x.to) ? x.to.filter((t) => typeof t === "string" && EMAIL.test(t)).slice(0, 5) : [],
    from: typeof x.from === "string" && EMAIL.test(x.from) ? x.from : "",
    password: typeof x.password === "string" ? x.password : null,
    on: x.on !== false,
    summary: x.summary !== false,
    via: x.via === "hostinger" ? "hostinger" : "office365",
    tenantId: typeof x.tenantId === "string" && GUID.test(x.tenantId) ? x.tenantId.toLowerCase() : "",
    clientId: typeof x.clientId === "string" && GUID.test(x.clientId) ? x.clientId.toLowerCase() : "",
  };
}

/** Everything the chosen way of sending needs is filled in. */
export function readyToSend(s: AlertSettings) {
  return !!(s.to.length && s.from && s.password && (s.via === "hostinger" || (s.tenantId && s.clientId)));
}

export interface MailMessage { via: MailVia; from: string; password: string; tenantId: string; clientId: string; to: string[]; subject: string; text: string }
export type Mailer = (msg: MailMessage) => Promise<void>;

/** Hostinger email: smtp.hostinger.com, port 465 (TLS). */
export const hostingerMailer: Mailer = async ({ from, password, to, subject, text }) => {
  const t = nodemailer.createTransport({ host: "smtp.hostinger.com", port: 465, secure: true, auth: { user: from, pass: password }, connectionTimeout: 20_000 });
  await t.sendMail({ from: `Marva Social Studio <${from}>`, to, subject, text });
};

/** Office 365: Microsoft Graph sendMail with an app registration (application permission Mail.Send). */
export function graphMailer(fetchImpl: typeof fetch = fetch): Mailer {
  return async ({ from, password, tenantId, clientId, to, subject, text }) => {
    const tok = await fetchImpl(`https://login.microsoftonline.com/${encodeURIComponent(tenantId)}/oauth2/v2.0/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "client_credentials", client_id: clientId, client_secret: password, scope: "https://graph.microsoft.com/.default" }).toString(),
      signal: AbortSignal.timeout(20_000),
    });
    const tj = (await tok.json().catch(() => ({}))) as { access_token?: string; error?: string; error_description?: string };
    if (!tok.ok || !tj.access_token) throw new Error(graphSignInError(tj.error_description ?? tj.error ?? `HTTP ${tok.status}`));
    const res = await fetchImpl(`https://graph.microsoft.com/v1.0/users/${encodeURIComponent(from)}/sendMail`, {
      method: "POST",
      headers: { authorization: `Bearer ${tj.access_token}`, "content-type": "application/json" },
      body: JSON.stringify({ message: { subject, body: { contentType: "Text", content: text }, toRecipients: to.map((address) => ({ emailAddress: { address } })) }, saveToSentItems: false }),
      signal: AbortSignal.timeout(20_000),
    });
    if (res.status === 202 || res.ok) return;
    const ej = (await res.json().catch(() => ({}))) as { error?: { code?: string; message?: string } };
    throw new Error(graphSendError(res.status, ej.error?.code ?? "", ej.error?.message ?? ""));
  };
}

/** Plain-English reasons for the Microsoft sign-in errors people actually hit. */
export function graphSignInError(msg: string) {
  if (/AADSTS7000215|AADSTS7000222|invalid_client/i.test(msg)) return "Microsoft refused the client secret (wrong value, or it expired). In Microsoft Entra make a new client secret and paste its Value here.";
  if (/AADSTS700016/i.test(msg)) return "Microsoft doesn't know that Application (client) ID in this tenant. Check both IDs on the app's Overview page.";
  if (/AADSTS90002|AADSTS900023/i.test(msg)) return "Microsoft doesn't know that Directory (tenant) ID. Copy it again from the app's Overview page.";
  return `Microsoft sign-in failed: ${msg.split(/\r?\n/)[0]!.slice(0, 200)}`;
}
export function graphSendError(status: number, code: string, msg: string) {
  if (status === 403 || /AccessDenied|Authorization_RequestDenied/i.test(code)) return "Microsoft says the app may not send mail. In Microsoft Entra, open the app, API permissions, and check that Mail.Send (Application) is there with a green check under Status (click Grant admin consent).";
  if (status === 404 || /ResourceNotFound|ErrorInvalidUser|MailboxNotEnabledForRESTAPI/i.test(code)) return "Microsoft can't find that mailbox. The 'Send from' address must be a mailbox in your Office 365 (a user or shared mailbox).";
  return `Microsoft didn't send it (${status}${code ? ` ${code}` : ""}): ${msg.slice(0, 200)}`;
}

const defaultMailer: Mailer = (m) => (m.via === "office365" ? graphMailer()(m) : hostingerMailer(m));

export interface AlertsDeps {
  repo: Repository;
  secret: string;
  snapshot: () => Promise<AlertSnapshot>;
  mailer?: Mailer;
  log?: (msg: string) => void;
  now?: () => number;
}

export class Alerts {
  private d: AlertsDeps;
  private running: Promise<unknown> | null = null;
  constructor(d: AlertsDeps) {
    this.d = d;
  }
  private now() {
    return this.d.now?.() ?? Date.now();
  }

  private async raw() {
    return readAlertSettings(await this.d.repo.getSetting(ALERTS_KEY).catch(() => null));
  }
  async set(change: { to?: string[]; from?: string; password?: string; on?: boolean; summary?: boolean; via?: MailVia; tenantId?: string; clientId?: string }, actor: string) {
    const cur = await this.raw();
    const next = readAlertSettings({
      ...cur, ...change,
      password: change.password ? sealToken(change.password, this.d.secret) : cur.password,
    });
    await this.d.repo.setSetting(ALERTS_KEY, next, actor);
    return this.view();
  }
  async view() {
    const s = await this.raw();
    const sent = ((await this.d.repo.getSetting(ALERTS_SENT_KEY).catch(() => null)) ?? {}) as Record<string, string>;
    return { via: s.via, tenantId: s.tenantId, clientId: s.clientId, ready: readyToSend(s), to: s.to, from: s.from, hasPassword: !!s.password, on: s.on, summary: s.summary, lastSummary: sent.summary ?? null, lastError: sent.error ?? null, lastErrorAt: sent.errorAt ?? null };
  }

  private async send(subject: string, text: string) {
    const s = await this.raw();
    if (!readyToSend(s)) throw new Error("Alert emails aren't set up yet. Fill in every box and click Save.");
    await (this.d.mailer ?? defaultMailer)({ via: s.via, tenantId: s.tenantId, clientId: s.clientId, from: s.from, password: openToken(s.password!, this.d.secret), to: s.to, subject, text: `${text}\n\n--\nMarva Social Studio: https://studio-staging.marvaroofing.com` });
  }

  /** "Send a test email" button. */
  async test() {
    await this.send("Marva Studio test email", "This is a test. Alerts and the morning summary will come to this address.");
    return { ok: true };
  }

  run(): Promise<unknown> {
    if (!this.running) this.running = this.runOnce().finally(() => (this.running = null));
    return this.running;
  }

  private async runOnce() {
    const s = await this.raw();
    if (!s.on || !readyToSend(s)) return { skipped: "not set up" };
    const now = this.now();
    const sent = ((await this.d.repo.getSetting(ALERTS_SENT_KEY).catch(() => null)) ?? {}) as Record<string, string>;
    const snap = await this.d.snapshot();
    const out: string[] = [];
    try {
      // Failed posts: only ones not emailed yet.
      const alerted = new Set(Object.keys(sent).filter((k) => k.startsWith("post:")).map((k) => k.slice(5)));
      const fresh = { ...snap, posts: snap.posts.filter((p) => p.status !== "failed" || !alerted.has(p.id)) };
      for (const a of instantAlerts(fresh)) {
        const k = a.key.startsWith("failed:") ? "failed" : a.key;
        if (k !== "failed" && sent[k] && now - Date.parse(sent[k]) < DAY) continue;
        await this.send(`Marva Studio: ${a.title}`, a.detail);
        sent[k] = new Date(now).toISOString();
        if (k === "failed") for (const id of a.key.slice(7).split(",")) sent[`post:${id}`] = sent[k];
        out.push(a.title);
      }
      if (s.summary && ctHour(now) >= SUMMARY_HOUR && sent.summary !== ctDay(now)) {
        const m = morningSummary(snap);
        await this.send(m.subject, m.text);
        sent.summary = ctDay(now);
        out.push("morning summary");
      }
      if (!sent.shootList || now - Date.parse(sent.shootList) >= SHOOT_LIST_DAYS * DAY) {
        const shootList = footageShootList(snap);
        if (shootList) {
          await this.send(shootList.subject, shootList.text);
          sent.shootList = new Date(now).toISOString();
          out.push("weekly footage shoot list");
        }
      }
      delete sent.error;
    } catch (err) {
      sent.error = (err as Error).message;
      sent.errorAt = new Date(now).toISOString();
      this.d.log?.(`alert email: ${sent.error}`);
    }
    // Forget emailed failures after a week.
    for (const k of Object.keys(sent)) if (k.startsWith("post:") && now - Date.parse(sent[k]!) > 7 * DAY) delete sent[k];
    await this.d.repo.setSetting(ALERTS_SENT_KEY, sent, "system");
    if (out.length) this.d.log?.(`emailed: ${out.join("; ")}`);
    return { emailed: out };
  }
}
