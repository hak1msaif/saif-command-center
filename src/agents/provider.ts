/**
 * What the task runner needs from a model provider: one structured-output call with a timeout, usage and cost.
 * Providers never see the database, keys stay in the worker's environment, and errors are sorted into three kinds so the
 * runner knows whether to retry, wait for a person, or stop.
 */
export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

export interface ModelRequest {
  model: string;
  system: string;
  prompt: string;
  /** JSON Schema the answer must follow (structured output). */
  schema: Record<string, unknown>;
  maxTokens: number;
  effort?: Effort;
  timeoutMs: number;
}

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
};

export function costOf(model: string, inputTokens: number, outputTokens: number): number {
  // An unknown answering model (e.g. a fallback) is charged at the most expensive listed rate so budgets never under-count.
  const p = MODEL_PRICES[model] ?? { input: 4, output: 20 };
  return Math.round(((inputTokens * p.input + outputTokens * p.output) / 1_000_000) * 1e6) / 1e6;
}
