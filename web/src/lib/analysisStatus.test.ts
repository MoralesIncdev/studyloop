import { describe, expect, it } from "vitest";
import { partialAnalysisDetails } from "./analysisStatus";
import type { Analysis } from "./types";

const loss = { index: 0, startSec: 0, endSec: 480, kind: "pearl" as const, reason: "schema_validation" as const, count: 2 };
describe("partial analysis notices", () => {
  it.each<Analysis["completeness"]>([undefined, { status: "complete", plannedChunks: 1, successfulChunks: 1, skippedChunks: [] }])("does not add a partial notice to complete or legacy data", completeness => {
    expect(partialAnalysisDetails(completeness)).toBeNull();
  });
  it("distinguishes omitted insights from unprocessed sections", () => {
    expect(partialAnalysisDetails({ status: "partial", plannedChunks: 1, successfulChunks: 1, skippedChunks: [], itemLosses: [loss] }))
      .toBe("1 section processed. 2 proposed insights were omitted because validation failed.");
  });
  it("reports both kinds of loss without counting insights as sections", () => {
    expect(partialAnalysisDetails({ status: "partial", plannedChunks: 2, successfulChunks: 1, skippedChunks: [{ index: 1, startSec: 420, endSec: 900, reason: "max_tokens" }], itemLosses: [loss, { ...loss, reason: "invalid_evidence", count: 1 }] }))
      .toBe("1 of 2 sections processed. 3 proposed insights were omitted because validation failed.");
  });
  it("retains the legacy skipped-section notice", () => {
    expect(partialAnalysisDetails({ status: "partial", plannedChunks: 2, successfulChunks: 1, skippedChunks: [{ index: 1, startSec: 420, endSec: 900, reason: "parse_error" }] }))
      .toBe("1 of 2 sections processed.");
  });
});
