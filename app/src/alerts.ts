// Alert emails (George, Dec 10, 2026). Checked on every tick: a problem that needs a person is emailed right away
// (each at most once a day), and a morning summary goes out once a day after 7 AM Central.
// Sent from a Marva mailbox (Hostinger email, SMTP) whose password is pasted once on the Alerts & storage page.

import nodemailer from "nodemailer";
import type { Repository } from "./db/repository.ts";
import { ctDay, ctHour, instantAlerts, morningSummary, type AlertSnapshot } from "./domain/alerts.ts";
import { openToken, sealToken } from "./integrations/youtube.ts";

export const ALERTS_KEY = "alerts";
export const ALERTS_SENT_KEY = "alerts_sent";
export const SUMMARY_HOUR = 7;
const DAY = 86_400_000;

export interface AlertSettings { to: string[]; from: string; password: string | null; on: boolean; summary: boolean }
const EMAIL = /^[^\s@<>,;]+@[^\s@<>,;]+\.[a-z]{2,}$/i;

export function readAlertSettings(v: unknown): AlertSettings {
  const x = (v ?? {}) as Partial<AlertSettings>;
  return {
    to: Array.isArray(x.to) ? x.to.filter((t) => typeof t === "string" && EMAIL.test(t)).slice(0, 5) : [],
    from: typeof x.from === "string" && EMAIL.test(x.from) ? x.from : "",
    password: typeof x.password === "string" ? x.password : null,
    on: x.on !== false,
    summary: x.summary !== false,
  };
}

export type Mailer = (msg: { from: string; password: string; to: string[]; subject: string; text: string }) => Promise<void>;

/** Hostinger email: smtp.hostinger.com, port 465 (TLS). */
export const hostingerMailer: Mailer = async ({ from, password, to, subject, text }) => {
  const t = nodemailer.createTransport({ host: "smtp.hostinger.com", port: 465, secure: true, auth: { user: from, pass: password }, connectionTimeout: 20_000 });
  await t.sendMail({ from: `Marva Social Studio <${from}>`, to, subject, text });
};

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
  async set(change: { to?: string[]; from?: string; password?: string; on?: boolean; summary?: boolean }, actor: string) {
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
    return { to: s.to, from: s.from, hasPassword: !!s.password, on: s.on, summary: s.summary, lastSummary: sent.summary ?? null, lastError: sent.error ?? null, lastErrorAt: sent.errorAt ?? null };
  }

  private async send(subject: string, text: string) {
    const s = await this.raw();
    if (!s.to.length || !s.from || !s.password) throw new Error("Alert emails aren't set up yet.");
    await (this.d.mailer ?? hostingerMailer)({ from: s.from, password: openToken(s.password, this.d.secret), to: s.to, subject, text: `${text}\n\n--\nMarva Social Studio: https://studio-staging.marvaroofing.com` });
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
    if (!s.on || !s.to.length || !s.from || !s.password) return { skipped: "not set up" };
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
