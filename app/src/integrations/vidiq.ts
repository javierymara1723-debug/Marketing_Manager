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
