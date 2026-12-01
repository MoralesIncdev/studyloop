import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createStructuredCaller,
  type ProviderAuth,
  type StructuredCallDiagnostics,
  type StructuredCallerOptions,
  type StructuredLLMRequest,
} from "../src/lib/providers.js";

const request: StructuredLLMRequest = {
  model: "glm-5",
  system: "private system context",
  userPrompt: "private source transcript",
  jsonSchema: { type: "object", properties: { answer: { type: "string" } } },
  maxTokens: 16000,
};

function event(delta: Record<string, unknown>, finishReason: string | null = null): string {
  return `data: ${JSON.stringify({ choices: [{ delta, finish_reason: finishReason }] })}\n\n`;
}

function response(chunks: (string | Uint8Array)[]): Response {
  const encoder = new TextEncoder();
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(typeof chunk === "string" ? encoder.encode(chunk) : chunk);
      controller.close();
    },
  }), { headers: { "content-type": "text/event-stream" } });
}

function setup(chunks: (string | Uint8Array)[], options: StructuredCallerOptions = {}, provider: ProviderAuth["provider"] = "zai") {
  const fetchMock = vi.fn().mockResolvedValue(response(chunks));
  vi.stubGlobal("fetch", fetchMock);
  const caller = createStructuredCaller({ provider, apiKey: "private-api-key" } as ProviderAuth, options);
  return { caller, fetchMock };
}

afterEach(() => { vi.unstubAllGlobals(); });

describe("Z.ai analysis thinking policy", () => {
  it("disables thinking only for the opted-in GLM-5 analysis call, without increasing the existing cap", async () => {
    const diagnostics = vi.fn();
    const { caller, fetchMock } = setup([event({ content: '{"answer":"ok"}' }, "stop")], { purpose: "analysis", onDiagnostics: diagnostics });
    expect(await caller.call(request)).toEqual({ kind: "ok", text: '{"answer":"ok"}' });
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.thinking).toEqual({ type: "disabled" });
    expect(body.max_tokens).toBe(32768);
    expect(body.stream).toBe(true);
    expect(body.response_format).toEqual({ type: "json_object" });
    expect(diagnostics).toHaveBeenCalledTimes(1);
    expect(diagnostics.mock.calls[0][0]).toMatchObject({ thinking: "disabled", requestedMaxTokens: 16000, effectiveMaxTokens: 32768 });
  });

  it.each(["glm-5.1", "glm-5.3", "glm-5-turbo", "glm-4.7", "custom-model"])("retains provider defaults for %s", async (model) => {
    const { caller, fetchMock } = setup([event({ content: "{}" }, "stop")], { purpose: "analysis" });
    await caller.call({ ...request, model });
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).not.toHaveProperty("thinking");
  });

  it("leaves lens generation and card transform callers at their existing provider defaults", async () => {
    const { caller, fetchMock } = setup([event({ content: "{}" }, "stop")]);
    await caller.call(request);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).not.toHaveProperty("thinking");
  });

  it.each(["openai", "xai", "deepseek"] as const)("leaves %s requests unchanged even with an analysis purpose", async (provider) => {
    const { caller, fetchMock } = setup([event({ content: "{}" }, "stop")], { purpose: "analysis" }, provider);
    await caller.call(request);
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body).not.toHaveProperty("thinking");
    expect(body[provider === "openai" ? "max_completion_tokens" : "max_tokens"]).toBe(16000);
  });
});

describe("OpenAI-compatible stream completion", () => {
  it("rejects a final unterminated length event even when accumulated content is valid JSON", async () => {
    const diagnostics = vi.fn();
    const { caller, fetchMock } = setup([event({ content: "{}" }), event({}, "length").trimEnd()], { purpose: "analysis", onDiagnostics: diagnostics });
    expect(await caller.call(request)).toMatchObject({ kind: "skipped", reason: "max_tokens" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(diagnostics.mock.calls[0][0]).toMatchObject({ finishReason: "length", outcome: "skipped", skipReason: "max_tokens", effectiveMaxTokens: 32768 });
  });

  it("accepts stop without a terminal newline, preserves split UTF-8, and ignores SSE comments", async () => {
    const bytes = new TextEncoder().encode(`: heartbeat\r\n\r\n${event({ content: '{"answer":"é"}' }, "stop").trimEnd()}`);
    const split = bytes.indexOf(0xc3) + 1;
    const { caller } = setup([bytes.slice(0, split), bytes.slice(split, split + 3), bytes.slice(split + 3)]);
    expect(await caller.call(request)).toEqual({ kind: "ok", text: '{"answer":"é"}' });
  });

  it("rejects an interrupted stream that never supplies a finish reason", async () => {
    const { caller } = setup([event({ content: "{}" }), "data: [DONE]"]);
    expect(await caller.call(request)).toMatchObject({ kind: "skipped", reason: "parse_error", detail: "Provider stream did not confirm a complete text response" });
  });

  it.each(["tool_calls", "function_call", "unknown-private-provider-value"])("rejects non-text terminal reason %s", async (finishReason) => {
    const diagnostics = vi.fn();
    const { caller } = setup([event({ content: "{}" }, finishReason)], { onDiagnostics: diagnostics });
    expect(await caller.call(request)).toMatchObject({ kind: "skipped", reason: "parse_error" });
    expect(diagnostics.mock.calls[0][0].finishReason).toBe(finishReason.startsWith("unknown") ? "unknown" : finishReason);
  });

  it("rejects malformed final event data instead of accepting preceding partial content", async () => {
    const { caller } = setup([event({ content: "{}" }), 'data: {"choices":']);
    expect(await caller.call(request)).toMatchObject({ kind: "skipped", reason: "parse_error" });
  });

  it("still rejects empty or reasoning-only responses", async () => {
    const diagnostics = vi.fn();
    const { caller } = setup([event({ reasoning_content: "private reasoning" }, "stop")], { onDiagnostics: diagnostics });
    expect(await caller.call(request)).toMatchObject({ kind: "skipped", reason: "parse_error", detail: "No text content in response" });
    expect(diagnostics.mock.calls[0][0]).toMatchObject({ contentChars: 0, reasoningChars: 17 });
  });
});

describe("private-safe structured-call diagnostics", () => {
  it("reports counts and final usage without retaining reasoning, source text, or arbitrary usage fields", async () => {
    const diagnostics: StructuredCallDiagnostics[] = [];
    const content = '{"answer":"private generated answer"}';
    const reasoning = "private reasoning that must never be logged";
    const usage = {
      prompt_tokens: 11, completion_tokens: 22, total_tokens: 33,
      completion_tokens_details: { reasoning_tokens: 17, private_extra: reasoning },
      prompt_tokens_details: { cached_tokens: 4 },
      private_extra: request.userPrompt,
    };
    const { caller } = setup([
      event({ reasoning_content: reasoning }), event({ content }, "stop"),
      `data: ${JSON.stringify({ choices: [], usage })}`,
    ], { purpose: "analysis", onDiagnostics: (value) => diagnostics.push(value) });
    expect(await caller.call(request)).toEqual({ kind: "ok", text: content });
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).toEqual({
      provider: "zai", requestedMaxTokens: 16000, effectiveMaxTokens: 32768, thinking: "disabled",
      finishReason: "stop", outcome: "ok", contentChars: content.length, reasoningChars: reasoning.length,
      usage: { promptTokens: 11, completionTokens: 22, totalTokens: 33, reasoningTokens: 17, cachedPromptTokens: 4 },
    });
    const serialized = JSON.stringify(diagnostics);
    for (const privateValue of [reasoning, content, request.userPrompt, request.system, "private-api-key"]) expect(serialized).not.toContain(privateValue);
  });

  it("discards invalid usage metrics and does not infer missing usage as zero", async () => {
    const diagnostics = vi.fn();
    const { caller } = setup([event({ content: "{}" }, "stop"), 'data: {"usage":{"prompt_tokens":"private","completion_tokens":-1,"total_tokens":1.5}}'], { onDiagnostics: diagnostics });
    await caller.call(request);
    expect(diagnostics.mock.calls[0][0].usage).toEqual({});
  });

  it("does not let a diagnostics callback failure change the provider result", async () => {
    const { caller } = setup([event({ content: "{}" }, "stop")], { onDiagnostics: () => { throw new Error("telemetry failed"); } });
    expect(await caller.call(request)).toEqual({ kind: "ok", text: "{}" });
  });

  it.each([
    { chunks: [event({ refusal: "private refusal payload" }, "stop")], reason: "refusal" },
    { chunks: [event({}, "content_filter")], reason: "refusal" },
    { chunks: ['data: {"error":{"message":"private provider payload"}}'], reason: "parse_error" },
  ])("redacts provider failure payloads and reports one skipped diagnostic", async ({ chunks, reason }) => {
    const diagnostics = vi.fn();
    const { caller } = setup(chunks, { onDiagnostics: diagnostics });
    const result = await caller.call(request);
    expect(result).toMatchObject({ kind: "skipped", reason });
    expect(JSON.stringify(result)).not.toContain("private");
    expect(diagnostics).toHaveBeenCalledTimes(1);
    expect(diagnostics.mock.calls[0][0]).toMatchObject({ outcome: "skipped", skipReason: reason });
  });

  it("reports HTTP and fetch failures without returning private upstream error text", async () => {
    const diagnostics = vi.fn();
    const { caller, fetchMock } = setup([], { onDiagnostics: diagnostics });
    fetchMock.mockResolvedValueOnce(new Response("private key and source echoed", { status: 429 }));
    expect(await caller.call(request)).toEqual({ kind: "skipped", reason: "parse_error", detail: "Provider returned HTTP 429" });
    fetchMock.mockRejectedValueOnce(new Error("private upstream key"));
    const failed = await caller.call(request);
    expect(failed).toMatchObject({ kind: "skipped", reason: "parse_error" });
    expect(JSON.stringify(failed)).not.toContain("private");
    expect(diagnostics).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("rejects read failures and never includes the transport error payload", async () => {
    const diagnostics = vi.fn();
    const { caller, fetchMock } = setup([], { onDiagnostics: diagnostics });
    fetchMock.mockResolvedValueOnce(new Response(new ReadableStream({ start(controller) { controller.error(new Error("private transport details")); } })));
    const result = await caller.call(request);
    expect(result).toMatchObject({ kind: "skipped", reason: "parse_error" });
    expect(JSON.stringify(result)).not.toContain("private");
    expect(diagnostics).toHaveBeenCalledTimes(1);
  });
});
