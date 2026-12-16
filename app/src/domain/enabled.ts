// Which places the Studio may post to right now. Instagram is offered only while Metricool shows an
// Instagram account connected to Marva's brand (it was off until George got the account back, Dec 8
// 2026). ENABLED_PLATFORMS=facebook_post,... overrides everything, for tests and emergencies.
import { PLATFORMS, type Platform } from "./rules.ts";
import { PLATFORM_RULES } from "./platformRules.ts";

/** Networks Metricool last reported as connected. null = not read yet (Instagram stays off). */
let connected: Set<string> | null = null;

export function setConnectedNetworks(networks: string[] | null) {
  connected = networks ? new Set(networks) : null;
}

export function connectedNetworks(): string[] | null {
  return connected ? [...connected] : null;
}

/** George approved the LinkedIn plan and automatic company page posts on Dec 9 2026. */
export const LINKEDIN_APPROVED = true;

export function enabledPlatforms(value = process.env.ENABLED_PLATFORMS, nets: Set<string> | null = connected): Platform[] {
  const wanted = (value ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if (wanted.length) return PLATFORMS.filter((p) => wanted.includes(p));
  return PLATFORMS.filter((p) => {
    const net = PLATFORM_RULES[p].network;
    if (net === "linkedin") return LINKEDIN_APPROVED;
    // George approved one finished-job pin a day on Dec 16 2026; offered while Metricool shows Pinterest connected.
    if (net === "pinterest") return !!nets?.has("pinterest");
    return net !== "instagram" || !!nets?.has("instagram");
  });
}
