import { afterEach, describe, expect, it, vi } from "vitest";
import { AnalysisCompletenessSchema, AnalysisSchema, FakeAnalysisClient, runAnalysisJobV3, type AnalysisLLMClientV3 } from "../src/lib/analysis.js";

const segments = [{ start: 0, end: 5, text: "First teaching point." }, { start: 500, end: 510, text: "A later teaching point." }];
afterEach(() => { vi.restoreAllMocks(); });

describe("persisted chunk completeness", () => {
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
});
