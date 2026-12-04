/**
 * Minimal vidIQ MCP client (Streamable HTTP, JSON-RPC) using the VIDIQ_API_KEY from hPanel.
 * Used first as a read-only check: can this key see the voiceover and media tools the reel
 * pipeline needs? Listing tools and reading the balance cost no credits.
 */
const ENDPOINT = "https://mcp.vidiq.com/mcp";
export const REEL_TOOLS = ["vidiq_voiceover_generate", "vidiq_edit_media", "vidiq_job_poll", "vidiq_balance"] as const;

type Rpc = { jsonrpc: "2.0"; id?: number; method: string; params?: unknown };

export class VidiqClient {
  private session: string | null = null;
  private nextId = 1;
  private key: string;
  private f: typeof fetch;
  private endpoint: string;
  constructor(key: string, f: typeof fetch = fetch, endpoint = ENDPOINT) {
    this.key = key; this.f = f; this.endpoint = endpoint;
  }

  private async send(msg: Rpc): Promise<any> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.key}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    };
    if (this.session) headers["Mcp-Session-Id"] = this.session;
    const res = await this.f(this.endpoint, { method: "POST", headers, body: JSON.stringify(msg), signal: AbortSignal.timeout(30_000) });
    const sid = res.headers.get("mcp-session-id");
    if (sid) this.session = sid;
    if (msg.id === undefined) return null;
    if (!res.ok) throw Object.assign(new Error(`vidIQ HTTP ${res.status}`), { status: res.status });
    const text = await res.text();
    const body = (res.headers.get("content-type") ?? "").includes("text/event-stream")
      ? text.split("\n").filter((l) => l.startsWith("data:")).map((l) => JSON.parse(l.slice(5))).find((m) => m.id === msg.id)
      : JSON.parse(text);
    if (!body) throw new Error("vidIQ sent no answer");
    if (body.error) throw new Error(`vidIQ: ${body.error.message ?? "error"}`);
    return body.result;
  }

  async connect(): Promise<void> {
    await this.send({ jsonrpc: "2.0", id: this.nextId++, method: "initialize", params: {
      protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "marva-social-studio", version: "2" } } });
    await this.send({ jsonrpc: "2.0", method: "notifications/initialized" });
  }

  async toolNames(): Promise<string[]> {
    const names: string[] = [];
    let cursor: string | undefined;
    do {
      const r = await this.send({ jsonrpc: "2.0", id: this.nextId++, method: "tools/list", params: cursor ? { cursor } : {} });
      for (const t of r.tools ?? []) names.push(t.name);
      cursor = r.nextCursor;
    } while (cursor);
    return names;
  }

  async call(name: string, args: Record<string, unknown>): Promise<any> {
    const r = await this.send({ jsonrpc: "2.0", id: this.nextId++, method: "tools/call", params: { name, arguments: args } });
    if (r.isError) throw new Error(`vidIQ ${name}: ${(r.content ?? []).map((c: any) => c.text).join(" ").slice(0, 300)}`);
    const txt = (r.content ?? []).find((c: any) => c.type === "text")?.text;
    try { return r.structuredContent ?? (txt ? JSON.parse(txt) : r); } catch { return txt; }
  }
}

/** Health line: does the key work, and can it reach the tools reels need? No credits used. */
export async function vidiqHealth(key: string | undefined, f: typeof fetch = fetch): Promise<{ ok: boolean; detail: string }> {
  if (!key) return { ok: false, detail: "VIDIQ_API_KEY not set in hPanel" };
  try {
    const c = new VidiqClient(key, f);
    await c.connect();
    const names = await c.toolNames();
    const missing = REEL_TOOLS.filter((t) => !names.includes(t));
    let credits = "";
    if (names.includes("vidiq_balance")) {
      const b = await c.call("vidiq_balance", {}).catch(() => null);
      const n = b?.balance ?? b?.credits ?? b?.remaining;
      if (n !== undefined) credits = `, ${n} credits left`;
    }
    return missing.length
      ? { ok: false, detail: `key works (${names.length} tools${credits}) but can't use: ${missing.join(", ")}` }
      : { ok: true, detail: `key works, voiceover and media tools available${credits}` };
  } catch (err) {
    const s = (err as { status?: number }).status;
    return { ok: false, detail: s === 401 || s === 403 ? "vidIQ refused the key (check it in hPanel)" : String((err as Error).message) };
  }
}

/** Approved voices (Dec 3): Chris for English, Francisco for Spanish. */
export const VOICES = { en: "iP95p4xoKVk53GoZ742B", es: "EK54is7sa3aPFLD9BwCC" } as const;

export type Word = [start: number, end: number, text: string];

/** vidIQ transcript line "0.04 This 0.22 is 1.76-2.14 down." -> [[0.04, 0.22, "This"], ...]. */
export function parseWordLine(s: string): Word[] {
  const toks = s.trim().split(/\s+/);
  const out: [number, number | null, string][] = [];
  for (let i = 0; i + 1 < toks.length; i += 2) {
    const [a, b] = toks[i]!.split("-").map(Number);
    if (!Number.isFinite(a)) continue;
    out.push([a!, b !== undefined && Number.isFinite(b) ? b : null, toks[i + 1]!]);
  }
  return out.map(([a, b, t], k) => [a, b ?? (out[k + 1]?.[0] ?? a + 0.4), t]);
}

/** Voice + word timings through vidIQ (about 29 credits per 1,000 characters). */
export class VidiqVoice {
  private c: VidiqClient;
  private ready: Promise<void> | null = null;
  private sleep: (ms: number) => Promise<void>;
  constructor(client: VidiqClient, sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))) {
    this.c = client; this.sleep = sleep;
  }
  private connect() {
    this.ready ??= this.c.connect().catch((e) => { this.ready = null; throw e; });
    return this.ready;
  }
  /** Waits for a background job; gives up after about 6 minutes. */
  private async finish(started: any): Promise<any> {
    if (started?.status === "completed" || (started?.result && !String(started?.message ?? "").includes("poll"))) return started.result;
    for (let i = 0; i < 120; i++) {
      await this.sleep(i < 10 ? 2000 : 4000);
      const j = await this.c.call("vidiq_job_poll", { mcpJobId: started.mcpJobId });
      if (j?.status === "completed") return j.result;
      if (j?.status === "failed" || j?.refunded) throw new Error(`vidIQ job failed: ${j?.message ?? "no reason given"}`);
    }
    throw new Error("vidIQ took too long.");
  }
  async speak(script: string, language: "en" | "es"): Promise<{ audioUrl: string; seconds: number }> {
    await this.connect();
    const r = await this.finish(await this.c.call("vidiq_voiceover_generate", { script, voiceId: VOICES[language] }));
    if (!r?.audioUrl) throw new Error("vidIQ sent no voiceover audio.");
    return { audioUrl: r.audioUrl, seconds: Number(r.durationSeconds) || 0 };
  }
  async words(audioUrl: string): Promise<Word[]> {
    await this.connect();
    const r = await this.finish(await this.c.call("vidiq_edit_media", { op: "transcribe_media", sourceUrl: audioUrl }));
    const words = (r?.lines ?? []).flatMap((l: any) => parseWordLine(String(l.words ?? "")));
    if (!words.length) throw new Error("vidIQ could not time the voiceover words.");
    return words;
  }
}
