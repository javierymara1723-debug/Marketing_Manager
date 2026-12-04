// The only file that talks to the Claude API. Everything else uses the
// small interfaces in drafts.ts and selection.ts, so tests never call the API.
import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import type { z } from "zod";

export const MODEL = "claude-opus-5-5";

export class ModelError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ModelError";
  }
}

export type ImageInput = { mediaType: "image/jpeg" | "image/png" | "image/webp"; base64: string };

/**
 * One structured call: system + user text (+ images) in, parsed object out.
 * Server-side fallback is on, so a policy decline on the main model is retried
 * on the server's default fallback model instead of failing the post.
 */
export class ClaudeClient {
  private client: Anthropic;
  constructor(client = new Anthropic()) {
    this.client = client;
  }

  async structured<S extends z.ZodType>(opts: {
    system: string;
    prompt: string;
    schema: S;
    images?: ImageInput[];
    maxTokens?: number;
    effort?: "low" | "medium" | "high";
  }): Promise<z.infer<S>> {
    const content: Anthropic.Beta.BetaContentBlockParam[] = [
      ...(opts.images ?? []).map(
        (img): Anthropic.Beta.BetaContentBlockParam => ({
          type: "image",
          source: { type: "base64", media_type: img.mediaType, data: img.base64 },
        }),
      ),
      { type: "text", text: opts.prompt },
    ];
    const message = await this.client.beta.messages.parse({
      model: MODEL,
      max_tokens: opts.maxTokens ?? 8000,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      thinking: { type: "adaptive" },
      // The rulebook is identical on every call, so cache it.
      system: [{ type: "text", text: opts.system, cache_control: { type: "ephemeral" } }],
      messages: [{ role: "user", content }],
      output_config: { format: betaZodOutputFormat(opts.schema), effort: opts.effort ?? "medium" },
    });
    if (message.stop_reason === "refusal") throw new ModelError("Claude declined to write this one.");
    if (message.stop_reason === "max_tokens") throw new ModelError("Claude ran out of room before finishing.");
    if (message.parsed_output == null) throw new ModelError("Claude's answer could not be read.");
    return message.parsed_output as z.infer<S>;
  }
}
