import OpenAI from "openai";
import { costOf, ProviderError, type AgentProvider, type ModelRequest, type ModelResult } from "../provider.ts";

/**
 * ChatGPT (OpenAI) and Grok (xAI) through the official OpenAI SDK and the Responses API. xAI serves the same API at
 * https://api.x.ai/v1, so one adapter covers both. Structured output uses text.format json_schema (strict on OpenAI).
 * SDK retries are off: the task queue counts attempts and spend.
 */
export class OpenAICompatibleProvider implements AgentProvider {
  private client: OpenAI;

  constructor(readonly name: "openai" | "xai", apiKey: string, fetchImpl?: typeof fetch) {
    this.client = new OpenAI({
      apiKey: apiKey.trim(), maxRetries: 0,
      ...(name === "xai" ? { baseURL: "https://api.x.ai/v1" } : {}),
      ...(fetchImpl ? { fetch: fetchImpl } : {}),
    });
  }

  async complete(req: ModelRequest): Promise<ModelResult> {
    let res;
    try {
      res = await this.client.responses.create(
        {
          model: req.model,
          instructions: req.system,
          input: req.prompt,
          max_output_tokens: req.maxTokens,
          store: false,
          text: { format: { type: "json_schema", name: "result", schema: req.schema, ...(this.name === "openai" ? { strict: true } : {}) } },
          // Grok picks its own reasoning depth; OpenAI takes the effort set on the agent's version.
          ...(this.name === "openai" && req.effort ? { reasoning: { effort: req.effort } } : {}),
          // xAI's built-in web and X search, run on xAI's side within this one call.
          // max_turns caps the server-side search rounds in this request (xAI parameter; one daily research run once read ~145k
          // tokens of results per call and then broke its JSON).
          ...(this.name === "xai" && req.liveSearch ? { tools: [{ type: "web_search" }, { type: "x_search" }] as unknown as OpenAI.Responses.Tool[], max_turns: XAI_SEARCH_TURNS } : {}),
        },
        { timeout: req.timeoutMs },
      );
    } catch (e) {
      throw classifyOpenAI(e, this.name);
    }
    const inputTokens = res.usage?.input_tokens ?? 0;
    const outputTokens = res.usage?.output_tokens ?? 0;
    const model = res.model || req.model;
    // xAI reports the exact cost of the call, search fees included (1 USD = 10^10 ticks); otherwise price the tokens.
    const ticks = Number((res.usage as unknown as { cost_in_usd_ticks?: number } | undefined)?.cost_in_usd_ticks);
    const costUsd = this.name === "xai" && Number.isFinite(ticks) && ticks > 0 ? ticks / 1e10 : costOf(model, inputTokens, outputTokens, req.model);
    const usage = { inputTokens, outputTokens, costUsd, model };
    const label = this.name === "xai" ? "Grok" : "ChatGPT";
    if (res.status === "incomplete") {
      const why = res.incomplete_details?.reason;
      throw new ProviderError(why === "max_output_tokens" ? "The answer was cut off at the token limit; raise the agent's max tokens" : `${label} stopped early (${why ?? "incomplete"})`, "fatal", usage);
    }
    const parts = res.output.flatMap((o) => (o.type === "message" ? o.content : []));
    const refusal = parts.find((p) => p.type === "refusal");
    if (refusal && refusal.type === "refusal") throw new ProviderError(`${label} declined this request`, "fatal", usage);
    // Grok marks citations inline with <grok type="render_inline_citation" ... /> tags; the links are in the answer itself.
    const text = res.output_text || parts.flatMap((p) => (p.type === "output_text" ? [p.text] : [])).join("");
    const output = parseModelJson(text);
    if (output === undefined) throw new ProviderError(`${label}'s answer wasn't valid JSON`, "retry", usage);
    return { output, stopReason: res.status ?? "completed", ...usage };
  }
}

/** Most server-side search rounds Grok may take in one request. */
export const XAI_SEARCH_TURNS = 3;

/**
 * Reads the JSON answer. Grok can wrap it in a ```json fence, add inline citation tags (<grok .../> or <grok ...>..</grok>)
 * or a sentence around it; those are removed and the outermost {...} is tried. Returns undefined when nothing parses.
 */
export function parseModelJson(raw: string): unknown {
  const text = raw.replace(/\s*<grok\b[^>]*\/>/g, "").replace(/\s*<grok\b[^>]*>[\s\S]*?<\/grok>/g, "").trim();
  const tries = [text];
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  if (fence?.[1]) tries.push(fence[1].trim());
  const a = text.indexOf("{"), b = text.lastIndexOf("}");
  if (a >= 0 && b > a) tries.push(text.slice(a, b + 1));
  for (const t of tries) {
    try { return JSON.parse(t); } catch { /* next */ }
  }
  return undefined;
}

/** Sorts SDK errors into retry / blocked / fatal. Messages never include the key. */
export function classifyOpenAI(e: unknown, provider: "openai" | "xai"): ProviderError {
  const who = provider === "xai" ? "xAI" : "OpenAI";
  const detail = e instanceof OpenAI.APIError ? `${e.message} ${JSON.stringify(e.error ?? {})} ${e.code ?? ""}` : "";
  if (e instanceof OpenAI.APIConnectionTimeoutError) return new ProviderError(`${who} didn't answer within the task's time limit`, "retry");
  if (e instanceof OpenAI.APIConnectionError) return new ProviderError(`Couldn't reach the ${who} API`, "retry");
  if (e instanceof OpenAI.AuthenticationError || e instanceof OpenAI.PermissionDeniedError) {
    if (/credit|spending limit|billing|quota/i.test(detail)) return new ProviderError(`The ${who} account has no credits or hit its spending limit; add credits or raise the limit, then retry`, "blocked");
    return new ProviderError(`The ${who} API key was refused (${e.status}: ${masked(e.message)}); replace ${provider === "xai" ? "XAI_API_KEY" : "OPENAI_API_KEY"}, then retry`, "blocked");
  }
  if (e instanceof OpenAI.RateLimitError) {
    if (/insufficient_quota|credit|spending limit|billing|exceeded your current quota/i.test(detail)) {
      return new ProviderError(`The ${who} account has no credits or hit its spending limit; add credits or raise the limit, then retry`, "blocked");
    }
    return new ProviderError(`${who} API rate limit; will retry`, "retry");
  }
  if (e instanceof OpenAI.BadRequestError && /api key/i.test(detail)) {
    return new ProviderError(`The ${who} API key was refused (${masked(e.message)}); replace ${provider === "xai" ? "XAI_API_KEY" : "OPENAI_API_KEY"}, then retry`, "blocked");
  }
  if (e instanceof OpenAI.NotFoundError) return new ProviderError(`${who} doesn't offer that model to this key; pick another model in the agent's setup`, "blocked");
  if (e instanceof OpenAI.InternalServerError) return new ProviderError(`${who} API error ${e.status}; will retry`, "retry");
  if (e instanceof OpenAI.APIError) {
    if (/credit|spending limit|billing|quota/i.test(detail)) return new ProviderError(`The ${who} account has no credits or hit its spending limit; add credits or raise the limit, then retry`, "blocked");
    return new ProviderError(`${who} API refused the request (${e.status}): ${String(e.message).slice(0, 300)}`, "fatal");
  }
  return new ProviderError(`Unexpected error: ${String((e as Error)?.message ?? e).slice(0, 300)}`, "fatal");
}

const masked = (m: string) => String(m).replace(/(sk|xai)-[A-Za-z0-9_-]{6,}/g, "[key]").slice(0, 200);
