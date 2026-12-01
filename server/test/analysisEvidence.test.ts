import { describe, expect, it } from "vitest";
import type { Analysis, AnalysisUnit } from "../src/lib/analysis.js";
import { AnalysisEvidenceError, assertAnalysisEvidence } from "../src/lib/analysisEvidence.js";

const segments = [
  { start: 3.125, end: 8, text: "Usually use the blue tray. Only continue when it is cool." },
  { start: 42.75, end: 48, text: "A different example uses the red tray." },
];
const unit = (): AnalysisUnit => ({
  id: "tray", type: "CLAIM", label: "Tray", summary: "Usually use the blue tray.", body: "Usually use the blue tray.",
  anchors: [{ t: 3.125, quote: "Usually use the blue tray." }], confidence: 0.9, threshold: false,
});
function result(): Analysis {
  return {
    generatedAt: "2026-01-01T00:00:00Z", model: "fixture", version: 3, source: "model",
    units: [unit()], edges: [], concepts: [], themes: [],
    pearls: [{ t: 3.125, label: "Usually blue", insight: "Usually use the blue tray.", importance: 2,
      sourceAnchor: { segmentId: 0, quote: "Usually use the blue tray." } }],
  };
}

describe("final analysis evidence gate", () => {
  it("accepts exact source anchors with fractional timestamps without changing output", () => {
    const analysis = result();
    const before = JSON.stringify(analysis);
    expect(() => assertAnalysisEvidence(analysis, segments)).not.toThrow();
    expect(JSON.stringify(analysis)).toBe(before);
  });

  it("rejects stitched quotations even when their first span and corrected time exist", () => {
    const analysis = result();
    analysis.units![0].anchors[0].quote = "Usually use the blue tray...A different example uses the red tray.";
    expect(() => assertAnalysisEvidence(analysis, segments)).toThrow("quoteNotFound=1");
  });

  it("rejects an invented edge quotation with a count-only error", () => {
    const analysis = result();
    analysis.edges = [{ source: "tray", target: "other", type: "REQUIRES", quote: "PRIVATE invented requirement", confidence: 1 }];
    try { assertAnalysisEvidence(analysis, segments); throw Error("Expected rejection"); } catch (error) {
      expect(error).toBeInstanceOf(AnalysisEvidenceError);
      expect((error as Error).message).toBe("Analysis evidence check failed: quoteNotFound=1");
      expect((error as Error).message).not.toContain("PRIVATE");
    }
  });

  it.each([undefined, "transcript", "both"] as const)("rejects unanchored %s teaching instead of a vacuous quote pass", (evidence) => {
    const analysis = result();
    analysis.units![0] = { ...unit(), evidence, anchors: [] };
    expect(() => assertAnalysisEvidence(analysis, segments)).toThrow("unanchoredTranscriptUnits=1");
  });

  it("allows slide-only units without fabricating timed transcript evidence", () => {
    const analysis = result();
    analysis.units![0] = { ...unit(), evidence: "slides", anchors: [] };
    expect(() => assertAnalysisEvidence(analysis, segments)).not.toThrow();
  });

  it.each([
    { t: 4, sourceAnchor: { segmentId: 0, quote: "Usually use the blue tray." } },
    { t: 42.75, sourceAnchor: { segmentId: 1, quote: "Usually use the blue tray." } },
    { t: 3.125, sourceAnchor: { segmentId: 99, quote: "Usually use the blue tray." } },
    { t: 3.125, sourceAnchor: { segmentId: 0, quote: " " } },
  ])("rejects changed, cross-segment or missing pearl provenance %#", (patch) => {
    const analysis = result();
    Object.assign(analysis.pearls[0], patch);
    expect(() => assertAnalysisEvidence(analysis, segments)).toThrow("invalidSourceAnchors=1");
  });

  it("retains legacy in-range pearl compatibility", () => {
    const analysis = result();
    delete analysis.pearls[0].sourceAnchor;
    analysis.pearls[0].t = 40;
    expect(() => assertAnalysisEvidence(analysis, segments)).not.toThrow();
  });

  it("rejects two pearls that would collide in time-keyed review identity", () => {
    const analysis = result();
    analysis.pearls.push({ ...analysis.pearls[0], label: "Cool condition", insight: "Only continue when it is cool.",
      sourceAnchor: { segmentId: 0, quote: "Only continue when it is cool." } });
    expect(() => assertAnalysisEvidence(analysis, segments)).toThrow("duplicatePearlTimes=1");
    expect(analysis.pearls).toHaveLength(2);
    expect(analysis.pearls.map((pearl) => pearl.t)).toEqual([3.125, 3.125]);
  });

  it.each([999, -1, Number.NaN])("rejects invalid member navigation time %s", (anchorSec) => {
    const analysis = result();
    analysis.units![0] = { ...unit(), type: "CLUSTER", members: [
      { label: "Tray", body: "Usually use the blue tray.", anchorSec },
      { label: "Temperature", body: "Only continue when it is cool.", anchorSec: 3.125 },
    ] };
    expect(() => assertAnalysisEvidence(analysis, segments)).toThrow("invalidMemberTimes=1");
  });

  it("does not claim that a matching quote verifies a semantic interpretation", () => {
    const analysis = result();
    analysis.units![0].body = "This always requires a blue tray, regardless of temperature.";
    // The deliberately unsupported interpretation requires semantic review.
    expect(() => assertAnalysisEvidence(analysis, segments)).not.toThrow();
  });
});
