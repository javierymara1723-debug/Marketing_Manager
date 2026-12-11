// Receives Marva CRM's signed `lead.created` events and keeps them, so "What's working" can show leads per
// platform and topic, and Autopilot can favor the roof systems that bring leads.
// The CRM subscriber secret comes from CRM_EVENTS_SECRET, or is pasted once on the What's working page.
import type { Repository } from "./db/repository.ts";
import { CrmEventError, leadFromEvent, leadsByTopic, reelPostOfCampaign, summarizeLeads, verifyCrmEvent, type Lead, type LeadSummary } from "./domain/leads.ts";
import type { Topic } from "./domain/planner.ts";

export const LEADS_KEY = "crm_leads";
export const CRM_SECRET_KEY = "crm_events_secret";
/** Leads kept (newest first); older ones drop off. */
export const KEEP_LEADS = 2000;

export interface LeadsDeps {
  repo: Repository;
  envSecret?: string;
  /** The CRM event subscriber's id (Settings > Events in the CRM); with the secret it signs requests to the CRM. */
  envSubscriberId?: string;
  log?: (m: string) => void;
  now?: () => number;
}

export class Leads {
  private d: LeadsDeps;
  /** Serializes writes so two deliveries arriving together don't drop one. */
  private chain: Promise<unknown> = Promise.resolve();
  constructor(deps: LeadsDeps) { this.d = deps; }
  private now() { return (this.d.now ?? Date.now)(); }

  private async secret(): Promise<string | null> {
    if (this.d.envSecret?.trim()) return this.d.envSecret.trim();
    const s = (await this.d.repo.getSetting(CRM_SECRET_KEY)) as { secret?: string } | null;
    return s?.secret ?? null;
  }

  /** What the Studio needs to send signed requests to the CRM (social inquiries), or null when not linked. */
  async crmCredentials(): Promise<{ subscriberId: string; secret: string } | null> {
    const secret = await this.secret();
    const saved = (await this.d.repo.getSetting(CRM_SECRET_KEY)) as { subscriberId?: string } | null;
    const subscriberId = this.d.envSubscriberId?.trim() || saved?.subscriberId || "";
    return secret && subscriberId ? { subscriberId, secret } : null;
  }

  async list(): Promise<Lead[]> {
    return ((await this.d.repo.getSetting(LEADS_KEY)) as Lead[] | null) ?? [];
  }

  /** Handles one delivery. Returns the HTTP status for the CRM: 2xx delivered, 401 bad signature, 503 not set up (CRM retries). */
  async receive(headers: Record<string, unknown>, body: string): Promise<{ status: number; body: Record<string, unknown> }> {
    const secret = await this.secret();
    if (!secret) return { status: 503, body: { error: "The Studio isn't connected to the CRM yet." } };
    let event;
    try { event = verifyCrmEvent(headers, body, secret, this.now()); } catch (err) {
      if (err instanceof CrmEventError) return { status: 401, body: { error: err.message } };
      throw err;
    }
    if (event.type !== "lead.created") return { status: 200, body: { ok: true, ignored: event.type } };
    const lead = leadFromEvent(event);
    if (!lead) return { status: 200, body: { ok: true, ignored: "no lead source" } };
    const run = this.chain.then(async () => {
      const all = await this.list();
      if (all.some((l) => l.id === lead.id)) return false;
      const postId = reelPostOfCampaign(lead.utmCampaign);
      const platform = lead.utmSource === "facebook" ? "facebook_reel" : lead.utmSource === "youtube" ? "youtube_short" : null;
      if (postId && platform && lead.utmMedium === "social") {
        const post = await this.d.repo.getPost(postId);
        if (post?.platform === platform && post.mediaRef?.startsWith("job:") &&
            ["sending", "scheduled", "published"].includes(post.status)) lead.postId = post.id;
      }
      await this.d.repo.setSetting(LEADS_KEY, [lead, ...all].slice(0, KEEP_LEADS), "crm");
      return true;
    });
    this.chain = run.catch(() => {});
    const added = await run;
    if (added) this.d.log?.(`lead from ${lead.sourceLabel}${lead.utmCampaign ? ` (${lead.utmCampaign})` : ""}`);
    return { status: 200, body: { ok: true, duplicate: !added } };
  }

  async connect(secret: string, actor: string, subscriberId?: string): Promise<void> {
    // The receiver id alone (not a secret) can be added to a Studio that already holds the secret.
    const kept = (await this.d.repo.getSetting(CRM_SECRET_KEY)) as { secret?: string } | null;
    const s = secret.trim() || (subscriberId?.trim() && kept?.secret) || "";
    if (!/^[A-Za-z0-9_\-+/=.]{16,200}$/.test(s)) throw new Error("That doesn't look like the CRM's receiver secret. Copy it again from the CRM.");
    const id = subscriberId?.trim() ?? "";
    if (id && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) throw new Error("That doesn't look like the CRM receiver's id.");
    const old = (await this.d.repo.getSetting(CRM_SECRET_KEY)) as { subscriberId?: string } | null;
    await this.d.repo.setSetting(CRM_SECRET_KEY, { secret: s, subscriberId: id || old?.subscriberId || undefined, at: new Date(this.now()).toISOString() }, actor);
  }

  async view(days = 28): Promise<LeadSummary> {
    return summarizeLeads(await this.list(), this.now(), days, Boolean(await this.secret()));
  }

  async byTopic(days = 28, { unattributedOnly = false } = {}): Promise<Partial<Record<Topic, number>>> {
    const leads = await this.list();
    return leadsByTopic(unattributedOnly ? leads.filter((l) => !l.postId) : leads, this.now(), days);
  }
}
