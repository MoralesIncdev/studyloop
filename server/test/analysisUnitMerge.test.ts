import { describe, expect, it } from "vitest";
import type { ChunkV3Result } from "../src/lib/analysis.js";
import { AnalysisUnitMergeError, mergeAnalysisChunks, type AnalysisChunkResult, type AnalysisUnitMergeFailure } from "../src/lib/analysisUnitMerge.js";
import type { TranscriptSegment } from "../src/lib/transcripts.js";

type RawUnit = ChunkV3Result["units"][number];
type RawPearl = ChunkV3Result["pearls"][number];
const segments: TranscriptSegment[] = [
  { start: 10, end: 20, text: "For a waxed tray, a brief rest may help. Then lift the tray." },
  { start: 100, end: 110, text: "For a bare tray, do not rest the mixture. Pour immediately." },
];
const unit = (overrides: Partial<RawUnit> = {}): RawUnit => ({
  type: "CLAIM", label: "Rest the mixture", summary: "For a waxed tray, a brief rest may help.",
  body: "The rest is optional for a waxed tray.", anchors: [{ t: 10, quote: "a brief rest may help" }], confidence: 0.8,
  ...overrides,
});
const pearl = (overrides: Partial<RawPearl> = {}): RawPearl => ({
  t: 10, label: "Optional rest", insight: "For a waxed tray, a brief rest may help.", importance: 2,
  unitLabel: "Rest the mixture", enrichment: true, ...overrides,
});
const batch = (result: Partial<ChunkV3Result>, startSec = 0, endSec = 50): AnalysisChunkResult => ({
  chunk: { index: startSec === 0 ? 0 : 1, startSec, endSec, text: "Prompt text is not the verification source." },
  result: { units: [], edges: [], pearls: [], ...result },
});

function expectFailure(chunks: AnalysisChunkResult[], code: AnalysisUnitMergeFailure): AnalysisUnitMergeError {
  try {
    mergeAnalysisChunks(chunks, segments);
  } catch (error) {
    expect(error).toBeInstanceOf(AnalysisUnitMergeError);
    const failure = error as AnalysisUnitMergeError;
    expect(failure.code).toBe("invalid_chunk_provenance");
    expect(failure.counts[code]).toBe(1);
    return failure;
  }
  throw new Error("Expected a provenance failure");
}

describe("coherent claim merging", () => {
  it("preserves same-label conditional and negative variants without splicing longer fields", () => {
    const optional = unit({ summary: "For waxed trays, rest may help.", body: "Optional for a waxed tray; this longer explanation does not apply to a bare tray." });
    const negative = unit({ summary: "For bare trays, do not rest the mixture; pour it without waiting.", body: "Do not rest a bare tray.", anchors: [{ t: 100, quote: "do not rest the mixture" }], overlay: { failureModes: ["Waiting with a bare tray"] } });
    const result = mergeAnalysisChunks([batch({ units: [optional] }), batch({ units: [negative] }, 90, 120)], segments);
    expect(result.units).toHaveLength(2);
    expect(result.units.map(({ summary, body, overlay }) => ({ summary, body, overlay }))).toEqual([
      { summary: optional.summary, body: optional.body, overlay: undefined },
      { summary: negative.summary, body: negative.body, overlay: negative.overlay },
    ]);
    expect(new Set(result.units.map(({ id }) => id)).size).toBe(2);
  });

  it("never collapses subset-label variants merely because they share an anchor", () => {
    const result = mergeAnalysisChunks([batch({ units: [unit(), unit({ label: "Rest the mixture in warm rooms", body: "Only in a warm room." })] })], segments);
    expect(result.units).toHaveLength(2);
  });

  it("unions complete anchors only for identical payloads and preserves distinct quotes at one time", () => {
    const one = unit({ anchors: [{ t: 10, quote: "a brief rest may help" }], confidence: 0.6 });
    const two = unit({ anchors: [{ t: 10, quote: "For a waxed tray" }, { t: 10, quote: "a brief rest may help" }], confidence: 1 });
    const result = mergeAnalysisChunks([batch({ units: [one] }), batch({ units: [two] })], segments);
    expect(result.units).toHaveLength(1);
    expect(result.units[0].anchors).toEqual([{ t: 10, quote: "For a waxed tray" }, { t: 10, quote: "a brief rest may help" }]);
    expect(result.units[0].confidence).toBe(0.8);
  });

  it("uses stable identities and ordering across input order and additional variants", () => {
    const first = batch({ units: [unit()] });
    const second = batch({ units: [unit({ body: "For bare trays, do not rest.", anchors: [{ t: 100, quote: "do not rest the mixture" }] })] }, 90, 120);
    expect(mergeAnalysisChunks([first, second], segments)).toEqual(mergeAnalysisChunks([second, first], segments));
    expect(mergeAnalysisChunks([first], segments).units[0].id).toBe(mergeAnalysisChunks([second, first], segments).units[0].id);
  });

  it("includes overlays, evidence, enrichment and member conditions in variant identity", () => {
    const base = unit({ type: "CLUSTER", members: [{ label: "Warm", body: "May help when warm." }, { label: "Cool", body: "Not established when cool." }] });
    const variants = [base, { ...base, overlay: { triggers: ["Only for waxed trays"] } }, { ...base, evidence: "slides" as const }, { ...base, enrichment: true },
      { ...base, members: [{ label: "Warm", body: "Always helps when warm." }, base.members![1]] }];
    const result = mergeAnalysisChunks(variants.map((item) => batch({ units: [item] })), segments);
    expect(result.units).toHaveLength(5);
    expect(new Set(result.units.map(({ id }) => id)).size).toBe(5);
  });

  it("preserves distinct same-label cluster members without the legacy first-label-wins cleanup", () => {
    const members = [{ label: "Rest", body: "Optional for waxed trays." }, { label: "Rest", body: "Do not rest bare trays." }];
    expect(mergeAnalysisChunks([batch({ units: [unit({ type: "CLUSTER", members })] })], segments).units[0].members).toEqual(members);
  });

  it("allows slide-only empty anchors and removes the non-cluster wire members sentinel", () => {
    const result = mergeAnalysisChunks([batch({ units: [unit({ evidence: "slides", anchors: [], members: [] })] })], segments);
    expect(result.units[0]).toMatchObject({ evidence: "slides", anchors: [] });
    expect(result.units[0].members).toBeUndefined();
  });

  it("reports invalid cluster shape without silently demoting or cascading link errors", () => {
    const failure = expectFailure([batch({ units: [unit({ type: "CLUSTER", members: [{ label: "Only one", body: "One fact." }] })], pearls: [pearl()] })], "invalid_unit");
    expect(failure.counts).toEqual({ invalid_unit: 1 });
  });
});

describe("chunk-local link and quotation provenance", () => {
  const lift = unit({ label: "Lift", summary: "Lift the tray.", body: "Lift the tray." });
  const edge = { sourceLabel: "Rest the mixture", targetLabel: "Lift", type: "PROCEDURE_STEP" as const, quote: "Then lift the tray.", confidence: 0.8 };

  it("links each same-label variant within its originating chunk and preserves every pearl field", () => {
    const first = batch({ units: [unit(), lift], edges: [edge], pearls: [pearl()] });
    const secondPearl = pearl({ t: 100, insight: "For bare trays, do not rest.", enrichment: false });
    const second = batch({ units: [unit({ body: secondPearl.insight, anchors: [{ t: 100, quote: "do not rest the mixture" }] })], pearls: [secondPearl] }, 90, 120);
    const result = mergeAnalysisChunks([first, second], segments);
    const firstUnit = result.units.find((item) => item.body === unit().body)!;
    const secondUnit = result.units.find((item) => item.body === secondPearl.insight)!;
    expect(result.edges[0].source).toBe(firstUnit.id);
    expect(result.pearls).toEqual([{ ...pearl(), unitLabel: firstUnit.id }, { ...secondPearl, unitLabel: secondUnit.id }]);
  });

  it("does not merge pearls by their shared label or manufacture a link for the empty sentinel", () => {
    const originals = [pearl({ unitLabel: "" }), pearl({ unitLabel: "", insight: "A different conditional claim." })];
    expect(mergeAnalysisChunks([batch({ pearls: originals })], segments).pearls).toHaveLength(2);
    expect(mergeAnalysisChunks([batch({ pearls: originals })], segments).pearls.every((item) => item.unitLabel === "")).toBe(true);
  });

  it("preserves source-anchor provenance exactly through local link resolution", () => {
    const original = { ...pearl(), sourceAnchor: { segmentId: 0, quote: "a brief rest may help" } };
    const result = mergeAnalysisChunks([batch({ units: [unit()], pearls: [original] })], segments);
    expect(result.pearls[0]).toEqual({ ...original, unitLabel: result.units[0].id });
    expect(result.pearls[0]).not.toBe(original);
  });

  it("rejects an endpoint present globally but absent from its own chunk", () => {
    expectFailure([batch({ units: [unit()], edges: [edge] }), batch({ units: [lift] }, 90, 120)], "edge_missing_endpoint");
  });

  it("requires exact labels, never a fingerprint-equivalent guessed endpoint", () => {
    expectFailure([batch({ units: [unit(), lift], edges: [{ ...edge, targetLabel: "lift!" }] })], "edge_missing_endpoint");
  });

  it("rejects ambiguous edge and pearl references even when duplicate labels have valid payloads", () => {
    const failure = expectFailure([batch({ units: [unit(), unit({ body: "A different condition." }), lift], edges: [edge], pearls: [pearl()] })], "edge_ambiguous_endpoint");
    expect(failure.counts).toEqual({ edge_ambiguous_endpoint: 1, pearl_ambiguous_unit: 1 });
  });

  it("rejects a nonempty unknown pearl link instead of quietly making it unlinked", () => {
    expectFailure([batch({ units: [unit()], pearls: [pearl({ unitLabel: "PRIVATE MISSING LABEL" })] })], "pearl_missing_unit");
  });

  it("rejects self-relations", () => {
    expectFailure([batch({ units: [unit()], edges: [{ ...edge, targetLabel: "Rest the mixture" }] })], "edge_self_reference");
  });

  it("rejects a quotation that occurs only outside this chunk", () => {
    expectFailure([batch({ units: [unit(), lift], edges: [{ ...edge, quote: "Pour immediately." }] })], "edge_quote_not_found");
  });

  it("rejects altered or stitched quotations without rewriting them", () => {
    for (const quote of ["Then lifted the tray.", "a brief rest ... lift the tray.", ""]) {
      expectFailure([batch({ units: [unit(), lift], edges: [{ ...edge, quote }] })], "edge_quote_not_found");
    }
  });

  it("allows the oracle's case/whitespace normalization and overlapping boundary segments", () => {
    const result = mergeAnalysisChunks([batch({ units: [unit(), lift], edges: [{ ...edge, quote: "then  LIFT the tray." }] }, 15, 25)], segments);
    expect(result.edges[0].quote).toBe("then  LIFT the tray.");
  });

  it("preserves distinct evidence quotations instead of choosing the longest", () => {
    const result = mergeAnalysisChunks([batch({ units: [unit(), lift], edges: [edge, { ...edge, quote: "a brief rest may help" }] })], segments);
    expect(result.edges.map((item) => item.quote).sort()).toEqual(["Then lift the tray.", "a brief rest may help"].sort());
  });

  it("does not claim that quote occurrence proves relation entailment", () => {
    const result = mergeAnalysisChunks([batch({ units: [unit(), lift], edges: [{ ...edge, type: "REQUIRES" }] })], segments);
    expect(result.edges[0].type).toBe("REQUIRES"); // This module checks provenance, not the truth of this prerequisite.
    expect(result.edges[0]).not.toHaveProperty("verified");
  });

  it("leaves inputs unchanged on success/failure and exposes only allowlisted reason counts", () => {
    const chunks = [batch({ units: [unit(), lift], edges: [edge], pearls: [pearl()] })];
    const original = structuredClone(chunks);
    const output = mergeAnalysisChunks(chunks, segments);
    output.pearls[0].insight = "Caller mutation";
    output.units[0].anchors.push({ t: 1, quote: "Caller mutation" });
    expect(chunks).toEqual(original);
    const bad = [batch({ units: [unit(), lift], edges: [{ ...edge, quote: "PRIVATE SOURCE QUOTE" }] })];
    const beforeFailure = structuredClone(bad);
    const failure = expectFailure(bad, "edge_quote_not_found");
    expect(bad).toEqual(beforeFailure);
    expect(failure.message).not.toContain("PRIVATE");
    expect(JSON.stringify(failure)).not.toContain("PRIVATE");
  });
});
