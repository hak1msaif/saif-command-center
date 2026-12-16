import Anthropic from "@anthropic-ai/sdk";
import { costOf, ProviderError, type AgentProvider, type ModelRequest, type ModelResult } from "../provider.ts";

/**
 * Claude through the official SDK. One non-streaming structured-output request per attempt; the runner owns retries
 * (SDK retries are off so a task's attempt count and budget stay exact). Server-side fallbacks are on: if the requested
 * model declines for a safety reason, Anthropic routes the request to a fallback model, and the answering model is recorded.
 */
export class AnthropicProvider implements AgentProvider {
  readonly name = "anthropic" as const;
  private client: Anthropic;

  constructor(apiKey: string, fetchImpl?: typeof fetch) {
    this.client = new Anthropic({ apiKey: apiKey.trim(), maxRetries: 0, ...(fetchImpl ? { fetch: fetchImpl } : {}) });
  }

  async complete(req: ModelRequest): Promise<ModelResult> {
    let res;
    try {
      res = await this.client.beta.messages.create(
        {
          model: req.model,
          max_tokens: req.maxTokens,
          system: req.system,
          messages: [{ role: "user", content: req.prompt }],
          output_config: { effort: req.effort ?? "medium", format: { type: "json_schema", schema: claudeSchema(req.schema) as Record<string, unknown> } },
          betas: ["server-side-fallback-2026-07-01"],
          fallbacks: "default",
        },
        { timeout: req.timeoutMs },
      );
    } catch (e) {
      throw classify(e);
    }
    const inputTokens = res.usage.input_tokens + (res.usage.cache_read_input_tokens ?? 0) + (res.usage.cache_creation_input_tokens ?? 0);
    const outputTokens = res.usage.output_tokens;
    const usage = { inputTokens, outputTokens, costUsd: costOf(res.model, inputTokens, outputTokens), model: res.model };
    const stop = res.stop_reason ?? "unknown";
    if (stop === "refusal") throw new ProviderError("Claude declined this request", "fatal", usage);
    if (stop === "max_tokens") throw new ProviderError("The answer was cut off at the token limit; raise the agent's max tokens", "fatal", usage);
    const text = res.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
    let output: unknown;
    try {
      output = JSON.parse(text);
    } catch {
      throw new ProviderError("Claude's answer wasn't valid JSON", "retry", usage);
    }
    return { output, stopReason: stop, ...usage };
  }
}

const UNSUPPORTED = ["maxItems", "maxLength", "minLength", "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf"];

/**
 * Claude's structured outputs reject length and number limits (and minItems above 1). Those keywords are moved into the
 * field's description so the model still sees them; the handler's zod schema enforces them on the answer afterwards.
 */
export function claudeSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(claudeSchema);
  if (!schema || typeof schema !== "object") return schema;
  const out: Record<string, unknown> = {};
  const notes: string[] = [];
  for (const [k, v] of Object.entries(schema as Record<string, unknown>)) {
    if (UNSUPPORTED.includes(k) || (k === "minItems" && typeof v === "number" && v > 1)) notes.push(`${k} ${String(v)}`);
    else out[k] = k === "properties" && v && typeof v === "object"
      ? Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([n, d]) => [n, claudeSchema(d)]))
      : claudeSchema(v);
  }
  if (notes.length) out.description = [out.description, `Limits: ${notes.join(", ")}.`].filter(Boolean).join(" ");
  return out;
}

/** Sorts SDK errors into retry / blocked / fatal. Messages never include the key. */
export function classify(e: unknown): ProviderError {
  if (e instanceof Anthropic.APIConnectionTimeoutError) return new ProviderError("Claude didn't answer within the task's time limit", "retry");
  if (e instanceof Anthropic.APIConnectionError) return new ProviderError("Couldn't reach the Claude API", "retry");
  if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError) {
    return new ProviderError(`The Anthropic API key was refused (${e.status}: ${apiDetail(e)}); replace ANTHROPIC_API_KEY, then retry`, "blocked");
  }
  if (e instanceof Anthropic.PaymentRequiredError || (e instanceof Anthropic.BadRequestError && /credit balance|billing/i.test(`${e.message} ${JSON.stringify(e.error ?? {})}`))) {
    return new ProviderError("The Anthropic account has no credits; add credits in the Claude Console, then retry", "blocked");
  }
  if (e instanceof Anthropic.RateLimitError) return new ProviderError("Claude API rate limit; will retry", "retry");
  if (e instanceof Anthropic.InternalServerError) return new ProviderError(`Claude API error ${e.status}; will retry`, "retry");
  if (e instanceof Anthropic.APIError) return new ProviderError(`Claude API refused the request (${e.status}): ${String(e.message).slice(0, 300)}`, "fatal");
  return new ProviderError(`Unexpected error: ${String((e as Error)?.message ?? e).slice(0, 300)}`, "fatal");
}

/** The API's own error text, for diagnosis. Anything that looks like a key is masked. */
function apiDetail(e: InstanceType<typeof Anthropic.APIError>): string {
  const body = e.error as { error?: { message?: string } } | undefined;
  return String(body?.error?.message ?? e.message).replace(/(sk|xai)-[A-Za-z0-9_-]{6,}/g, "[key]").slice(0, 200);
}
