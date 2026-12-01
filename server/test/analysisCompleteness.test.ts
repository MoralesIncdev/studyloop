import { afterEach, describe, expect, it, vi } from "vitest";
import { AnalysisCompletenessSchema, AnalysisSchema, FakeAnalysisClient, LLMAnalysisClient, runAnalysisJobV3, type AnalysisLLMClientV3, type ChunkPearlItemLoss } from "../src/lib/analysis.js";

const segments = [{ start: 0, end: 5, text: "First teaching point." }, { start: 500, end: 510, text: "A later teaching point." }];
afterEach(() => { vi.restoreAllMocks(); });

describe("persisted chunk completeness", () => {
  const loss = { kind: "pearl" as const, reason: "schema_validation" as const, count: 2 };

  it("records item-only loss as partial with host-owned windows and preserves it through parsing", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const fake = new FakeAnalysisClient();
    const client: AnalysisLLMClientV3 = {
      runRouter: fake.runRouter.bind(fake), runMergeV3: fake.runMergeV3.bind(fake),
      runChunkV3: async (chunk, domain, model, slide) => ({
        ...await fake.runChunkV3(chunk, domain, model, slide), itemLosses: [loss],
      }),
    };
    // Empty transcript windows have no chunk index; index 0 is not time 0.
    const analysis = await runAnalysisJobV3({ segments: [{ start: 900, end: 910, text: "A later teaching point." }], model: "fixture", client, source: "stub" });
    const saved = AnalysisSchema.parse(JSON.parse(JSON.stringify(analysis)));
    expect(saved.completeness).toEqual({ status: "partial", plannedChunks: 1, successfulChunks: 1, skippedChunks: [],
      itemLosses: [{ ...loss, index: 0, startSec: 840, endSec: 910 }],
    });
  });

  it("combines skipped chunks and item losses without counting the partial chunk twice", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const fake = new FakeAnalysisClient();
    const client: AnalysisLLMClientV3 = {
      runRouter: fake.runRouter.bind(fake), runMergeV3: fake.runMergeV3.bind(fake),
      runChunkV3: async (chunk, domain, model, slide) => chunk.index === 0
        ? { kind: "skipped", reason: "refusal", detail: "PRIVATE" }
        : { ...await fake.runChunkV3(chunk, domain, model, slide), itemLosses: [loss] },
    };
    const analysis = await runAnalysisJobV3({ segments, model: "fixture", client, source: "stub" });
    expect(AnalysisSchema.parse(analysis).completeness).toEqual({ status: "partial", plannedChunks: 2, successfulChunks: 1,
      skippedChunks: [{ index: 0, startSec: 0, endSec: 480, reason: "refusal" }],
      itemLosses: [{ ...loss, index: 1, startSec: 420, endSec: 510 }],
    });
    expect(JSON.stringify(analysis)).not.toContain("PRIVATE");
  });

  it.each([
    { itemLosses: [{ ...loss, count: 0 }] }, { itemLosses: [{ ...loss, count: -1 }] },
    { itemLosses: [{ ...loss, count: 1.5 }] }, { itemLosses: [loss, loss] },
    { itemLosses: [{ ...loss, index: 9, startSec: 0, endSec: 999 }] },
  ])("rejects injected invalid counts or client-supplied windows %#", async ({ itemLosses }) => {
    const fake = new FakeAnalysisClient();
    const client: AnalysisLLMClientV3 = {
      runRouter: fake.runRouter.bind(fake), runMergeV3: fake.runMergeV3.bind(fake),
      runChunkV3: async (chunk, domain, model, slide) => ({
        ...await fake.runChunkV3(chunk, domain, model, slide), itemLosses: itemLosses as ChunkPearlItemLoss[],
      }),
    };
    await expect(runAnalysisJobV3({ segments, model: "fixture", client })).rejects.toThrow("Invalid chunk item-loss metadata");
  });

  it("runs the native units-only partial result through synthesis and final evidence checks within the original call bound", async () => {
    const source = [{ start: 10, end: 15, text: "Rest the wet surface." }];
    const responses = [
      { domain: "generic", noneFit: false, subject: "" },
      { pearls: [{ segmentId: 0, quote: source[0].text, label: "Rest", importance: 2, unitLabel: "Rest", enrichment: false }],
        units: [{ type: "PROCEDURE", label: "Rest", summary: source[0].text, body: source[0].text, anchors: [{ t: 10, quote: source[0].text }], confidence: 1 }], edges: [] },
      { selections: [], themes: [] },
    ];
    let calls = 0;
    const call = vi.fn(async () => ({ kind: "ok" as const, text: JSON.stringify(responses[calls++]) }));
    const analysis = await runAnalysisJobV3({ segments: source, model: "fixture", client: new LLMAnalysisClient({ call }) });
    expect(call).toHaveBeenCalledTimes(3);
    expect(analysis.units).toHaveLength(1);
    expect(analysis.pearls).toEqual([]);
    expect(AnalysisSchema.parse(analysis).completeness).toEqual({ status: "partial", plannedChunks: 1, successfulChunks: 1, skippedChunks: [],
      itemLosses: [{ kind: "pearl", reason: "schema_validation", count: 1, index: 0, startSec: 0, endSec: 15 }],
    });
  });

  it("fails before synthesis when rejection leaves no units or pearls", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const responses = [
      { domain: "generic", noneFit: false, subject: "" },
      { pearls: [{ segmentId: 0, quote: "First teaching point.", label: "Missing insight" }], units: [], edges: [] },
    ];
    let calls = 0;
    const call = vi.fn(async () => ({ kind: "ok" as const, text: JSON.stringify(responses[calls++]) }));
    await expect(runAnalysisJobV3({ segments: [segments[0]], model: "fixture", client: new LLMAnalysisClient({ call }) }))
      .rejects.toThrow("All 1 transcript chunk(s) were skipped");
    expect(call).toHaveBeenCalledTimes(2);
  });

  it("records skipped windows without provider detail and survives the persisted-analysis parser", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const fake = new FakeAnalysisClient();
    const client: AnalysisLLMClientV3 = {
      runRouter: fake.runRouter.bind(fake), runMergeV3: fake.runMergeV3.bind(fake),
      runChunkV3: async (chunk, domain, model, slide) => chunk.startSec === 0
        ? { kind: "skipped", reason: "max_tokens", detail: "PRIVATE PROVIDER DETAIL" }
        : fake.runChunkV3(chunk, domain, model, slide),
    };
    const analysis = await runAnalysisJobV3({ segments, model: "fixture", client, source: "stub" });
    const saved = AnalysisSchema.parse(JSON.parse(JSON.stringify(analysis)));
    expect(saved.completeness).toEqual({ status: "partial", plannedChunks: 2, successfulChunks: 1, skippedChunks: [{ index: 0, startSec: 0, endSec: 480, reason: "max_tokens" }] });
    expect(JSON.stringify(saved)).not.toContain("PRIVATE PROVIDER DETAIL");
    expect(saved.units?.length).toBeGreaterThan(0);
  });

  it("records all processed chunks and leaves legacy files unknown", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const analysis = await runAnalysisJobV3({ segments, model: "fixture", client: new FakeAnalysisClient(), source: "stub" });
    expect(analysis.completeness).toEqual({ status: "complete", plannedChunks: 2, successfulChunks: 2, skippedChunks: [] });
    const { completeness, ...legacy } = analysis;
    expect(AnalysisSchema.parse(legacy).completeness).toBeUndefined();
  });

  it.each([
    { status: "complete", plannedChunks: 2, successfulChunks: 1, skippedChunks: [{ index: 0, startSec: 0, endSec: 480, reason: "max_tokens" }] },
    { status: "partial", plannedChunks: 2, successfulChunks: 1, skippedChunks: [] },
    { status: "partial", plannedChunks: 2, successfulChunks: 1, skippedChunks: [{ index: 2, startSec: 0, endSec: 480, reason: "max_tokens" }] },
    { status: "partial", plannedChunks: 3, successfulChunks: 1, skippedChunks: [{ index: 0, startSec: 0, endSec: 480, reason: "max_tokens" }, { index: 0, startSec: 0, endSec: 480, reason: "refusal" }] },
    { status: "partial", plannedChunks: 2, successfulChunks: 1, skippedChunks: [{ index: 0, startSec: 480, endSec: 0, reason: "parse_error" }] },
  ])("rejects contradictory completeness metadata %#", (value) => {
    expect(AnalysisCompletenessSchema.safeParse(value).success).toBe(false);
  });

  const itemOnlyPartial = { status: "partial", plannedChunks: 1, successfulChunks: 1, skippedChunks: [],
    itemLosses: [{ kind: "pearl", reason: "schema_validation", count: 2, index: 0, startSec: 0, endSec: 5 }],
  };
  it.each([
    { ...itemOnlyPartial, status: "complete" },
    { ...itemOnlyPartial, itemLosses: [] },
    { ...itemOnlyPartial, itemLosses: [{ ...itemOnlyPartial.itemLosses[0], count: 0 }] },
    { ...itemOnlyPartial, itemLosses: [{ ...itemOnlyPartial.itemLosses[0], index: 1 }] },
    { ...itemOnlyPartial, itemLosses: [{ ...itemOnlyPartial.itemLosses[0], startSec: 5, endSec: 5 }] },
    { ...itemOnlyPartial, itemLosses: [...itemOnlyPartial.itemLosses, ...itemOnlyPartial.itemLosses] },
    { ...itemOnlyPartial, itemLosses: [...itemOnlyPartial.itemLosses, { ...itemOnlyPartial.itemLosses[0], reason: "invalid_evidence", endSec: 10 }] },
    { ...itemOnlyPartial, plannedChunks: 2, skippedChunks: [{ index: 0, startSec: 0, endSec: 5, reason: "refusal" }] },
  ])("rejects contradictory item-loss metadata %#", value => {
    expect(AnalysisCompletenessSchema.safeParse(value).success).toBe(false);
  });
});
