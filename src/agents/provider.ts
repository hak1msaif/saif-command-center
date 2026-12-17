/**
 * What the task runner needs from a model provider: one structured-output call with a timeout, usage and cost.
 * Providers never see the database, keys stay in the worker's environment, and errors are sorted into three kinds so the
 * runner knows whether to retry, wait for a person, or stop.
 */
export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

/**
 * How long one model call may take. Reasoning models (Grok especially) can think for several minutes on a broad question,
 * so 2 minutes was too short. The lease covers this plus 60 s. A retry after a time-out doubles it, up to the 600 s the DB allows.
 */
export const AGENT_TIMEOUT_SECONDS = 300;

export interface ModelRequest {
  model: string;
  system: string;
  prompt: string;
  /** JSON Schema the answer must follow (structured output). */
  schema: Record<string, unknown>;
  maxTokens: number;
  effort?: Effort;
  timeoutMs: number;
  /** Let the model search the web and X while answering (xAI's built-in tools; other providers ignore it). */
  liveSearch?: boolean;
}

/**
 * Held back from the budget before a call that may search: search fees ($5 per 1k web searches or X posts fetched) and the
 * pages it reads come on top of the answer's own tokens. A live check on 2026-12-17 cost $0.62 (253k input tokens read),
 * so half a dollar is held back; the real cost, reported by xAI, is what gets recorded and counts against the daily and monthly caps.
 */
export const SEARCH_RESERVE_USD = 0.5;

export interface ModelResult {
  output: unknown;
  /** The model that actually answered (a server-side fallback can answer instead of the requested one). */
  model: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  stopReason: string;
}

/**
 * retry: temporary (rate limit, overload, timeout, network) - try again later, within the task's attempt limit.
 * blocked: needs a person (no credits, key refused) - the task waits until someone fixes it and presses Retry.
 * fatal: retrying the same input won't help (refusal, invalid answer, bad request).
 */
export type ProviderErrorKind = "retry" | "blocked" | "fatal";

export class ProviderError extends Error {
  constructor(message: string, readonly kind: ProviderErrorKind, readonly usage?: { inputTokens: number; outputTokens: number; costUsd: number; model: string }) {
    super(message);
    this.name = "ProviderError";
  }
}

export interface AgentProvider {
  readonly name: "anthropic" | "openai" | "xai" | "internal";
  complete(req: ModelRequest): Promise<ModelResult>;
}

/** Price per million tokens (USD), Claude API first-party rates. Models not listed here can't be chosen for an agent. */
export const MODEL_PRICES: Record<string, { provider: AgentProvider["name"]; input: number; output: number; label: string }> = {
  "claude-opus-5-5": { provider: "anthropic", input: 4, output: 20, label: "Claude Opus 5.5" },
  "claude-sonnet-5-5": { provider: "anthropic", input: 2, output: 10, label: "Claude Sonnet 5.5" },
  "claude-haiku-5-5": { provider: "anthropic", input: 0.1, output: 0.5, label: "Claude Haiku 5.5" },
  // OpenAI standard tier (developers.openai.com/api/docs/pricing, checked 2026-12-15).
  "gpt-6.3-astra": { provider: "openai", input: 8, output: 40, label: "GPT-6.3 Astra" },
  "gpt-6.2-sol": { provider: "openai", input: 2, output: 10, label: "GPT-6.2 Sol" },
  "gpt-6.1-terra": { provider: "openai", input: 1, output: 5, label: "GPT-6.1 Terra" },
  // xAI (docs.x.ai; $2 / $6 per million tokens, checked 2026-12-15).
  "grok-4.7": { provider: "xai", input: 2, output: 6, label: "Grok 4.7" },
};

/** Price of the model that answered: exact id, else a dated variant of a listed id, else the requested model, else the
 *  most expensive listed rate, so budgets never under-count. */
export function priceOf(model: string, requested?: string): { input: number; output: number } {
  const known = MODEL_PRICES[model] ?? Object.entries(MODEL_PRICES).find(([id]) => model.startsWith(`${id}-`))?.[1] ?? (requested ? MODEL_PRICES[requested] : undefined);
  if (known) return known;
  return Object.values(MODEL_PRICES).reduce((a, b) => (b.output > a.output ? b : a));
}

export function costOf(model: string, inputTokens: number, outputTokens: number, requested?: string): number {
  const p = priceOf(model, requested);
  return Math.round(((inputTokens * p.input + outputTokens * p.output) / 1_000_000) * 1e6) / 1e6;
}
