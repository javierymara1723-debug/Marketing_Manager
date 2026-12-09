// Receives Marva CRM's signed `lead.created` events and keeps them, so "What's working" can show leads per
// platform and topic, and Autopilot can favor the roof systems that bring leads.
// The CRM subscriber secret comes from CRM_EVENTS_SECRET, or is pasted once on the What's working page.
import type { Repository } from "./db/repository.ts";
import { CrmEventError, leadFromEvent, leadsByTopic, summarizeLeads, verifyCrmEvent, type Lead, type LeadSummary } from "./domain/leads.ts";
import type { Topic } from "./domain/planner.ts";

export const LEADS_KEY = "crm_leads";
export const CRM_SECRET_KEY = "crm_events_secret";
/** Leads kept (newest first); older ones drop off. */
export const KEEP_LEADS = 2000;

export interface LeadsDeps {
  repo: Repository;
  envSecret?: string;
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
      await this.d.repo.setSetting(LEADS_KEY, [lead, ...all].slice(0, KEEP_LEADS), "crm");
      return true;
    });
    this.chain = run.catch(() => {});
    const added = await run;
    if (added) this.d.log?.(`lead from ${lead.sourceLabel}${lead.utmCampaign ? ` (${lead.utmCampaign})` : ""}`);
    return { status: 200, body: { ok: true, duplicate: !added } };
  }

  async connect(secret: string, actor: string): Promise<void> {
    const s = secret.trim();
    if (!/^[A-Za-z0-9_\-+/=.]{16,200}$/.test(s)) throw new Error("That doesn't look like the CRM's receiver secret. Copy it again from the CRM.");
    await this.d.repo.setSetting(CRM_SECRET_KEY, { secret: s, at: new Date(this.now()).toISOString() }, actor);
  }

  async view(days = 28): Promise<LeadSummary> {
    return summarizeLeads(await this.list(), this.now(), days, Boolean(await this.secret()));
  }

  async byTopic(days = 28): Promise<Partial<Record<Topic, number>>> {
    return leadsByTopic(await this.list(), this.now(), days);
  }
}
