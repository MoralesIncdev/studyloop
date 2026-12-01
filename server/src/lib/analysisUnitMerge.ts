import crypto from "node:crypto";
import {
  AnalysisUnitSchema,
  fingerprintLabel,
  type AnalysisEdge,
  type AnalysisUnit,
  type ChunkV3Result,
  type TranscriptChunk,
} from "./analysis.js";
import { buildCaptionIndex, findQuoteOccurrences } from "./anchorVerify.js";
import type { TranscriptSegment } from "./transcripts.js";

export interface AnalysisChunkResult {
  chunk: TranscriptChunk;
  result: ChunkV3Result;
}

export interface MergedAnalysisChunks {
  units: AnalysisUnit[];
  edges: AnalysisEdge[];
  /** Nonempty unitLabel values are resolved stable unit IDs, not raw labels. */
  pearls: ChunkV3Result["pearls"];
}

export type AnalysisUnitMergeFailure =
  | "invalid_unit"
  | "edge_missing_endpoint"
  | "edge_ambiguous_endpoint"
  | "edge_self_reference"
  | "edge_quote_not_found"
  | "pearl_missing_unit"
  | "pearl_ambiguous_unit";

/** Only allowlisted reason counts escape: never include model labels or quotes. */
export class AnalysisUnitMergeError extends Error {
  readonly code = "invalid_chunk_provenance";
  readonly counts: Readonly<Partial<Record<AnalysisUnitMergeFailure, number>>>;

  constructor(counts: Partial<Record<AnalysisUnitMergeFailure, number>>) {
    const ordered = Object.entries(counts).sort(([a], [b]) => compareText(a, b));
    super(`Analysis merge rejected invalid chunk provenance (${ordered.map(([code, count]) => `${code}=${count}`).join(", ")})`);
    this.name = "AnalysisUnitMergeError";
    this.counts = Object.freeze(Object.fromEntries(ordered));
  }
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Object insertion order is irrelevant; array order and all text remain exact. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value).filter(([, item]) => item !== undefined).sort(([a], [b]) => compareText(a, b));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function average(values: readonly number[]): number {
  // Stable even when callers supply overlapping chunks in a different order.
  return [...values].sort((a, b) => a - b).reduce((sum, value) => sum + value, 0) / values.length;
}

function firstAnchor(unit: AnalysisUnit): number {
  return unit.anchors.length ? Math.min(...unit.anchors.map((anchor) => anchor.t)) : Number.POSITIVE_INFINITY;
}

/**
 * Preserve coherent claims, including conditions in every display field.
 * Only byte-identical semantic/provenance payloads coalesce; anchors and
 * confidence may differ. This does not prove that either claim is true.
 * Unlike label/near-label merging, no field is selected from another variant.
 * Quotation checks establish local occurrence, never relationship entailment.
 */
export function mergeAnalysisChunks(
  chunks: readonly AnalysisChunkResult[],
  segments: readonly TranscriptSegment[],
): MergedAnalysisChunks {
  const counts: Partial<Record<AnalysisUnitMergeFailure, number>> = {};
  const reject = (code: AnalysisUnitMergeFailure) => { counts[code] = (counts[code] ?? 0) + 1; };
  const unitGroups = new Map<string, { unit: AnalysisUnit; anchors: Map<string, AnalysisUnit["anchors"][number]>; confidences: number[] }>();
  const edgeGroups = new Map<string, { edge: AnalysisEdge; confidences: number[] }>();
  const pearls: ChunkV3Result["pearls"] = [];

  for (const { chunk, result } of chunks) {
    const localIds = new Map<string, string[]>();
    let invalidUnit = false;
    for (const raw of result.units) {
      // Non-cluster wire objects carry members: []; it is absent in persisted
      // units. Preserve cluster members intact rather than label-deduping them.
      const parsed = AnalysisUnitSchema.safeParse({ ...raw, id: "pending", members: raw.type === "CLUSTER" ? raw.members : undefined });
      if (!parsed.success) {
        reject("invalid_unit");
        invalidUnit = true;
        continue;
      }
      const { id: _id, anchors, confidence, ...payload } = parsed.data;
      const key = canonicalJson(payload);
      const digest = crypto.createHash("sha256").update(key).digest("hex");
      const id = `${fingerprintLabel(payload.label) || "unit"}-${digest}`;
      const group = unitGroups.get(key) ?? { unit: { ...payload, id, anchors: [], confidence }, anchors: new Map<string, AnalysisUnit["anchors"][number]>(), confidences: [] as number[] };
      for (const anchor of anchors) group.anchors.set(canonicalJson(anchor), anchor);
      group.confidences.push(confidence);
      unitGroups.set(key, group);
      const matches = localIds.get(raw.label) ?? [];
      matches.push(id);
      localIds.set(raw.label, matches);
    }
    // Report malformed units without cascading missing-reference diagnoses.
    if (invalidUnit) continue;

    // Mirror chunkTranscript's overlap predicate exactly. Do not strip time
    // prefixes from prompt text or search the unrelated rest of the lesson.
    const index = buildCaptionIndex(segments.filter((segment) => segment.start < chunk.endSec && segment.end > chunk.startSec));
    for (const raw of result.edges) {
      const sources = localIds.get(raw.sourceLabel) ?? [];
      const targets = localIds.get(raw.targetLabel) ?? [];
      if (sources.length === 0 || targets.length === 0) {
        reject("edge_missing_endpoint");
        continue;
      }
      if (sources.length !== 1 || targets.length !== 1) {
        reject("edge_ambiguous_endpoint");
        continue;
      }
      if (sources[0] === targets[0]) {
        reject("edge_self_reference");
        continue;
      }
      if (findQuoteOccurrences(index, raw.quote).kind === "not-found") {
        reject("edge_quote_not_found");
        continue;
      }
      const payload = { source: sources[0], target: targets[0], type: raw.type, quote: raw.quote };
      const key = canonicalJson(payload);
      const group = edgeGroups.get(key) ?? { edge: { ...payload, confidence: raw.confidence }, confidences: [] as number[] };
      group.confidences.push(raw.confidence);
      edgeGroups.set(key, group);
    }

    for (const raw of result.pearls) {
      if (raw.unitLabel === "") {
        pearls.push(structuredClone(raw));
        continue;
      }
      const matches = localIds.get(raw.unitLabel) ?? [];
      if (matches.length === 0) {
        reject("pearl_missing_unit");
        continue;
      }
      if (matches.length !== 1) {
        reject("pearl_ambiguous_unit");
        continue;
      }
      // Keep source wording, timestamp, enrichment and any future provenance
      // fields together. A nonempty claimed link must resolve, never guess.
      pearls.push({ ...structuredClone(raw), unitLabel: matches[0] });
    }
  }

  if (Object.keys(counts).length) throw new AnalysisUnitMergeError(counts);

  const units = [...unitGroups.values()].map(({ unit, anchors, confidences }) => ({
    ...unit,
    anchors: [...anchors.values()].sort((a, b) => a.t - b.t || compareText(a.quote, b.quote)),
    confidence: average(confidences),
  })).sort((a, b) => firstAnchor(a) - firstAnchor(b) || compareText(a.id, b.id));
  const edges = [...edgeGroups.values()].map(({ edge, confidences }) => ({ ...edge, confidence: average(confidences) }))
    .sort((a, b) => compareText(canonicalJson(a), canonicalJson(b)));
  pearls.sort((a, b) => a.t - b.t || compareText(canonicalJson(a), canonicalJson(b)));
  return { units, edges, pearls };
}
