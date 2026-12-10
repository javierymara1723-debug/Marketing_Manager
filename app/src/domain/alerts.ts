// Alert emails (George, Dec 10, 2026): something that needs a person right away, and a short morning summary,
// so problems never sit unseen. Pure: builds the messages from a snapshot of the Studio.

import type { Post } from "./types.ts";
import { PLATFORM_RULES } from "./platformRules.ts";

export interface AlertSnapshot {
  now: number;
  posts: Post[];
  autopilot: { on: boolean; days: { day: string; pieces: { label: string; kind: string; state: string; showcase?: boolean }[]; skipped: { label: string; why: string }[] }[]; stock: { label: string; videoSeconds: number; photos: number }[] } | null;
  youtube: { connected: boolean; lastRun: { at: string; error?: string } | null } | null;
  backup: { connected: boolean; waiting: number; last: { at: string; error?: string } | null } | null;
  disk: { percent: number; limitPercent: number; alarmPercent: number } | null;
  leads: { total: number; bySource: { label: string; leads: number }[] } | null;
  credits: number | null;
}

export interface Alert { key: string; title: string; detail: string }

/** Below this many vidIQ credits, about 4 days of reels are left. */
export const CREDITS_LOW = 500;
const HOUR = 3_600_000;
const SIGN_IN = /sign-in|signed out|expired|invalid_grant|scope/i;

const label = (p: Post) => `${PLATFORM_RULES[p.platform]?.label ?? p.platform} (${p.language.toUpperCase()})`;
export const ctDay = (ms: number) => new Date(ms).toLocaleDateString("en-CA", { timeZone: "America/Chicago" });
export const ctHour = (ms: number) => Number(new Date(ms).toLocaleString("en-US", { timeZone: "America/Chicago", hour: "numeric", hour12: false })) % 24;
const ctTime = (iso: string) => new Date(iso).toLocaleTimeString("en-US", { timeZone: "America/Chicago", hour: "numeric", minute: "2-digit" });

/** Things a person should look at now. Each has a key, so the same problem is emailed at most once a day. */
export function instantAlerts(s: AlertSnapshot): Alert[] {
  const out: Alert[] = [];
  const failed = s.posts.filter((p) => p.status === "failed" && s.now - Date.parse(p.updatedAt) < 24 * HOUR);
  if (failed.length)
    out.push({
      key: `failed:${failed.map((p) => p.id).sort().join(",")}`,
      title: `${failed.length} post${failed.length > 1 ? "s" : ""} didn't send`,
      detail: failed.map((p) => `- ${label(p)}: ${p.error ?? "no reason given"}`).join("\n") + "\n\nOpen the Studio Home page and use \"Fix and try again\" or \"Take it off the list\".",
    });
  if (s.youtube?.connected === false || (s.youtube?.lastRun?.error && SIGN_IN.test(s.youtube.lastRun.error)))
    out.push({ key: "youtube-signin", title: "YouTube needs to be connected again", detail: "Shorts stay Private until it is. In the Studio, open What's working and click Connect YouTube (or Reconnect YouTube)." });
  if (s.backup?.connected && s.backup.last?.error && SIGN_IN.test(s.backup.last.error))
    out.push({ key: "drive-signin", title: "Google Drive backups stopped", detail: `${s.backup.last.error}\nIn the Studio, open Alerts & storage and click Reconnect Google Drive.` });
  if (s.disk && s.disk.percent >= s.disk.alarmPercent)
    out.push({ key: "disk-full", title: `Video server disk is ${s.disk.percent}% full`, detail: "The cleanup has nothing more it can safely delete. Reels will stop being made when the disk is full. Reply to this email or open a Claude chat to decide what to remove, or upgrade the VPS disk in Hostinger." });
  if (s.credits !== null && s.credits < CREDITS_LOW)
    out.push({ key: "credits-low", title: `vidIQ credits are low (${s.credits} left)`, detail: "Each reel uses about 30 credits per language. When they run out, reels stop being made (photo posts keep going). Top up in vidIQ." });
  return out;
}

/** The morning summary: what went out yesterday, what didn't, what's running low. */
export function morningSummary(s: AlertSnapshot): { subject: string; text: string } {
  const yesterday = ctDay(s.now - 24 * HOUR);
  const today = ctDay(s.now);
  const sent = s.posts.filter((p) => (p.status === "scheduled" || p.status === "published") && p.scheduledFor && ctDay(Date.parse(p.scheduledFor)) === yesterday);
  const failed = s.posts.filter((p) => p.status === "failed" && ctDay(Date.parse(p.updatedAt)) === yesterday);
  const byPlatform = new Map<string, number>();
  for (const p of sent) byPlatform.set(PLATFORM_RULES[p.platform]?.label ?? p.platform, (byPlatform.get(PLATFORM_RULES[p.platform]?.label ?? p.platform) ?? 0) + 1);
  const lines: string[] = [];
  lines.push(`YESTERDAY (${yesterday})`);
  lines.push(sent.length ? `${sent.length} posts went out: ${[...byPlatform].map(([k, n]) => `${k} ${n}`).join(", ")}.` : "Nothing went out.");
  if (failed.length) lines.push(`${failed.length} didn't send:`, ...failed.map((p) => `- ${label(p)}: ${p.error ?? "no reason given"}`));
  if (s.leads) lines.push(s.leads.total ? `Leads: ${s.leads.total} (${s.leads.bySource.filter((x) => x.leads).map((x) => `${x.label} ${x.leads}`).join(", ")}).` : "Leads: none recorded in the CRM.");
  lines.push("");
  const ap = s.autopilot;
  if (ap) {
    const t = ap.days.find((d) => d.day === today);
    lines.push(`TODAY (${today})`);
    if (!ap.on) lines.push("Autopilot is OFF. Nothing is being made by itself.");
    else if (!t || !t.pieces.length) lines.push("Autopilot made nothing for today.");
    else lines.push(`Autopilot planned: ${t.pieces.map((p) => `${p.label} ${p.showcase ? "showcase" : p.kind}${p.state === "held" ? " (held back)" : ""}`).join(", ")}.`);
    if (t?.skipped.length) lines.push(`Left out: ${t.skipped.map((x) => `${x.label} (${x.why})`).join("; ")}`);
    const low = ap.stock.filter((x) => x.videoSeconds < 30);
    if (low.length) lines.push("", "FOOTAGE RUNNING LOW (add new videos to the Drive folder):", ...low.map((x) => `- ${x.label}: ${x.videoSeconds} s of fresh video, ${x.photos} photos`));
    lines.push("");
  }
  lines.push("SYSTEM");
  if (s.disk) lines.push(`Video server disk: ${s.disk.percent}% full (cleanup line ${s.disk.limitPercent}%).`);
  if (s.backup) lines.push(s.backup.connected ? `Drive backup: ${s.backup.waiting ? `${s.backup.waiting} reels waiting` : "up to date"}${s.backup.last?.error ? ` (last error: ${s.backup.last.error})` : ""}.` : "Drive backup: not connected.");
  if (s.youtube) lines.push(s.youtube.connected ? `YouTube: connected${s.youtube.lastRun?.error ? ` (last error ${ctTime(s.youtube.lastRun.at)}: ${s.youtube.lastRun.error})` : ""}.` : "YouTube: NOT connected.");
  if (s.credits !== null) lines.push(`vidIQ credits: ${s.credits}.`);
  const problems = instantAlerts(s).filter((a) => !a.key.startsWith("failed:")).length + failed.length;
  return { subject: `Marva Studio morning summary: ${sent.length} posts went out${problems ? `, ${problems} problem${problems > 1 ? "s" : ""}` : ""}`, text: lines.join("\n") };
}
