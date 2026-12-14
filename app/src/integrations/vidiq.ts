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

/** Credits left on the vidIQ account (no credits used), or null if it can't be read. */
export async function vidiqCredits(key: string | undefined, f: typeof fetch = fetch): Promise<number | null> {
  if (!key) return null;
  try {
    const c = new VidiqClient(key, f);
    await c.connect();
    const b = await c.call("vidiq_balance", {});
    const n = Number(b?.balance ?? b?.credits ?? b?.remaining);
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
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
const VOICE_NAMES = { en: "Chris", es: "Francisco" } as const;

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
  /** Voices the script one sentence per line, so vidIQ reports when each sentence starts. */
  async speak(script: string, language: "en" | "es"): Promise<{ audioUrl: string; seconds: number; words: Word[]; voiceName: string; lineStarts: number[] }> {
    await this.connect();
    const lines = splitSentences(script);
    const r = await this.finish(await this.c.call("vidiq_voiceover_generate", { scriptLines: lines, voiceId: VOICES[language] }));
    if (!r?.audioUrl) throw new Error("vidIQ sent no voiceover audio.");
    const seconds = Number(r.durationSeconds) || 0;
    const starts: number[] = Array.isArray(r.lines) ? r.lines.map((l: any) => Number(l.startSeconds)) : [];
    const timed = lines.map((text, i) => ({ text, start: Number.isFinite(starts[i]) ? starts[i]! : NaN }));
    // Exact word times when the account has transcription; otherwise spread each sentence's words over its time.
    const words = await this.words(r.audioUrl).catch(() => estimateWords(timed, seconds));
    // When each sentence starts (vidIQ's own times; spread by length when it sent none). Stories cut photos on these.
    const total = lines.reduce((n, l) => n + l.length + 2, 0) || 1;
    let at = 0;
    const lineStarts = timed.map((l) => { const guess = (at / total) * seconds; at += l.text.length + 2; return Number.isFinite(l.start) ? l.start : guess; });
    return { audioUrl: r.audioUrl, seconds, words, voiceName: VOICE_NAMES[language], lineStarts };
  }
  async words(audioUrl: string): Promise<Word[]> {
    await this.connect();
    const r = await this.finish(await this.c.call("vidiq_edit_media", { op: "transcribe_media", sourceUrl: audioUrl }));
    const words = (r?.lines ?? []).flatMap((l: any) => parseWordLine(String(l.words ?? "")));
    if (!words.length) throw new Error("vidIQ could not time the voiceover words.");
    return words;
  }
}

export const splitSentences = (script: string) =>
  (script.replace(/\s+/g, " ").trim().match(/[^.!?]+[.!?]+["')]*|[^.!?]+$/g) ?? []).map((x) => x.trim()).filter(Boolean);

/**
 * Word times from sentence start times: each sentence's words share its time by length,
 * leaving a short breath before the next sentence. Missing starts are spread by length too.
 */
export function estimateWords(lines: { text: string; start: number }[], total: number): Word[] {
  const len = (t: string) => t.length + 2;
  const chars = lines.map((l) => l.text.split(" ").reduce((n, w) => n + len(w), 0));
  const all = chars.reduce((a, b) => a + b, 0) || 1;
  let acc = 0;
  const starts = lines.map((l, i) => {
    const guess = (acc / all) * total;
    acc += chars[i]!;
    return Number.isFinite(l.start) ? l.start : guess;
  });
  const out: Word[] = [];
  lines.forEach((l, i) => {
    const a = starts[i]!;
    const end = Math.max(a + 0.3, (i + 1 < lines.length ? starts[i + 1]! - 0.3 : total - 0.15));
    const ws = l.text.split(" ").filter(Boolean);
    let t = a;
    for (const w of ws) {
      const d = ((end - a) * len(w)) / chars[i]!;
      out.push([Math.round(t * 100) / 100, Math.round((t + d) * 100) / 100, w]);
      t += d;
    }
  });
  return out;
}

/**
 * vidIQ title scoring for Shorts: one title-ideas call and one score of today's title (about 10 credits).
 * Results are kept per post so a retried send never pays twice.
 */
export class VidiqTitles {
  private c: VidiqClient;
  private ready: Promise<void> | null = null;
  private channelId: string;
  constructor(client: VidiqClient, channelId = "UCFliS9VWGnho1d4nQvjYh7Q") {
    this.c = client; this.channelId = channelId;
  }
  private connect() {
    this.ready ??= this.c.connect().catch((e) => { this.ready = null; throw e; });
    return this.ready;
  }
  async score(title: string): Promise<number> {
    await this.connect();
    const r = await this.c.call("vidiq_score_title", { title, type: "short", channelId: this.channelId });
    return Number(r?.score) || 0;
  }
  async suggest(input: { title: string; description: string; language: "en" | "es" }): Promise<{ title: string; score: number }[]> {
    await this.connect();
    const r = await this.c.call("vidiq_generate_titles", {
      title: input.title.slice(0, 500), description: input.description.slice(0, 5000), language: input.language,
      type: "short", numTitles: 6, regionCode: "US",
    });
    return (r?.titles ?? []).map((t: any) => ({ title: String(t?.title ?? ""), score: Number(t?.score) || 0 }));
  }
}
