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

/**
 * LinkedIn waits for George's OK on the LinkedIn plan (Dec 9 2026). Flip to true in a PR once he
 * approves; ENABLED_PLATFORMS can still turn it on for a test.
 */
export const LINKEDIN_APPROVED = false;

export function enabledPlatforms(value = process.env.ENABLED_PLATFORMS, nets: Set<string> | null = connected): Platform[] {
  const wanted = (value ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if (wanted.length) return PLATFORMS.filter((p) => wanted.includes(p));
  return PLATFORMS.filter((p) => {
    const net = PLATFORM_RULES[p].network;
    if (net === "linkedin") return LINKEDIN_APPROVED;
    return net !== "instagram" || !!nets?.has("instagram");
  });
}
