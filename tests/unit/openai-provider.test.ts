import { describe, expect, it } from "vitest";
import { OpenAICompatibleProvider, parseModelJson, XAI_SEARCH_TURNS } from "../../src/agents/providers/openai.ts";

// The requests the worker sends to OpenAI and xAI, checked offline with a stand-in fetch.
describe("OpenAI and xAI provider", () => {
  const reply = (body: object, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const response = (text: string, model: string) => ({
    id: "resp_1", object: "response", status: "completed", model, created_at: 1,
    output: [{ type: "message", id: "m1", role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] }],
    usage: { input_tokens: 1000, output_tokens: 500, total_tokens: 1500, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } },
  });
  const req = { model: "gpt-6.3-astra", system: "sys", prompt: "hi", schema: { type: "object" }, maxTokens: 4000, effort: "medium" as const, timeoutMs: 5000 };

  it("OpenAI: Responses API, strict JSON schema, effort, priced at the model's rate", async () => {
    let seen: { url: string; body: Record<string, any>; auth: string | null } | undefined;
    const p = new OpenAICompatibleProvider("openai", "sk-o", (async (url: string, init: RequestInit) => {
      seen = { url: String(url), body: JSON.parse(String(init.body)), auth: new Headers(init.headers).get("authorization") };
      return reply(response('{"ok":true}', "gpt-6.3-astra-2026-11-20"));
    }) as unknown as typeof fetch);
    const r = await p.complete(req);
    expect(seen!.url).toBe("https://api.openai.com/v1/responses");
    expect(seen!.auth).toBe("Bearer sk-o");
    expect(seen!.body).toMatchObject({ model: "gpt-6.3-astra", instructions: "sys", input: "hi", max_output_tokens: 4000, store: false,
      reasoning: { effort: "medium" }, text: { format: { type: "json_schema", name: "result", strict: true, schema: { type: "object" } } } });
    expect(r).toMatchObject({ output: { ok: true }, costUsd: 0.028 });   // 1000 x $8 + 500 x $40 per million
  });

  it("xAI: same API at api.x.ai, no effort field", async () => {
    let seen: { url: string; body: Record<string, any> } | undefined;
    const p = new OpenAICompatibleProvider("xai", "xai-k", (async (url: string, init: RequestInit) => {
      seen = { url: String(url), body: JSON.parse(String(init.body)) };
      return reply(response('{"ok":1}', "grok-4.7"));
    }) as unknown as typeof fetch);
    const r = await p.complete({ ...req, model: "grok-4.7" });
    expect(seen!.url).toBe("https://api.x.ai/v1/responses");
    expect(seen!.body.reasoning).toBeUndefined();
    expect(seen!.body.text.format.strict).toBeUndefined();
    expect(r.costUsd).toBe(0.005);
  });

  it("xAI with live search: web and X search tools, cost taken from xAI's own figure", async () => {
    let body: Record<string, any> | undefined;
    const p = new OpenAICompatibleProvider("xai", "xai-k", (async (_u: string, init: RequestInit) => {
      body = JSON.parse(String(init.body));
      const r = response('{"ok":"Site is x.com <grok type=\\"render_inline_citation\\" citation_id=\\"81\\" />."}', "grok-4.7");
      return reply({ ...r, usage: { ...r.usage, cost_in_usd_ticks: 312_000_000 } });   // $0.0312
    }) as unknown as typeof fetch);
    const r = await p.complete({ ...req, model: "grok-4.7", liveSearch: true });
    expect(body!.tools).toEqual([{ type: "web_search" }, { type: "x_search" }]);
    expect(body!.max_turns).toBe(XAI_SEARCH_TURNS);
    expect(r.output).toEqual({ ok: "Site is x.com." });
    expect(r.costUsd).toBeCloseTo(0.0312, 6);
    // OpenAI never gets the xAI tools, even if asked.
    let openaiBody: Record<string, any> | undefined;
    const o = new OpenAICompatibleProvider("openai", "k", (async (_u: string, init: RequestInit) => { openaiBody = JSON.parse(String(init.body)); return reply(response('{"ok":1}', "gpt-6.3-astra")); }) as unknown as typeof fetch);
    await o.complete({ ...req, liveSearch: true });
    expect(openaiBody!.tools).toBeUndefined();
  });

  it("reads JSON wrapped in a fence, citation tags or a sentence; gives up on real garbage", () => {
    expect(parseModelJson('```json\n{"a":1}\n```')).toEqual({ a: 1 });
    expect(parseModelJson('Here you go: {"a":"x <grok type=\\"c\\">[1]</grok>"} hope it helps')).toEqual({ a: "x" });
    expect(parseModelJson('{"a":2}')).toEqual({ a: 2 });
    expect(parseModelJson('{"a": [1, 2')).toBeUndefined();
    expect(parseModelJson("no json here")).toBeUndefined();
  });

  it("no quota blocks the task; a rate limit retries; a refusal is final", async () => {
    const quota = new OpenAICompatibleProvider("openai", "k", (async () => reply({ error: { message: "You exceeded your current quota", type: "insufficient_quota", code: "insufficient_quota" } }, 429)) as unknown as typeof fetch);
    await expect(quota.complete(req)).rejects.toMatchObject({ kind: "blocked", message: /no credits/ });
    const busy = new OpenAICompatibleProvider("xai", "k", (async () => reply({ error: { message: "Too many requests", code: "rate_limit" } }, 429)) as unknown as typeof fetch);
    await expect(busy.complete(req)).rejects.toMatchObject({ kind: "retry" });
    const refuse = new OpenAICompatibleProvider("openai", "k", (async () => reply({ ...response("", "gpt-6.3-astra"),
      output: [{ type: "message", id: "m", role: "assistant", status: "completed", content: [{ type: "refusal", refusal: "no" }] }] })) as unknown as typeof fetch);
    await expect(refuse.complete(req)).rejects.toMatchObject({ kind: "fatal", message: /declined/ });
  });
});
