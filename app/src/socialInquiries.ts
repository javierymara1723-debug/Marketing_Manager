// Reads new comments on Marva's YouTube videos and uses Studio rules to find requests for work to send to
// Marva CRM as leads (POST /api/integrations/social/inquiry, signed with the Studio's CRM receiver id and secret).
// It never replies or posts anything: the office answers on YouTube. The CRM's lead.created then comes back to
// "What's working" as a YouTube lead, credited to the video's roof system.
// Facebook, Instagram and TikTok comments and messages need those platforms' approval first (see the page).
import { randomBytes } from "node:crypto";
import type { Repository } from "./db/repository.ts";
import { CRM_INQUIRY_URL, INQUIRY_SYSTEM, classifyInquiry, inquiryPayload, inquiryPrompt, mightAskForWork, signCrmRequest, type InquiryVerdict, type SocialComment } from "./domain/socialInquiry.ts";
import { openToken, YoutubeClient, type OAuthApp } from "./integrations/youtube.ts";
import { YT_TOKEN_KEY } from "./shortsFinisher.ts";

export const INQUIRY_STATE_KEY = "social_inquiries";
/** At most one pass every 30 minutes (the cron tick comes every 10). */
const EVERY_MS = 30 * 60e3;
/** On the first pass, look back this far. */
const FIRST_LOOKBACK_MS = 14 * 86400e3;

export interface SentInquiry { id: string; at: string; platform: string; author: string; text: string; postUrl: string; reason: string; outcome: "sent" | "failed" | "skipped"; note?: string }
interface State { lastRun?: string; since?: string; seen: string[]; log: SentInquiry[]; error?: string }

export interface InquiryDeps {
  repo: Repository;
  oauth: OAuthApp | null;
  secret: string;
  credentials: () => Promise<{ subscriberId: string; secret: string } | null>;
  classify?: (system: string, prompt: string) => Promise<InquiryVerdict>;
  log?: (m: string) => void;
  fetch?: typeof fetch;
  now?: () => number;
}

export class SocialInquiries {
  private running = false;
  private d: InquiryDeps;
  constructor(d: InquiryDeps) { this.d = d; }
  private now() { return (this.d.now ?? Date.now)(); }
  private async state(): Promise<State> {
    const s = (await this.d.repo.getSetting(INQUIRY_STATE_KEY)) as State | null;
    return { seen: [], log: [], ...(s ?? {}) };
  }

  async view() {
    const s = await this.state();
    return { lastRun: s.lastRun ?? null, error: s.error ?? null, linked: Boolean(await this.d.credentials()), youtube: typeof (await this.d.repo.getSetting(YT_TOKEN_KEY)) === "string", recent: s.log.slice(0, 30) };
  }

  async run(force = false): Promise<{ checked: number; sent: number } | null> {
    if (this.running || !this.d.oauth) return null;
    const sealed = await this.d.repo.getSetting(YT_TOKEN_KEY);
    const creds = await this.d.credentials();
    if (typeof sealed !== "string" || !creds) return null;
    const s = await this.state();
    if (!force && s.lastRun && this.now() - Date.parse(s.lastRun) < EVERY_MS) return null;
    this.running = true;
    let checked = 0, sent = 0;
    const startedAt = new Date(this.now()).toISOString();
    try {
      const yt = new YoutubeClient(this.d.oauth, openToken(sealed, this.d.secret), this.d.fetch);
      const ch = await yt.channel();
      const since = Date.parse(s.since ?? "") || this.now() - FIRST_LOOKBACK_MS;
      const seen = new Set(s.seen);
      const fresh = (await yt.recentComments(ch.id)).filter((c) => !seen.has(c.id) && Date.parse(c.publishedAt) >= since - 3600e3);
      const titles = fresh.length ? await yt.titles([...new Set(fresh.map((c) => c.postId).filter(Boolean))]) : new Map<string, string>();
      for (const c of fresh) {
        checked++;
        const comment: SocialComment = { ...c, postTitle: titles.get(c.postId) ?? "" };
        seen.add(c.id);
        if (!mightAskForWork(comment.text)) continue;
        let verdict: InquiryVerdict;
        try {
          verdict = this.d.classify ? await this.d.classify(INQUIRY_SYSTEM, inquiryPrompt(comment)) : classifyInquiry(comment.text);
        } catch (err) {
          seen.delete(c.id);
          this.d.log?.(`classify failed: ${(err as Error).message}`);
          continue;
        }
        if (!verdict.asksForWork) continue;
        const payload = inquiryPayload(comment, verdict);
        const entry: SentInquiry = { id: payload.requestId, at: startedAt, platform: "youtube", author: payload.name, text: payload.text.slice(0, 300), postUrl: payload.postUrl, reason: payload.reason, outcome: "sent" };
        try {
          const body = JSON.stringify(payload);
          const headers = signCrmRequest(creds.subscriberId, creds.secret, body, String(this.now()), randomBytes(24).toString("hex"));
          const res = await (this.d.fetch ?? fetch)(CRM_INQUIRY_URL, { method: "POST", headers, body, signal: AbortSignal.timeout(20_000) });
          const out = (await res.json().catch(() => ({}))) as { state?: string; error?: string };
          if (!res.ok) throw new Error(out.error ?? `CRM ${res.status}`);
          entry.note = out.state === "matched" ? "added to their existing contact" : "new lead";
          sent++;
        } catch (err) {
          entry.outcome = "failed"; entry.note = (err as Error).message.slice(0, 200);
          seen.delete(c.id); // try again next pass
        }
        s.log = [entry, ...s.log.filter((x) => x.id !== entry.id)].slice(0, 100);
        this.d.log?.(`${entry.outcome}: ${entry.author} on ${entry.postUrl} (${entry.reason})${entry.note ? ` ${entry.note}` : ""}`);
      }
      s.since = startedAt;
      s.seen = [...seen].slice(-1000);
      delete s.error;
    } catch (err) {
      s.error = (err as Error).message.slice(0, 300);
      this.d.log?.(`error: ${s.error}`);
    } finally {
      this.running = false;
    }
    s.lastRun = startedAt;
    await this.d.repo.setSetting(INQUIRY_STATE_KEY, s, "system");
    return { checked, sent };
  }
}
