import { describe, expect, it } from "vitest";
import { AnthropicProvider, claudeSchema } from "../../src/agents/providers/anthropic.ts";
import { OUTPUT_JSON_SCHEMA } from "../../src/agents/org.ts";

// The request the worker sends to the Claude API, checked offline with a stand-in fetch.
describe("Anthropic provider", () => {
  const reply = (body: object, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const message = (text: string, stop = "end_turn", model = "claude-opus-5-5") => ({
    id: "msg_1", type: "message", role: "assistant", model, stop_reason: stop, stop_sequence: null,
    content: [{ type: "text", text }], usage: { input_tokens: 1000, output_tokens: 500, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
  });

  it("sends a structured-output request with fallbacks on, and prices the answer", async () => {
    let seen: { url: string; headers: Headers; body: Record<string, any> } | undefined;
    const p = new AnthropicProvider("sk-test", (async (url: string, init: RequestInit) => {
      seen = { url: String(url), headers: new Headers(init.headers), body: JSON.parse(String(init.body)) };
      return reply(message('{"ok":true}'));
    }) as unknown as typeof fetch);
    const r = await p.complete({ model: "claude-opus-5-5", system: "sys", prompt: "hi", schema: { type: "object" }, maxTokens: 16000, effort: "medium", timeoutMs: 5000 });
    expect(seen!.url).toMatch(/\/v1\/messages(\?beta=true)?$/);
    expect(seen!.headers.get("anthropic-beta")).toContain("server-side-fallback-2026-07-01");
    expect(seen!.headers.get("authorization")).toBe("Bearer sk-test");
    expect(seen!.body).toMatchObject({ model: "claude-opus-5-5", max_tokens: 16000, system: "sys", fallbacks: "default",
      output_config: { effort: "medium", format: { type: "json_schema", schema: { type: "object" } } }, messages: [{ role: "user", content: "hi" }] });
    expect(seen!.body.thinking).toBeUndefined();
    expect(r).toMatchObject({ output: { ok: true }, inputTokens: 1000, outputTokens: 500, costUsd: 0.014 });
  });

  it("treats a refusal as final and a missing-credits error as blocked", async () => {
    const refuse = new AnthropicProvider("k", (async () => reply(message("", "refusal"))) as unknown as typeof fetch);
    await expect(refuse.complete({ model: "claude-opus-5-5", system: "", prompt: "x", schema: {}, maxTokens: 1000, timeoutMs: 5000 })).rejects.toMatchObject({ kind: "fatal", message: /declined/ });
    const broke = new AnthropicProvider("k", (async () => reply({ type: "error", error: { type: "invalid_request_error", message: "Your credit balance is too low to access the Anthropic API." } }, 400)) as unknown as typeof fetch);
    await expect(broke.complete({ model: "claude-opus-5-5", system: "", prompt: "x", schema: {}, maxTokens: 1000, timeoutMs: 5000 })).rejects.toMatchObject({ kind: "blocked", message: /no credits/ });
  });
});

describe("claudeSchema", () => {
  it("strips limits Claude rejects and keeps them as notes", () => {
    const json = JSON.stringify(claudeSchema(OUTPUT_JSON_SCHEMA));
    for (const k of ["maxItems", "maxLength", "minLength", "minimum", "maximum"]) expect(json).not.toContain(`"${k}"`);
    expect(json).toMatch(/Limits: maxItems 3/);
    const t = claudeSchema({ type: "array", minItems: 1, maxItems: 5, items: { type: "string", maxLength: 4 } }) as any;
    expect(t.minItems).toBe(1);
    expect(t.items.description).toBe("Limits: maxLength 4.");
  });
});
