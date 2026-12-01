import { describe, expect, it, vi } from "vitest";
import { LLMAnalysisClient } from "../src/lib/analysis.js";
import type { FailedVisibleResponse } from "../src/lib/analysisWire.js";
import type { StructuredLLMCaller, StructuredLLMRequest } from "../src/lib/providers.js";

const chunk = { index: 0, startSec: 0, endSec: 5, text: "[0:00] Synthetic input." };
function caller(text: string, requests: StructuredLLMRequest[] = []): StructuredLLMCaller {
  return { call: async (request) => { requests.push(request); return { kind: "ok", text }; } };
}

describe("structured analysis response diagnostics", () => {
  it("keeps parser detail private when capture is disabled", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const client = new LLMAnalysisClient(caller('{"pearls": "PRIVATE_UNESCAPED" broken'));
      expect(await client.runChunkV3(chunk, "generic", "fixture")).toEqual({ kind: "skipped", reason: "parse_error", detail: "Invalid JSON syntax" });
      expect(info).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();
    } finally { info.mockRestore(); warn.mockRestore(); }
  });

  it("captures the exact failed visible parser input only through the opted-in sink", async () => {
    const text = '{"pearls":[{"label":"PRIVATE quoted "word""}]}';
    const captured: FailedVisibleResponse[] = [];
    const client = new LLMAnalysisClient(caller(text), "", { onFailedVisibleResponse: async (failure) => { captured.push(failure); } });
    const outcome = await client.runChunkV3(chunk, "generic", "fixture");
    expect(outcome).toEqual({ kind: "skipped", reason: "parse_error", detail: "Invalid JSON syntax" });
    expect(captured).toHaveLength(1);
    expect(captured[0]).toMatchObject({ stage: "chunk", failureKind: "json_syntax", parserInputText: text, truncated: false });
    expect(JSON.stringify(outcome)).not.toContain("PRIVATE");
    expect(Object.keys(captured[0]).sort()).toEqual(["capturedChars", "failureKind", "originalChars", "parserInputText", "responseSha256", "schemaSha256", "stage", "truncated"]);
  });

  it("separates schema failures from JSON syntax without exposing invalid field values", async () => {
    const text = JSON.stringify({ pearls: "PRIVATE FIELD", units: [], edges: [] });
    const sink = vi.fn();
    const client = new LLMAnalysisClient(caller(text), "", { onFailedVisibleResponse: sink });
    const outcome = await client.runChunkV3(chunk, "physical_skill", "fixture");
    expect(outcome).toEqual({ kind: "skipped", reason: "parse_error", detail: "JSON response did not match the expected schema (1 issue(s))" });
    expect(sink).toHaveBeenCalledWith(expect.objectContaining({ failureKind: "schema_validation", parserInputText: text }));
    expect(JSON.stringify(outcome)).not.toContain("PRIVATE");
  });

  it("does not capture successful responses or retry after a failed sink", async () => {
    const sink = vi.fn(async () => { throw Error("Private sink failure"); });
    const validRequests: StructuredLLMRequest[] = [];
    const valid = new LLMAnalysisClient(caller('{"pearls":[],"units":[],"edges":[]}', validRequests), "", { onFailedVisibleResponse: sink });
    expect((await valid.runChunkV3(chunk, "generic", "fixture")).kind).toBe("ok");
    expect(sink).not.toHaveBeenCalled();
    const failedRequests: StructuredLLMRequest[] = [];
    const failed = new LLMAnalysisClient(caller("{", failedRequests), "", { onFailedVisibleResponse: sink });
    expect((await failed.runChunkV3(chunk, "generic", "fixture")).kind).toBe("skipped");
    expect(sink).toHaveBeenCalledTimes(1);
    expect(validRequests).toHaveLength(1);
    expect(failedRequests).toHaveLength(1);
  });

  it("records distinct router and synthesis stages", async () => {
    const events: FailedVisibleResponse[] = [];
    const client = new LLMAnalysisClient(caller("{"), "", { onFailedVisibleResponse: event => { events.push(event); } });
    await client.runRouter("Synthetic input.", "fixture");
    await client.runMergeV3([], "fixture");
    expect(events.map(event => event.stage)).toEqual(["router", "merge"]);
    expect(events[0].schemaSha256).not.toBe(events[1].schemaSha256);
  });

  it("retains provider truncation rejection without treating it as parseable visible output", async () => {
    const sink = vi.fn();
    const client = new LLMAnalysisClient({ call: async () => ({ kind: "skipped", reason: "max_tokens", detail: "Output limit" }) }, "", { onFailedVisibleResponse: sink });
    expect(await client.runChunkV3(chunk, "generic", "fixture")).toEqual({ kind: "skipped", reason: "max_tokens", detail: "Output limit" });
    expect(sink).not.toHaveBeenCalled();
  });

  it("requests only the active lens overlay fields through the production client", async () => {
    const requests: StructuredLLMRequest[] = [];
    const client = new LLMAnalysisClient(caller('{"pearls":[],"units":[],"edges":[]}', requests));
    await client.runChunkV3(chunk, "physical_skill", "fixture");
    await client.runChunkV3(chunk, "clinical", "fixture");
    await client.runChunkV3(chunk, "generic", "fixture");
    const overlays = requests.map(request => (request.jsonSchema as any).properties.units.items.properties.overlay);
    expect(Object.keys(overlays[0].properties)).toEqual(["triggers", "failureModes", "drillPairing"]);
    expect(Object.keys(overlays[1].properties)).toEqual(["drugClass", "genericName", "brandName", "route", "normalRange", "nclexCategory"]);
    expect(overlays[2].properties).toEqual({});
    expect(overlays[0].properties.triggers).toEqual({ type: "array", items: { type: "string" } });
  });
});
