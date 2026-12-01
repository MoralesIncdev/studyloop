// V2-C "Analysis engine" (SPEC "Analysis engine ('pearls & concept breakdown')"):
// chunks a transcript into ~8min windows (1min overlap), calls Claude per chunk
// to extract pearls + a concept breakdown, then a final merge pass dedupes,
// re-ranks importance, and synthesizes overarching themes.
//
// Deviation from the literal SPEC wording: structured outputs are requested via
// `output_config.format: {type:"json_schema", schema: ...}` on a plain
// `client.messages.create()` call, with the response hand-validated against our
// own zod schemas, rather than `client.messages.parse()` + the SDK's
// `zodOutputFormat()` helper. `zodOutputFormat()` internally imports `zod/v4`
// and calls `z.toJSONSchema()` / `.safeParse()` against the schema instance it's
// given; this repo is on zod v3's classic API (`server/package.json` pins
// `"zod": "^3.23.8"`, and every other schema in this codebase — models.ts,
// config.ts, concepts.ts — is a v3-classic instance). Mixing a v3-classic
// z.object(...) instance into zod/v4's introspection is exactly the "parse
// helper fights you" case the build brief calls out as an acceptable fallback —
// the manual json_schema + zod-validate path avoids that version-interop risk
// entirely and is what's implemented below.
//
// Both the per-chunk and merge Claude calls go through an injectable
// `AnalysisLLMClient` (same adapter-interface pattern as lib/innertube.ts's
// `InnertubeClient` — see __setAnalysisClientForTests there) so the chunking/
// merge/orchestration logic is fully unit-testable without a network call, and
// so `STUDYLOOP_FAKE_ANALYSIS=1` (see FakeAnalysisClient at the bottom) can
// drive the exact same code path for demos and the no-key-required dev flow.
import crypto from "node:crypto";
import { createStructuredCaller, type ProviderAuth, type StructuredLLMCaller } from "./providers.js";
import { z } from "zod";
import { EXTRACTION_FIDELITY_PROMPT, SYNTHESIS_FIDELITY_PROMPT } from "./analysisFidelity.js";
import { createPearlCandidates, groundPearls, materializePearlSelection, type PearlCandidate, type SourceSegmentReference } from "./analysisProvenance.js";
import { buildLensChunkJsonSchema, captureFailedVisibleResponse, type AnalysisResponseStage, type FailedVisibleResponseSink } from "./analysisWire.js";
import { mergeAnalysisChunks, AnalysisUnitMergeError, type AnalysisChunkResult } from "./analysisUnitMerge.js";
import { assertAnalysisEvidence, AnalysisEvidenceError } from "./analysisEvidence.js";
import { formatTimestamp } from "./time.js";
import { DomainSchema, type Domain, type Lens } from "./models.js";
import { generateAndPersistLens, listLensesOrFallback, resolveLensOrGeneric, type LensGenerationLLMClient } from "./lenses.js";
import type { TranscriptSegment } from "./transcripts.js";
import {
  correctAnalysisAnchors,
  isSafetyTierUnitType,
  type AnchorCorrection,
  type PearlCorrection,
  type UnresolvedAnchor,
  type UnresolvedPearl,
} from "./anchorCorrect.js";

// --- Public analysis.json shape (SPEC) --------------------------------------

export const PearlSchema = z.object({
  t: z.number().nonnegative(),
  label: z.string(),
  insight: z.string(),
  importance: z.union([z.literal(1), z.literal(2), z.literal(3)]),
  /** V3-B B1: links this pearl to a typed unit (analysis.units) when the merge pass could resolve one — see resolvePearlUnitId. Absent for v2 analyses and for v3 pearls with no matching unit. */
  unitId: z.string().optional(),
  /** ANLZ-02 — this pearl's insight states more than this segment's transcript/slide text actually says (self-reported by the chunk model, same field/semantics as AnalysisUnit's enrichment). Optional (not `.default(false)`) because PearlSchema is also v2's ChunkPearlSchema, shared by ~61 existing pearl literals across 22 files — absent means not flagged, never `false`. */
  enrichment: z.boolean().optional(),
  /** Native v3 provenance; absent on legacy persisted pearls and trusted injected clients. */
  sourceAnchor: z.object({ segmentId: z.number().int().nonnegative(), quote: z.string().min(1) }).optional(),
});
export type Pearl = z.infer<typeof PearlSchema>;

export const AnalysisConceptAnchorSchema = z.object({ t: z.number().nonnegative() });

export const AnalysisConceptSchema = z.object({
  id: z.string(),
  title: z.string(),
  summary: z.string(),
  anchors: z.array(AnalysisConceptAnchorSchema),
  body: z.string(),
});
export type AnalysisConcept = z.infer<typeof AnalysisConceptSchema>;

export const AnalysisThemeSchema = z.object({
  title: z.string(),
  body: z.string(),
});
export type AnalysisTheme = z.infer<typeof AnalysisThemeSchema>;

export const AnalysisSourceSchema = z.enum(["model", "stub"]);
export type AnalysisSource = z.infer<typeof AnalysisSourceSchema>;

// --- V3-B B1: typed spine (units/edges) — see PEDAGOGY.md §2 ---------------

/**
 * Phase 4 "Cluster unit type" (design/EXECUTION-PLAN-post-review-v1.md):
 * `CLUSTER` added alongside the original five — answers the unanimous
 * attestation-fatigue finding (30-50 atoms/nursing-lecture makes
 * one-restatement-per-atom untenable). A CLUSTER unit is attested exactly
 * like any other unit (attestation.ts's isUnitFeedable is untouched — the
 * cluster's own id is what gets attested), but carries `members` (see
 * AnalysisUnitSchema below) instead of standing for one atomic fact, and
 * review.ts fans a feedable CLUSTER out into one review card per member
 * rather than one card for the whole unit.
 */
/**
 * Phase 5 "Lens registry + clinical as first data-driven lens": DOSAGE,
 * CONTRAINDICATION, LAB_VALUE, and PRIORITIZATION are spine-level additions
 * (usable by ANY lens, not clinical-exclusive) — the clinical lens
 * (server/lenses/clinical.json) is simply the first to actually emphasize
 * them via its `unitTypeEmphasis` prompt text, and the first to flag
 * DOSAGE/CONTRAINDICATION/LAB_VALUE as `safetyTier` (see
 * lib/conceptRegistry.ts's never-auto-merge extension and the web unit
 * card's unconditional verbatim-quote display).
 */
export const UnitTypeSchema = z.enum([
  "CLAIM",
  "MECHANISM",
  "PROCEDURE",
  "EXAMPLE",
  "BOUNDARY",
  "CLUSTER",
  "DOSAGE",
  "CONTRAINDICATION",
  "LAB_VALUE",
  "PRIORITIZATION",
]);
export type UnitType = z.infer<typeof UnitTypeSchema>;

export const EdgeTypeSchema = z.enum(["REQUIRES", "PART_OF", "EXAMPLE_OF", "PROCEDURE_STEP"]);
export type EdgeType = z.infer<typeof EdgeTypeSchema>;

export const UnitAnchorSchema = z.object({ t: z.number().nonnegative(), quote: z.string() });
export type UnitAnchor = z.infer<typeof UnitAnchorSchema>;

/**
 * Phase 4 "Cluster unit type": one atomic fact within a CLUSTER unit's
 * `members` array (e.g. one side effect within a "side effects of
 * metoprolol" cluster). `anchorSec` is optional — a member usually inherits
 * its parent unit's anchors for seek/provenance purposes; it's only set when
 * the model (or a hand-authored cluster) can point to a more precise moment
 * for that specific member.
 */
export const ClusterMemberSchema = z.object({
  label: z.string(),
  body: z.string(),
  anchorSec: z.number().nonnegative().optional(),
});
export type ClusterMember = z.infer<typeof ClusterMemberSchema>;

/** SPEC: "2..12 members" — small enough that attest-once still fans out to a legible review set, large enough to cover a real nursing side-effect list. */
export const CLUSTER_MIN_MEMBERS = 2;
export const CLUSTER_MAX_MEMBERS = 12;

/**
 * Phase 6 "Slide-text channel, smallest slice (PDF)": which source plausibly
 * contributed a unit's content — "transcript" (spoken/shown-in-video content
 * only; the default), "slides" (this unit's content came primarily from the
 * supplementary slide-deck text block folded into the chunk prompt, not
 * something actually said), or "both". This is the simplest honest
 * provenance mechanism the phase spec asks for: a self-reported signal from
 * the model, not a verified fact — see `effectiveEvidence` below for the
 * "absent = transcript" default every reader should apply.
 */
export const UnitEvidenceSchema = z.enum(["transcript", "slides", "both"]);
export type UnitEvidence = z.infer<typeof UnitEvidenceSchema>;

// --- V3-D D1: domain overlay fields — PEDAGOGY §2 "domain lenses are prompt
// modules + optional overlay fields, not separate engines" ------------------
//
// One flat schema shared across every domain (SPEC: "zod optional
// everywhere") rather than a per-domain discriminated union — a unit only
// ever gets the subset of fields its project's lens asked for (the active
// lens's `unitTypeEmphasis` prompt text tells the model which ones — Phase 5
// "Lens registry", see lib/lenses.ts/buildChunkV3SystemPrompt below),
// everything else stays undefined and is stripped before being persisted
// (see mergeOverlayFields).
// This is also the wire-level shape (ChunkUnitRawSchema.overlay below) —
// unlike unitLabel's "" sentinel convention, there's no need for a separate
// raw/clean pair here: a present-but-empty string from a structured-output
// call still parses fine against `.optional()` (optional only governs
// whether the KEY may be absent, not what a present value may be), and
// mergeOverlayFields already treats "" the same as "absent" when merging.
export const UnitOverlaySchema = z.object({
  // biology
  levelOfOrganization: z.string().optional(),
  mechanismType: z.string().optional(),
  entities: z.array(z.string()).optional(),
  // history
  sourceType: z.string().optional(),
  causationType: z.string().optional(),
  actors: z.array(z.string()).optional(),
  perspectiveFlag: z.string().optional(),
  // music
  schema: z.string().optional(),
  notation: z.string().optional(),
  keyContext: z.string().optional(),
  // physical_skill
  triggers: z.array(z.string()).optional(),
  failureModes: z.array(z.string()).optional(),
  drillPairing: z.string().optional(),
  // Phase 5 "Clinical lens" overlay fields (server/lenses/clinical.json's overlayFields).
  drugClass: z.string().optional(),
  genericName: z.string().optional(),
  brandName: z.string().optional(),
  route: z.string().optional(),
  normalRange: z.string().optional(),
  nclexCategory: z.string().optional(),
});
export type UnitOverlay = z.infer<typeof UnitOverlaySchema>;

const OVERLAY_STRING_KEYS = [
  "levelOfOrganization",
  "mechanismType",
  "sourceType",
  "causationType",
  "perspectiveFlag",
  "schema",
  "notation",
  "keyContext",
  "drillPairing",
  "drugClass",
  "genericName",
  "brandName",
  "route",
  "normalRange",
  "nclexCategory",
] as const satisfies readonly (keyof UnitOverlay)[];

const OVERLAY_ARRAY_KEYS = ["entities", "actors", "triggers", "failureModes"] as const satisfies readonly (keyof UnitOverlay)[];

export const AnalysisUnitSchema = z.object({
  id: z.string(),
  type: UnitTypeSchema,
  label: z.string(),
  summary: z.string(),
  body: z.string(),
  anchors: z.array(UnitAnchorSchema),
  confidence: z.number().min(0).max(1),
  /** V3-D D1: domain-specific structured fields (see UnitOverlaySchema) — absent on v2/pre-D1 units and whenever nothing in the transcript supported any field for this unit's domain. */
  overlay: UnitOverlaySchema.optional(),
  /**
   * V3-D D2 "Threshold-concept tagging": true when this unit is
   * transformative/integrative/troublesome — PEDAGOGY-sense "unlocks later
   * material" once grasped. `.default(false)` (not `.optional()`) so every
   * reader gets a concrete boolean rather than needing `?? false` at every
   * call site — legacy analysis.json files simply backfill to false on read.
   */
  threshold: z.boolean().default(false),
  /**
   * Phase 4 "Cluster unit type": present iff `type === "CLUSTER"` — 2..12
   * atomic facts sharing this unit's parent concept (canonical example:
   * "side effects of metoprolol"). Kept as a plain optional field on the
   * SAME flat object shape every other unit type already uses (not a
   * discriminated union keyed on `type`) so every existing caller that
   * treats `AnalysisUnit` uniformly (mergeUnitsByFingerprint,
   * unitsToConceptsMirror, deriveLiveCards, every web pane that reads
   * `analysis.units`) keeps compiling and iterating unchanged — members are
   * an extra field on a unit, not a second kind of top-level array entry, so
   * nothing that counts/lists `analysis.units` needs to know about them.
   * Cross-field bounds (present+2..12 iff CLUSTER, absent otherwise) are
   * enforced below via `.superRefine` rather than a union, for the same
   * reason.
   */
  members: z.array(ClusterMemberSchema).optional(),
  /**
   * Phase 6 "Slide-text channel" provenance (see UnitEvidenceSchema above).
   * Optional and loosely validated (SPEC: "Loose validation, defaulting
   * absent = transcript") — absent on every unit from a pre-Phase-6 analysis
   * run and on any run for a project with no slides.json at all. Read
   * through `effectiveEvidence` rather than this field directly wherever the
   * "absent means transcript" default matters.
   */
  evidence: UnitEvidenceSchema.optional(),
  /**
   * ANLZ-02 "Ungrounded enrichment marking": true when the chunk model
   * self-reports that this unit's summary/body/CLUSTER member bodies say
   * more than THIS segment's anchored transcript (or supplied slide text)
   * actually states. `.optional()` (not `.default(false)`) — absent means
   * not flagged, i.e. the unit's content is taken as supported by its
   * anchored quotes, mirroring how `evidence`/`overlay`/`members` already
   * model absence on this same schema.
   */
  enrichment: z.boolean().optional(),
}).superRefine((unit, ctx) => {
  if (unit.type === "CLUSTER") {
    if (!unit.members || unit.members.length < CLUSTER_MIN_MEMBERS || unit.members.length > CLUSTER_MAX_MEMBERS) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `CLUSTER units must carry between ${CLUSTER_MIN_MEMBERS} and ${CLUSTER_MAX_MEMBERS} members`,
        path: ["members"],
      });
    }
  } else if (unit.members !== undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "Only CLUSTER units may carry members",
      path: ["members"],
    });
  }
});
export type AnalysisUnit = z.infer<typeof AnalysisUnitSchema>;

/** Phase 6: absent `evidence` means "transcript" (SPEC: "defaulting absent = transcript") — read through this helper rather than `unit.evidence` directly wherever provenance display/logic matters. */
export function effectiveEvidence(unit: Pick<AnalysisUnit, "evidence">): UnitEvidence {
  return unit.evidence ?? "transcript";
}

export const AnalysisEdgeSchema = z.object({
  source: z.string(),
  target: z.string(),
  type: EdgeTypeSchema,
  quote: z.string(),
  confidence: z.number().min(0).max(1),
});
export type AnalysisEdge = z.infer<typeof AnalysisEdgeSchema>;

/**
 * `version: 2 | 3`. Deviation from a literal discriminated union: `pearls`/
 * `concepts`/`themes` stay REQUIRED on every version (not just v2) — v3 runs
 * populate `concepts` as a deterministic mirror of `units` (see
 * unitsToConceptsMirror below) purely so the several V3-C-owned surfaces this
 * analysis type feeds (lib/heatmap.ts, lib/shareBundle.ts, routes/heatmap.ts,
 * routes/share.ts, routes/compile.ts) keep reading `.pearls`/`.concepts`/
 * `.themes` off a single non-optional shape without needing per-version
 * branching in files this build explicitly must not touch. `domain`/`units`/
 * `edges` are the genuinely-new v3-only fields (optional — absent on v2).
 */
/** Host-owned counts only; never provider text or a repaired item. */
export const ChunkPearlItemLossSchema = z.object({
  kind: z.literal("pearl"),
  reason: z.enum(["schema_validation", "invalid_evidence"]),
  count: z.number().int().positive(),
}).strict();
export type ChunkPearlItemLoss = z.infer<typeof ChunkPearlItemLossSchema>;

export const AnalysisCompletenessSchema = z.object({
  status: z.enum(["complete", "partial"]),
  plannedChunks: z.number().int().positive(),
  successfulChunks: z.number().int().positive(),
  skippedChunks: z.array(z.object({
    index: z.number().int().nonnegative(),
    startSec: z.number().finite().nonnegative(),
    endSec: z.number().finite().nonnegative(),
    reason: z.enum(["refusal", "max_tokens", "parse_error", "invalid_evidence"]),
  })),
  /** Partly retained chunks still count as successful; losses make the run partial. */
  itemLosses: z.array(ChunkPearlItemLossSchema.extend({
    index: z.number().int().nonnegative(),
    startSec: z.number().finite().nonnegative(),
    endSec: z.number().finite().nonnegative(),
  })).optional(),
}).superRefine((value, ctx) => {
  const losses = value.itemLosses ?? [];
  const skipped = new Set(value.skippedChunks.map((chunk) => chunk.index));
  const lossKeys = new Set(losses.map((loss) => `${loss.index}:${loss.kind}:${loss.reason}`));
  const windows = new Map<number, { startSec: number; endSec: number }>();
  let inconsistentWindows = false;
  for (const loss of losses) {
    const previous = windows.get(loss.index);
    if (previous && (previous.startSec !== loss.startSec || previous.endSec !== loss.endSec)) inconsistentWindows = true;
    windows.set(loss.index, loss);
  }
  if (value.successfulChunks + value.skippedChunks.length !== value.plannedChunks
    || (value.status === "partial") !== (value.skippedChunks.length > 0 || losses.length > 0)
    || skipped.size !== value.skippedChunks.length
    || value.skippedChunks.some((chunk) => chunk.index >= value.plannedChunks || chunk.endSec <= chunk.startSec)
    || lossKeys.size !== losses.length || inconsistentWindows
    || losses.some((loss) => loss.index >= value.plannedChunks || skipped.has(loss.index) || loss.endSec <= loss.startSec)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Inconsistent analysis completeness" });
  }
});

export const AnalysisSchema = z.object({
  generatedAt: z.string(),
  model: z.string(),
  version: z.union([z.literal(2), z.literal(3)]).default(2),
  // codex P0-2 "stub-analysis leakage": provenance flag so the web app can
  // hide FakeAnalysisClient output (STUDYLOOP_FAKE_ANALYSIS=1) outside dev
  // builds instead of rendering it as if it were a real model result.
  // Defaulted for backward compatibility with analysis.json files written
  // before this field existed — those were all real model runs (the fake
  // client didn't exist yet), so "model" is the correct historical default.
  source: AnalysisSourceSchema.default("model"),
  /** Chunk processing and discarded items; absent on legacy results, never a factual-accuracy claim. */
  completeness: AnalysisCompletenessSchema.optional(),
  pearls: z.array(PearlSchema),
  concepts: z.array(AnalysisConceptSchema),
  themes: z.array(AnalysisThemeSchema),
  /** V3-B B1: router-classified domain (see models.ts DomainSchema) — present on v3 analyses only. */
  domain: DomainSchema.optional(),
  /** V3-B B1: typed spine units — present on v3 analyses only. */
  units: z.array(AnalysisUnitSchema).optional(),
  /** V3-B B1: typed spine edges — present on v3 analyses only. */
  edges: z.array(AnalysisEdgeSchema).optional(),
  /**
   * Phase 2 "Terminology layer v1" downstream invalidation: set by
   * PATCH /api/projects/:id/terms (see routes/terms.ts) whenever a term
   * mapping changes for a project that already has an analysis — "this
   * transcript was corrected since the last analyze run" — so the web app
   * can surface a re-analyze banner. Deliberately the smallest honest
   * mechanism: nothing here ever *triggers* a re-run; a fresh
   * POST /api/projects/:id/analyze naturally clears this by writing a whole
   * new analysis.json (via writeJsonAtomic in routes/analyze.ts) that simply
   * doesn't carry the field forward. `null`/absent means "not stale".
   *
   * Phase 6 "Slide-text channel" (design/EXECUTION-PLAN-post-review-v1.md)
   * adds `"slides-changed"` — set by routes/slides.ts (via lib/terms.ts's
   * now-generalized `markAnalysisStale`) whenever a slide deck is attached
   * or removed, mirroring exactly how a terms.json edit already flags this.
   */
  staleReason: z.enum(["terms-changed", "slides-changed"]).nullable().optional(),
});
export type Analysis = z.infer<typeof AnalysisSchema>;

// --- Chunking ----------------------------------------------------------------

/** ~8-minute windows, 1-minute overlap (SPEC "Analysis engine"). */
export const CHUNK_WINDOW_SECONDS = 8 * 60;
export const CHUNK_OVERLAP_SECONDS = 60;

export interface TranscriptChunk {
  index: number;
  startSec: number;
  endSec: number;
  /** Segment texts joined with inline [mm:ss] timestamp prefixes, for the chunk prompt. */
  text: string;
  /** Exact input segments, identified by their index in the complete effective transcript. */
  sourceSegments?: SourceSegmentReference[];
}

/**
 * Slides a `windowSeconds`-wide window over the transcript's time range with
 * `overlapSeconds` of overlap between consecutive windows (stride =
 * windowSeconds - overlapSeconds). A window with no segments inside it (a gap
 * in the transcript) is skipped rather than sent to Claude empty. The final
 * window is clamped to the transcript's actual end, so it's frequently shorter
 * than `windowSeconds` — this is expected, not a bug (see chunking tests for
 * the exact edge-case shapes).
 */
export function chunkTranscript(
  segments: readonly TranscriptSegment[],
  windowSeconds: number = CHUNK_WINDOW_SECONDS,
  overlapSeconds: number = CHUNK_OVERLAP_SECONDS
): TranscriptChunk[] {
  if (segments.length === 0) return [];
  if (windowSeconds <= 0) throw new Error("windowSeconds must be positive");
  if (overlapSeconds < 0 || overlapSeconds >= windowSeconds) {
    throw new Error("overlapSeconds must be >= 0 and less than windowSeconds");
  }
  const stride = windowSeconds - overlapSeconds;
  const totalEnd = Math.max(...segments.map((s) => s.end));
  const referencedSegments = segments.map((s, segmentId) => ({ segmentId, start: s.start, end: s.end, text: s.text }));

  const chunks: TranscriptChunk[] = [];
  let windowStart = 0;
  let index = 0;
  // Bounded by totalEnd/stride — always terminates for a positive stride.
  for (;;) {
    const windowEnd = Math.min(windowStart + windowSeconds, totalEnd);
    const inWindow = referencedSegments.filter((s) => s.start < windowEnd && s.end > windowStart);
    if (inWindow.length > 0) {
      const text = inWindow.map((s) => `[${formatTimestamp(s.start)}] ${s.text}`).join("\n");
      chunks.push({ index, startSec: windowStart, endSec: windowEnd, text, sourceSegments: inWindow });
      index++;
    }
    if (windowEnd >= totalEnd) break;
    windowStart += stride;
  }
  return chunks;
}

// --- Phase 6 "Slide-text channel, smallest slice (PDF)": per-chunk slide
// context assembly -----------------------------------------------------------
//
// NAIVE MAPPING ONLY (SPEC: "exact slide-sync is future work"). A chunk's
// transcript window and its mapped slide-page range are each computed
// independently — equal-width time buckets vs. equal-width page buckets —
// and lined up purely by INDEX (chunk 0 -> the deck's first slice, the last
// chunk -> its last slice, evenly in between). There is no real signal here
// (OCR, slide-change timestamps, speaker cues) tying "the lecturer is
// showing slide 7 right now" to a specific transcript moment. This is good
// enough to hand the model plausibly-relevant supplementary text on a deck
// presented roughly linearly alongside the video, and will misalign on a
// deck presented out of order or heavily front/back-loaded relative to the
// talking — the chunk prompt says as much, and a unit's `evidence` field
// (see UnitEvidenceSchema) is the model's own signal for whether the
// supplementary text actually mattered, not a guarantee that it lines up.

/** A few thousand chars per chunk (SPEC: "cap the slide text per chunk") — keeps one slide-heavy chunk from ballooning past the real transcript text in prompt size. */
export const SLIDE_CONTEXT_MAX_CHARS = 4000;

/**
 * Maps chunk `index` (of `totalChunks`) to a 1-indexed, inclusive page range
 * out of `totalPages`, proportionally by index. Returns `null` when there's
 * nothing sensible to map (no pages, or a non-positive chunk/page count).
 */
export function mapChunkToSlidePages(
  index: number,
  totalChunks: number,
  totalPages: number
): { startPage: number; endPage: number } | null {
  if (totalPages <= 0 || totalChunks <= 0) return null;
  const perChunk = totalPages / totalChunks;
  const startPage = Math.max(1, Math.floor(index * perChunk) + 1);
  const endPage = Math.min(totalPages, Math.max(startPage, Math.ceil((index + 1) * perChunk)));
  return { startPage, endPage };
}

/**
 * Builds the "Slide deck text (pages n–m)" supplementary block folded into
 * one chunk's system prompt (see buildChunkV3SystemPrompt's `slideContext`
 * param), or `undefined` when there's no deck at all, or nothing landed in
 * this chunk's mapped page range (a blank/image-only slide range, or a
 * chunk count that outnumbers the deck's pages). Truncated to
 * SLIDE_CONTEXT_MAX_CHARS.
 */
export function buildSlideContextBlock(
  pages: readonly { page: number; text: string }[],
  chunkIndex: number,
  totalChunks: number
): string | undefined {
  if (pages.length === 0) return undefined;
  const range = mapChunkToSlidePages(chunkIndex, totalChunks, pages.length);
  if (!range) return undefined;
  const inRange = pages.filter((p) => p.page >= range.startPage && p.page <= range.endPage && p.text.trim().length > 0);
  if (inRange.length === 0) return undefined;
  let body = inRange.map((p) => `[Slide ${p.page}]\n${p.text.trim()}`).join("\n\n");
  if (body.length > SLIDE_CONTEXT_MAX_CHARS) body = `${body.slice(0, SLIDE_CONTEXT_MAX_CHARS)}\n…(truncated)`;
  return `Slide deck text (pages ${range.startPage}–${range.endPage} of the deck, mapped to this segment by chunk index only — NOT synced to actual transcript timing; treat as supplementary context that MAY be relevant here, not a guarantee):\n${body}`;
}

// --- Per-chunk / merge wire shapes (raw, pre-id-assignment) -----------------

const ChunkPearlSchema = PearlSchema;
type ChunkPearl = Pearl;

const ChunkConceptSchema = z.object({
  title: z.string(),
  summary: z.string(),
  body: z.string(),
  anchorSeconds: z.array(z.number().nonnegative()),
});
type ChunkConcept = z.infer<typeof ChunkConceptSchema>;

const ChunkResultSchema = z.object({
  pearls: z.array(ChunkPearlSchema),
  concepts: z.array(ChunkConceptSchema),
});
export type ChunkResult = z.infer<typeof ChunkResultSchema>;

const MergeResultSchema = z.object({
  pearls: z.array(PearlSchema),
  concepts: z.array(ChunkConceptSchema),
  themes: z.array(AnalysisThemeSchema),
});
export type MergeResult = z.infer<typeof MergeResultSchema>;

// Hand-written JSON Schemas for output_config.format (see the file-header note
// on why this replaces client.messages.parse()+zodOutputFormat()). Structured
// outputs require additionalProperties:false and don't support length/range
// constraints — those are re-checked by the zod schemas above once parsed.
const CHUNK_JSON_SCHEMA = {
  type: "object",
  properties: {
    pearls: {
      type: "array",
      items: {
        type: "object",
        properties: {
          t: { type: "number" },
          label: { type: "string" },
          insight: { type: "string" },
          importance: { type: "integer", enum: [1, 2, 3] },
        },
        required: ["t", "label", "insight", "importance"],
        additionalProperties: false,
      },
    },
    concepts: {
      type: "array",
      items: {
        type: "object",
        properties: {
          title: { type: "string" },
          summary: { type: "string" },
          body: { type: "string" },
          anchorSeconds: { type: "array", items: { type: "number" } },
        },
        required: ["title", "summary", "body", "anchorSeconds"],
        additionalProperties: false,
      },
    },
  },
  required: ["pearls", "concepts"],
  additionalProperties: false,
} as const;

const MERGE_JSON_SCHEMA = {
  type: "object",
  properties: {
    pearls: CHUNK_JSON_SCHEMA.properties.pearls,
    concepts: CHUNK_JSON_SCHEMA.properties.concepts,
    themes: {
      type: "array",
      items: {
        type: "object",
        properties: {
          title: { type: "string" },
          body: { type: "string" },
        },
        required: ["title", "body"],
        additionalProperties: false,
      },
    },
  },
  required: ["pearls", "concepts", "themes"],
  additionalProperties: false,
} as const;

// --- V3-B B1: per-chunk / merge wire shapes for the typed spine -------------
// Units/edges are identified by LABEL at the wire level (models don't emit
// stable ids) — the same "raw, pre-id-assignment" shape the v2 concepts wire
// format already uses. Unlike v2's concept merge (an LLM call reconciles
// near-duplicate titles), unit/edge merging here is fully deterministic
// (`mergeUnitsByFingerprint`/`mergeEdgesByFingerprint` below) — SPEC's own
// wording, "dedups by label-fingerprint, averages confidence, keeps all
// anchors", describes a pure string-fingerprint + arithmetic-mean operation,
// not a semantic LLM merge, so there's no need to spend a model call on it.
// Only pearls/themes still go through an LLM merge pass (re-ranking
// importance and synthesizing themes needs judgment a fingerprint can't do).

const ChunkPearlV3Schema = PearlSchema.extend({
  /**
   * Chunk-local label of the unit this pearl illustrates, if the model tied
   * one — resolved to a real unitId post-merge (see resolvePearlUnitId).
   * Required (not `.optional()`) at the wire level and empty-string when
   * N/A: structured-output json_schema mode wants every property present,
   * so genuine optionality is modeled as "" rather than an absent key.
   */
  unitLabel: z.string(),
});
type ChunkPearlV3 = z.infer<typeof ChunkPearlV3Schema>;

const ChunkUnitRawSchema = z.object({
  type: UnitTypeSchema,
  label: z.string(),
  summary: z.string(),
  body: z.string(),
  anchors: z.array(UnitAnchorSchema),
  confidence: z.number().min(0).max(1),
  /** V3-D D1 — optional at the wire level too (not just the final AnalysisUnit) so pre-D1 fixtures/callers keep compiling unchanged. */
  overlay: UnitOverlaySchema.optional(),
  /** V3-D D2 — optional (absent treated as false, see mergeUnitsByFingerprint) for the same reason. */
  threshold: z.boolean().optional(),
  /**
   * Phase 4 "Cluster unit type" — raw member list at the wire level. Kept
   * loosely bounded here (no 2..12 check — that's AnalysisUnitSchema's job on
   * the FINAL merged unit); mergeUnitsByFingerprint's mergeClusterMembers
   * dedups/caps across a fingerprint group before the result ever reaches
   * AnalysisUnitSchema's stricter check, and demotes a CLUSTER whose members
   * collapse below the minimum after dedup rather than emitting an invalid
   * one (see resolveClusterType).
   */
  members: z.array(ClusterMemberSchema).optional(),
  /** Phase 6 "Slide-text channel" — optional at the wire level too (not just the final AnalysisUnit), same "pre-Phase-6 fixtures/callers keep compiling" reasoning as overlay/threshold above. */
  evidence: UnitEvidenceSchema.optional(),
  /** ANLZ-02 — optional at the wire level too (not just the final AnalysisUnit), same "pre-ANLZ-02 fixtures/callers keep compiling" reasoning as overlay/threshold/evidence above. */
  enrichment: z.boolean().optional(),
});
type ChunkUnitRaw = z.infer<typeof ChunkUnitRawSchema>;

const ChunkEdgeRawSchema = z.object({
  sourceLabel: z.string(),
  targetLabel: z.string(),
  type: EdgeTypeSchema,
  quote: z.string(),
  confidence: z.number().min(0).max(1),
});
type ChunkEdgeRaw = z.infer<typeof ChunkEdgeRawSchema>;

const ChunkV3ResultSchema = z.object({
  pearls: z.array(ChunkPearlV3Schema),
  units: z.array(ChunkUnitRawSchema),
  edges: z.array(ChunkEdgeRawSchema),
});
export type ChunkV3Result = z.infer<typeof ChunkV3ResultSchema>;

const MergeV3ResultSchema = z.object({
  pearls: z.array(ChunkPearlV3Schema),
  themes: z.array(AnalysisThemeSchema),
});
export type MergeV3Result = z.infer<typeof MergeV3ResultSchema>;

// Native model wire shapes are stricter than legacy persisted/injected shapes.
// A pearl's timestamp is resolved by the host, never supplied by the model.
const NativeChunkPearlV3Schema = ChunkPearlV3Schema.omit({ t: true, sourceAnchor: true, unitId: true }).extend({
  segmentId: z.number().int().nonnegative(),
  quote: z.string().min(1),
  enrichment: z.boolean(),
}).strict();
// Keep the envelope, units and edges atomic. Only pearls are partitioned below,
// with the same strict native item schema and cited-occurrence check as before.
const NativeChunkEnvelopeSchema = ChunkV3ResultSchema.extend({ pearls: z.array(z.unknown()) });
const ReferencedMergeV3ResultSchema = z.object({
  selections: z.array(z.object({ id: z.string(), importance: z.union([z.literal(1), z.literal(2), z.literal(3)]) }).strict()),
  themes: z.array(z.object({ titleId: z.string(), pearlIds: z.array(z.string()).min(1) }).strict()).max(6),
}).strict();

/**
 * Phase 9 "Lens autogeneration for unknown subjects": `noneFit`/`subject` are
 * OPTIONAL on this zod schema (not `.default()`-ed, genuinely absent-able) —
 * deliberately, so every pre-Phase-9 test/call-site object literal typed as
 * `RouterResult` (e.g. `{ domain: "generic" }`, all over
 * test/analysisV3.test.ts) keeps compiling and behaving unchanged. The wire
 * JSON schema below (`buildRouterJsonSchema`) is stricter — real
 * structured-output calls always get both fields back, per this codebase's
 * "structured outputs want every property present" convention.
 */
const ROUTER_RESULT_SCHEMA = z.object({
  domain: DomainSchema,
  /** true when the router judged NO loaded lens plausibly fits — see `subject`. */
  noneFit: z.boolean().optional(),
  /** A short free-text subject label (e.g. "organic chemistry"), only meaningful when `noneFit` is true — see lib/lenses.ts's `generateAndPersistLens`. */
  subject: z.string().optional(),
});
export type RouterResult = z.infer<typeof ROUTER_RESULT_SCHEMA>;

/**
 * Phase 5 "Lens registry": the router's structured-output enum used to be a
 * static 5-item list — it's now built from whichever lenses are actually
 * loaded (repo + user dir), so a project can route to "clinical" (or any
 * future/generated lens) the moment its lens file exists.
 *
 * Phase 9 "Lens autogeneration": `noneFit`/`subject` let the router say "none
 * of these fit" instead of forcing a bad guess — `domain` stays required (a
 * best-guess fallback in case generation itself fails, see
 * runAnalysisJobV3), it's just no longer the ONLY signal the model can give.
 */
function buildRouterJsonSchema(ids: readonly string[]): Record<string, unknown> {
  return {
    type: "object",
    properties: {
      domain: { type: "string", enum: [...ids] },
      noneFit: { type: "boolean" },
      subject: { type: "string" },
    },
    required: ["domain", "noneFit", "subject"],
    additionalProperties: false,
  };
}

const UNIT_ANCHOR_JSON_SCHEMA = {
  type: "object",
  properties: { t: { type: "number" }, quote: { type: "string" } },
  required: ["t", "quote"],
  additionalProperties: false,
} as const;

/**
 * Phase 4 "Cluster unit type": one member of a CLUSTER unit's `members`
 * array. `anchorSec` is required at the wire level (structured-output mode
 * wants every property present — same convention as every other "genuinely
 * optional" field in this file); the model should repeat the parent unit's
 * own anchor second when it has nothing more precise for this member.
 */
const CLUSTER_MEMBER_JSON_SCHEMA = {
  type: "object",
  properties: {
    label: { type: "string" },
    body: { type: "string" },
    anchorSec: { type: "number" },
  },
  required: ["label", "body", "anchorSec"],
  additionalProperties: false,
} as const;

/**
 * V3-D D1: every overlay field, across every domain, in one flat required
 * object (matching UnitOverlaySchema's shape) — structured outputs want
 * every property present, so "doesn't apply to this unit/domain" is modeled
 * as "" / [] (same sentinel convention CHUNK_V3_JSON_SCHEMA already uses for
 * pearls' unitLabel), cleaned up post-parse by mergeUnitsByFingerprint.
 */
const OVERLAY_JSON_SCHEMA = {
  type: "object",
  properties: {
    levelOfOrganization: { type: "string" },
    mechanismType: { type: "string" },
    entities: { type: "array", items: { type: "string" } },
    sourceType: { type: "string" },
    causationType: { type: "string" },
    actors: { type: "array", items: { type: "string" } },
    perspectiveFlag: { type: "string" },
    schema: { type: "string" },
    notation: { type: "string" },
    keyContext: { type: "string" },
    triggers: { type: "array", items: { type: "string" } },
    failureModes: { type: "array", items: { type: "string" } },
    drillPairing: { type: "string" },
    drugClass: { type: "string" },
    genericName: { type: "string" },
    brandName: { type: "string" },
    route: { type: "string" },
    normalRange: { type: "string" },
    nclexCategory: { type: "string" },
  },
  required: [
    "levelOfOrganization",
    "mechanismType",
    "entities",
    "sourceType",
    "causationType",
    "actors",
    "perspectiveFlag",
    "schema",
    "notation",
    "keyContext",
    "triggers",
    "failureModes",
    "drillPairing",
    "drugClass",
    "genericName",
    "brandName",
    "route",
    "normalRange",
    "nclexCategory",
  ],
  additionalProperties: false,
} as const;

const CHUNK_V3_JSON_SCHEMA = {
  type: "object",
  properties: {
    pearls: {
      type: "array",
      items: {
        type: "object",
        properties: {
          segmentId: { type: "integer", minimum: 0 },
          quote: { type: "string", minLength: 1 },
          label: { type: "string" },
          insight: { type: "string" },
          importance: { type: "integer", enum: [1, 2, 3] },
          unitLabel: { type: "string" },
          // Required on native extraction; synthesis cannot rewrite this flag.
          enrichment: { type: "boolean" },
        },
        required: ["segmentId", "quote", "label", "insight", "importance", "unitLabel", "enrichment"],
        additionalProperties: false,
      },
    },
    units: {
      type: "array",
      items: {
        type: "object",
        properties: {
          type: {
            type: "string",
            enum: [
              "CLAIM",
              "MECHANISM",
              "PROCEDURE",
              "EXAMPLE",
              "BOUNDARY",
              "CLUSTER",
              "DOSAGE",
              "CONTRAINDICATION",
              "LAB_VALUE",
              "PRIORITIZATION",
            ],
          },
          label: { type: "string" },
          summary: { type: "string" },
          body: { type: "string" },
          anchors: { type: "array", items: UNIT_ANCHOR_JSON_SCHEMA },
          confidence: { type: "number" },
          overlay: OVERLAY_JSON_SCHEMA,
          threshold: { type: "boolean" },
          // Phase 4: required at the wire level, empty when type !== "CLUSTER"
          // (same []/"" sentinel convention overlay/unitLabel already use) —
          // mergeUnitsByFingerprint enforces the real 2..12 bound post-merge.
          members: { type: "array", items: CLUSTER_MEMBER_JSON_SCHEMA },
          // Phase 6 "Slide-text channel": required at the wire level (same
          // "structured outputs want every property present" convention as
          // every other field here) — "transcript" is always a valid value,
          // so there's no need for an empty-string sentinel the way
          // unitLabel/overlay need one.
          evidence: { type: "string", enum: ["transcript", "slides", "both"] },
          // ANLZ-02 "Ungrounded enrichment marking": required at the wire
          // level because structured-output json_schema mode wants every
          // property present (same convention threshold/evidence/members
          // already follow above); false is the not-flagged value.
          enrichment: { type: "boolean" },
        },
        required: [
          "type",
          "label",
          "summary",
          "body",
          "anchors",
          "confidence",
          "overlay",
          "threshold",
          "members",
          "evidence",
          "enrichment",
        ],
        additionalProperties: false,
      },
    },
    edges: {
      type: "array",
      items: {
        type: "object",
        properties: {
          sourceLabel: { type: "string" },
          targetLabel: { type: "string" },
          type: { type: "string", enum: ["REQUIRES", "PART_OF", "EXAMPLE_OF", "PROCEDURE_STEP"] },
          quote: { type: "string" },
          confidence: { type: "number" },
        },
        required: ["sourceLabel", "targetLabel", "type", "quote", "confidence"],
        additionalProperties: false,
      },
    },
  },
  required: ["pearls", "units", "edges"],
  additionalProperties: false,
} as const;

const MERGE_V3_JSON_SCHEMA = {
  type: "object",
  properties: {
    selections: {
      type: "array",
      items: {
        type: "object",
        properties: { id: { type: "string" }, importance: { type: "integer", enum: [1, 2, 3] } },
        required: ["id", "importance"],
        additionalProperties: false,
      },
    },
    themes: {
      type: "array", maxItems: 6,
      items: {
        type: "object",
        properties: { titleId: { type: "string" }, pearlIds: { type: "array", minItems: 1, items: { type: "string" } } },
        required: ["titleId", "pearlIds"],
        additionalProperties: false,
      },
    },
  },
  required: ["selections", "themes"],
  additionalProperties: false,
} as const;

// --- Prompts (domain-agnostic — no BJJ-specific wording anywhere here) ------

const CHUNK_SYSTEM_PROMPT = `You are analyzing one segment of an instructional video's transcript to help a learner study it later. The subject matter could be anything — cooking, martial arts, software, history, music theory, a lecture — extract what is actually being taught in THIS segment, never assume a fixed domain or template.

Extract:
- "pearls": specific, memorable insights worth remembering, each anchored to the timestamp (in seconds) where it's said. A label under 60 characters, a 1-3 sentence insight, and an importance rating: 3 = critical/central point, 2 = useful supporting point, 1 = minor/incidental detail.
- "concepts": distinct topics, techniques, or ideas covered in this segment. Each has a title, a 1-2 sentence summary, one or more anchor timestamps (in seconds) where it's discussed, and a longer markdown "body" explaining it in more depth.

Every timestamp you output (pearl "t", concept "anchorSeconds") MUST fall within this segment's own time range — never extrapolate a timestamp from outside what you were given. If the segment has little of substance, return short (or empty) pearls/concepts arrays rather than inventing content.`;

function buildChunkUserPrompt(chunk: TranscriptChunk): string {
  return [
    `This segment covers ${formatTimestamp(chunk.startSec)}–${formatTimestamp(chunk.endSec)} of the video (${chunk.startSec}s–${chunk.endSec}s).`,
    "Transcript for this segment (each line prefixed with its timestamp):",
    "",
    chunk.text,
  ].join("\n");
}

function buildChunkV3UserPrompt(chunk: TranscriptChunk): string {
  if (!chunk.sourceSegments) {
    return `${buildChunkUserPrompt(chunk)}\nNo source segment IDs were supplied. Return an empty pearls array.`;
  }
  return [
    `This segment covers ${formatTimestamp(chunk.startSec)}–${formatTimestamp(chunk.endSec)} of the video (${chunk.startSec}s–${chunk.endSec}s).`,
    "Transcript lines include the global segmentId and exact start in seconds. Cite a pearl's segmentId and a verbatim quote from that same line:",
    "",
    ...chunk.sourceSegments.map(segment => `[segmentId=${segment.segmentId}; t=${segment.start}s] ${segment.text}`),
  ].join("\n");
}

const MERGE_SYSTEM_PROMPT = `You are merging pearls and concept notes collected from multiple overlapping segments of ONE instructional video's transcript into a single coherent analysis. The segments overlap by design, so the same insight or topic may appear more than once — merge/deduplicate near-identical entries rather than listing them twice (when merging duplicate pearls, keep the more precise or earlier timestamp; when merging duplicate concepts, keep the most complete title/summary/body and union their anchor timestamps).

Re-rank "importance" (1-3) across the whole video now that you can see everything, not just what looked important within one segment. Then identify 2-6 overarching themes that span the entire video — these are unanchored, big-picture takeaways, not tied to a specific timestamp. Do not invent new pearls or concepts that aren't grounded in the input you were given; you are consolidating, not generating fresh content.`;

function buildMergeUserPrompt(pearls: readonly ChunkPearl[], concepts: readonly ChunkConcept[]): string {
  return [
    "Collected pearls (JSON, possibly containing near-duplicates from overlapping segments):",
    JSON.stringify(pearls),
    "",
    "Collected concepts (JSON, possibly containing near-duplicates from overlapping segments):",
    JSON.stringify(concepts),
  ].join("\n");
}

// --- V3-B B1: router + typed-spine prompts ----------------------------------
// Phase 5 "Lens registry": both prompts below used to be static strings
// hardcoded against the fixed five-domain enum. They're now assembled from
// whichever lenses are actually loaded (repo server/lenses/*.json + user
// `<dataDir>/lenses/*.json` — see lib/lenses.ts), so a new lens file (Phase
// 5's clinical.json, or a Phase 9 generated one) participates in routing and
// per-chunk extraction without any code change here.

/**
 * Classifies the dominant subject-matter domain from a sample of the
 * transcript. `lenses` should be non-empty (callers fall back to
 * `listLensesOrFallback`/a hardcoded generic lens if the registry somehow
 * came back empty) — each lens contributes one `"id" (routerDescription)`
 * clause, in the same order as the JSON schema's enum (see
 * `buildRouterJsonSchema`), so the model's choices and the schema's allowed
 * values always agree.
 */
function buildRouterSystemPrompt(lenses: readonly Lens[]): string {
  const options = lenses.map((l) => `"${l.id}" (${l.routerDescription})`).join(", ");
  return `Classify the dominant subject-matter domain of an instructional video from a sample of its transcript. Choose exactly one of: ${options} for "domain" — prefer an existing option whenever it plausibly fits the subject matter, even loosely; these options cover a wide range of subjects and a loose fit is usually good enough, so don't reach for "noneFit" just because the fit isn't perfect. Set "noneFit" to true ONLY when the subject matter is clearly outside every option above (e.g. an entirely different field of study), and in that case also fill "subject" with a short (2-5 word) free-text label for what the video is actually about (e.g. "organic chemistry", "woodworking joinery", "personal finance") — still pick your best-guess "domain" from the list above too, as a fallback in case a new lens can't be generated for it. When "noneFit" is false, leave "subject" as an empty string. This is a coarse routing signal, not a final judgment — the learner can change it later, so prefer your best single guess over hedging.`;
}

function buildRouterUserPrompt(sampleText: string): string {
  return `Transcript sample:\n\n${sampleText}`;
}

/**
 * PEDAGOGY §2 "domain lenses are prompt modules, not separate engines" — one
 * paragraph of emphasis (the lens's own `unitTypeEmphasis`, verbatim) appended
 * to the shared v3 chunk system prompt. The universal unit spine stays fixed;
 * the wire overlay schema includes only this lens's supported keys.
 */
function buildChunkV3SystemPrompt(lens: Lens, slideContext?: string): string {
  return `You are analyzing one segment of an instructional video's transcript to help a learner study it later. The subject matter could be anything — cooking, martial arts, software, history, music theory, a lecture — extract what is actually being taught in THIS segment, never assume a fixed domain or template beyond the lens noted below.

Extract:
- "pearls": specific, memorable insights worth remembering. Each pearl must contain exactly these JSON properties: "segmentId", "quote", "label", "insight", "importance", "unitLabel", "enrichment". Include every property and no other properties. "quote" is one nonempty, unbroken verbatim span from a supplied transcript line supporting the insight. Copy "segmentId" from THAT SAME line, never an adjacent line. Do not output a timestamp; the host uses that exact segment's start. "label" is under 60 characters. "insight" is a required 1-3 sentence takeaway grounded in the cited text; it is separate from the required verbatim evidence in "quote", so providing "quote" does not replace "insight". "importance" is 3 for a critical/central point, 2 for a useful supporting point, or 1 for a minor/incidental detail. "unitLabel" is the exact label of the unit below this pearl illustrates, or "" if none fits. "enrichment" is true when the insight states more than the cited transcript text actually says, false when supported. Omit a pearl without transcript evidence, including a slide-only claim.
- "units": typed knowledge units on a universal spine — each is exactly one of CLAIM (an assertion), MECHANISM (how/why something works), PROCEDURE (an ordered how-to), EXAMPLE (a concrete instance), BOUNDARY (a limit, exception, or "this doesn't apply when…"), CLUSTER (a parent concept covering 3 or more closely-related atomic facts — e.g. "side effects of metoprolol" listing bradycardia, hypotension, fatigue, etc. as separate facts), DOSAGE (a medication amount/frequency), CONTRAINDICATION (when NOT to do/give something), LAB_VALUE (a normal/abnormal test range or result), or PRIORITIZATION ("what do you do first" judgment material). Each unit has a short "label" (used to link edges/pearls to it — keep it stable and specific, not a generic phrase), a 1-2 sentence "summary", a longer markdown "body", one or more "anchors" (each an exact "quote" — one unbroken run of words copied verbatim from a single contiguous span of the transcript, never two separate spans joined together — plus its timestamp "t" in seconds, copied from the timestamp prefix of the transcript line that exact wording came from), a "confidence" 0-1 for how clearly the transcript supports this unit as extracted, an "overlay" object of domain-specific structured fields (which ones to fill in is named by the lens below — leave the rest as "" or []), "threshold": true only when this unit is a transformative/integrative/troublesome idea — one that later material genuinely depends on understanding, a concept that "unlocks" the rest of the video once grasped (most units are NOT threshold — false otherwise), "evidence": one of "transcript" (default — this unit's content came from what was actually stated in the supplied transcript), "slides" (this unit's content came primarily from the supplementary slide-deck text below, not something actually said), or "both" — use "transcript" unless slide deck text was supplied below AND plausibly contributed to this specific unit, "enrichment": true when this unit's summary, body, or CLUSTER member bodies state more than THIS segment's transcript or supplied slide text actually says (canonical case: the speaker name-drops a term and you supply the definition), false when every claim is backed by the anchored quotes, and "members": for a CLUSTER unit ONLY, 2 to 12 objects each with its own short "label" (the specific fact, e.g. "Bradycardia"), a 1-2 sentence "body" (that fact alone, phrased so it stands on its own as a flashcard answer), and "anchorSec" (seconds — reuse this unit's own anchor time if you have nothing more precise); for every non-CLUSTER unit, "members" MUST be an empty array. IMPORTANT: whenever the transcript states 3 or more closely-related atomic facts under one shared parent concept, emit ONE CLUSTER unit with those facts as members rather than 3+ separate CLAIM units for the same facts — this is what lets a learner attest the parent concept once instead of restating every fact individually. Use individual CLAIM (or other) units as usual for anything that isn't part of such a group.
- "edges": relationships between two units you extracted THIS segment — "sourceLabel"/"targetLabel" must exactly match "label" fields above, "type" is one of REQUIRES (source requires target as a prerequisite), PART_OF (source is part of target), EXAMPLE_OF (source is an example of target), or PROCEDURE_STEP (source is the step before target in the same procedure), plus the supporting "quote" (the same one-unbroken-run rule as unit anchors above — never two separate spans joined together) and a "confidence" 0-1. Only emit edges between two units both present in this same segment's "units" list.

${lens.unitTypeEmphasis}
Only include overlay keys listed in this request's JSON schema. Leave an unsupported value empty within that set; omit every other key. A lens with no overlay properties uses {}.
${slideContext ? `\nThe learner also attached a slide deck (PDF) alongside this video. ${slideContext}\n` : ""}
Every summary, body, and CLUSTER member body must be grounded in what THIS segment's transcript (or the supplied slide text) actually says — never import definitions, expansions, or facts from your own outside knowledge, even when you are confident they are correct. If the speaker only name-drops a term without explaining it, record that it was mentioned rather than supplying the missing explanation yourself. If you genuinely cannot describe the unit without going past what this segment states, set "enrichment" to true on that unit instead of letting the addition read as lecture-derived — this is the fallback for when grounding truly runs out, not a licence to enrich freely.
Every timestamp you output MUST fall within this segment's own time range — never extrapolate a timestamp from outside what you were given. An anchor or edge timestamp must be copied from the timestamp prefix of the transcript line the quote's wording was actually taken from, never estimated or inferred. If the same fact is stated more than once in this segment, the timestamp and the wording you use must both come from that SAME occurrence — never the wording of one occurrence paired with the timestamp of another. Every anchor quote and every edge quote must be one unbroken run of words copied from the transcript lines as given, never two separated spans joined together (e.g. with "..."). If the segment has little of substance, return short (or empty) arrays rather than inventing content.

${EXTRACTION_FIDELITY_PROMPT}`;
}

function buildMergeV3UserPrompt(candidates: readonly PearlCandidate<ChunkPearlV3>[]): string {
  return [
    "Distinct source pearls (JSON). Select every ID exactly once. Only importance and theme grouping are editable:",
    JSON.stringify(candidates.map(({ id, pearl }) => ({ id, ...pearl }))),
  ].join("\n");
}

const MERGE_V3_SYSTEM_PROMPT = `Rank and group the supplied source pearls using references only. Exact duplicates of the same source and context have already been removed by the host. Return "selections": one {"id", "importance"} for EVERY supplied ID exactly once, with importance 1–3. Do not omit, duplicate, invent, or merge IDs. Do not return replacement text, timestamps, links, evidence, or flags.

Return "themes": 0–6 groups {"titleId", "pearlIds"}. Use only supplied IDs; each group's pearlIds must be nonempty and unique and include its titleId. Choose a titleId whose existing label fits the whole group. The host uses that original label as the title and joins the exact original insights as the body. Return no free prose. Notes may cover only part of the video; return fewer groups or [] when no coherent theme is supported.

${SYNTHESIS_FIDELITY_PROMPT}`;

// --- Injectable LLM client abstraction ---------------------------------------

export type AnalysisSkipReason = "refusal" | "max_tokens" | "parse_error" | "invalid_evidence";

export type AnalysisOutcome<T> =
  | { kind: "ok"; data: T }
  | { kind: "skipped"; reason: AnalysisSkipReason; detail: string };

/** Optional on injected clients; native successes report every discarded pearl. */
export type ChunkV3Outcome = AnalysisOutcome<ChunkV3Result> & { itemLosses?: readonly ChunkPearlItemLoss[] };

export interface AnalysisLLMClient {
  runChunk(chunk: TranscriptChunk, model: string): Promise<AnalysisOutcome<ChunkResult>>;
  runMerge(pearls: readonly ChunkPearl[], concepts: readonly ChunkConcept[], model: string): Promise<AnalysisOutcome<MergeResult>>;
}

/**
 * V3-B B1: the typed-spine counterpart to `AnalysisLLMClient` above — kept as
 * a SEPARATE interface (not folded into `AnalysisLLMClient`) so existing
 * tests/callers that construct a minimal `{runChunk, runMerge}` object
 * literal typed as `AnalysisLLMClient` (see test/analysis.test.ts) keep
 * compiling unchanged. `LLMAnalysisClient` and `FakeAnalysisClient`
 * both implement this in addition to the v2 interface.
 */
export interface AnalysisLLMClientV3 {
  runRouter(sampleText: string, model: string): Promise<AnalysisOutcome<RouterResult>>;
  /**
   * `slideContext` (Phase 6 "Slide-text channel"): the pre-built "Slide deck
   * text (pages n–m)" block for THIS chunk (see buildSlideContextBlock),
   * folded into the system prompt when present. Optional so every existing
   * test double built against the pre-Phase-6 3-arg signature (see
   * test/analysis.test.ts) keeps compiling unchanged.
   */
  runChunkV3(chunk: TranscriptChunk, domain: Domain, model: string, slideContext?: string): Promise<ChunkV3Outcome>;
  runMergeV3(pearls: readonly ChunkPearlV3[], model: string): Promise<AnalysisOutcome<MergeV3Result>>;
}

/** SPEC: "ONE cheap router call per project" — small max_tokens, distinct from the per-chunk/merge budget. */
export const ROUTER_MAX_TOKENS = 200;

/** max_tokens per chunk/merge call (SPEC "max_tokens 16000 per chunk call"). */
export const ANALYSIS_MAX_TOKENS = 16000;

/**
 * Real implementation, backed by a provider-specific structured caller (see
 * lib/providers.ts): Anthropic via @anthropic-ai/sdk with native structured
 * outputs, OpenAI/Google/xAI/DeepSeek via their JSON modes with the schema
 * embedded in the prompt. The zod safeParse below stays the real validation
 * gate regardless of provider.
 */
export interface LLMAnalysisClientOptions {
  /** Explicit private diagnostic sink. Normal application construction leaves this disabled. */
  onFailedVisibleResponse?: FailedVisibleResponseSink;
}

export class LLMAnalysisClient implements AnalysisLLMClient, AnalysisLLMClientV3 {
  /**
   * Phase 5 "Lens registry": `dataDir` resolves the lens registry once at
   * construction (loadLensRegistry itself memoizes per dataDir, so this is
   * cheap even across many short-lived clients) — v2's runChunk/runMerge
   * never touch it; only the v3 router/chunk methods below do.
   */
  constructor(
    private readonly caller: StructuredLLMCaller,
    private readonly dataDir: string = "",
    private readonly options: LLMAnalysisClientOptions = {}
  ) {}

  private async runStructured<T>(
    system: string,
    userPrompt: string,
    schema: z.ZodType<T>,
    jsonSchema: Record<string, unknown>,
    model: string,
    maxTokens: number = ANALYSIS_MAX_TOKENS,
    stage: AnalysisResponseStage = "chunk",
    onVisibleText?: (text: string) => void
  ): Promise<AnalysisOutcome<T>> {
    const result = await this.caller.call({ system, userPrompt, jsonSchema, model, maxTokens });
    if (result.kind === "skipped") return result;
    onVisibleText?.(result.text);
    let raw: unknown;
    try {
      raw = JSON.parse(result.text);
    } catch {
      await captureFailedVisibleResponse({ stage, failureKind: "json_syntax", parserInputText: result.text, jsonSchema }, this.options.onFailedVisibleResponse);
      return { kind: "skipped", reason: "parse_error", detail: "Invalid JSON syntax" };
    }
    const parsed = schema.safeParse(raw);
    if (!parsed.success) {
      await captureFailedVisibleResponse({ stage, failureKind: "schema_validation", parserInputText: result.text, jsonSchema }, this.options.onFailedVisibleResponse);
      return { kind: "skipped", reason: "parse_error", detail: `JSON response did not match the expected schema (${parsed.error.issues.length} issue(s))` };
    }
    return { kind: "ok", data: parsed.data };
  }

  async runChunk(chunk: TranscriptChunk, model: string): Promise<AnalysisOutcome<ChunkResult>> {
    return this.runStructured(CHUNK_SYSTEM_PROMPT, buildChunkUserPrompt(chunk), ChunkResultSchema, CHUNK_JSON_SCHEMA, model);
  }

  async runMerge(pearls: readonly ChunkPearl[], concepts: readonly ChunkConcept[], model: string): Promise<AnalysisOutcome<MergeResult>> {
    return this.runStructured(MERGE_SYSTEM_PROMPT, buildMergeUserPrompt(pearls, concepts), MergeResultSchema, MERGE_JSON_SCHEMA, model, ANALYSIS_MAX_TOKENS, "merge");
  }

  // --- V3-B B1: typed-spine methods -----------------------------------------

  async runRouter(sampleText: string, model: string): Promise<AnalysisOutcome<RouterResult>> {
    const lenses = listLensesOrFallback(this.dataDir);
    return this.runStructured(
      buildRouterSystemPrompt(lenses),
      buildRouterUserPrompt(sampleText),
      ROUTER_RESULT_SCHEMA,
      buildRouterJsonSchema(lenses.map((l) => l.id)),
      model,
      ROUTER_MAX_TOKENS,
      "router"
    );
  }

  async runChunkV3(chunk: TranscriptChunk, domain: Domain, model: string, slideContext?: string): Promise<ChunkV3Outcome> {
    const lens = resolveLensOrGeneric(this.dataDir, domain);
    const jsonSchema = buildLensChunkJsonSchema(CHUNK_V3_JSON_SCHEMA, lens.overlayFields);
    let visibleText = "";
    const result = await this.runStructured(
      buildChunkV3SystemPrompt(lens, slideContext),
      buildChunkV3UserPrompt(chunk),
      NativeChunkEnvelopeSchema,
      jsonSchema,
      model,
      ANALYSIS_MAX_TOKENS,
      "chunk",
      (text) => { visibleText = text; }
    );
    if (result.kind !== "ok") return result;
    const pearls: ChunkV3Result["pearls"] = [];
    const counts = { schema_validation: 0, invalid_evidence: 0 };
    for (const raw of result.data.pearls) {
      const parsed = NativeChunkPearlV3Schema.safeParse(raw);
      if (!parsed.success) {
        counts.schema_validation++;
        continue;
      }
      try {
        pearls.push(...groundPearls([parsed.data], chunk.sourceSegments));
      } catch {
        counts.invalid_evidence++;
      }
    }
    const itemLosses: ChunkPearlItemLoss[] = [];
    for (const reason of ["schema_validation", "invalid_evidence"] as const) {
      if (counts[reason]) itemLosses.push({ kind: "pearl", reason, count: counts[reason] });
    }
    if (itemLosses.length) {
      await captureFailedVisibleResponse({
        stage: "chunk", failureKind: counts.schema_validation ? "schema_validation" : "invalid_evidence",
        parserInputText: visibleText, jsonSchema,
      }, this.options.onFailedVisibleResponse);
      if (pearls.length === 0 && result.data.units.length === 0) {
        return {
          kind: "skipped", reason: counts.schema_validation ? "parse_error" : "invalid_evidence",
          detail: `Discarded ${counts.schema_validation + counts.invalid_evidence} invalid pearl(s); no valid study items remained`,
        };
      }
    }
    return { kind: "ok", data: { ...result.data, pearls }, ...(itemLosses.length ? { itemLosses } : {}) };
  }

  async runMergeV3(pearls: readonly ChunkPearlV3[], model: string): Promise<AnalysisOutcome<MergeV3Result>> {
    const candidates = createPearlCandidates(pearls);
    const result = await this.runStructured(MERGE_V3_SYSTEM_PROMPT, buildMergeV3UserPrompt(candidates), ReferencedMergeV3ResultSchema, MERGE_V3_JSON_SCHEMA, model, ANALYSIS_MAX_TOKENS, "merge");
    if (result.kind !== "ok") return result;
    try {
      return { kind: "ok", data: materializePearlSelection(candidates, result.data.selections, result.data.themes) };
    } catch {
      return { kind: "skipped", reason: "invalid_evidence", detail: "Synthesis references must cover every distinct source pearl exactly once and use valid theme references" };
    }
  }
}

/**
 * V3-D D1: deterministic domain-shaped overlay for FakeAnalysisClient's
 * primary unit — mirrors each lens's "which fields this domain fills in"
 * without ever hitting the network. Purely a function of (domain, label,
 * chunk.index) so two runs over the same input produce byte-identical
 * output, matching this class's own doc comment below.
 *
 * Phase 5 "Lens registry": `domain` is a plain string now (any lens id, not
 * just the original five), so this switch needs a `default` — an unknown/
 * future/generated lens id falls back to the same "no overlay" behavior as
 * "generic" rather than erroring.
 */
function fakeOverlayFor(domain: Domain, label: string, chunk: TranscriptChunk): UnitOverlay {
  switch (domain) {
    case "biology":
      return {
        levelOfOrganization: chunk.index % 2 === 0 ? "cell" : "organ system",
        mechanismType: "feedback loop",
        entities: [label],
      };
    case "history":
      return {
        sourceType: chunk.index % 2 === 0 ? "primary" : "secondary",
        causationType: "structural",
        actors: [label],
        perspectiveFlag: "single-perspective",
      };
    case "music":
      return {
        schema: label,
        notation: `Notation sketch for "${label}"`,
        keyContext: chunk.index % 2 === 0 ? "C major" : "A minor",
      };
    case "physical_skill":
      return {
        triggers: [`opponent posture at ${formatTimestamp(chunk.startSec)}`],
        failureModes: [`losing ${label.toLowerCase()}`],
        drillPairing: `Drill: isolate ${label}`,
      };
    case "clinical":
      return {
        drugClass: chunk.index % 2 === 0 ? "beta blocker" : "ACE inhibitor",
        genericName: label,
        route: chunk.index % 2 === 0 ? "PO" : "IV",
        normalRange: "60-100 bpm",
        nclexCategory: "pharmacological therapies",
      };
    case "generic":
    default:
      return {};
  }
}

/**
 * Deterministic fake client — no network call, no API key required. Used when
 * `STUDYLOOP_FAKE_ANALYSIS=1` (see routes/analyze.ts), and directly injectable
 * in tests. Derives pearls/concepts from the chunk's own text so output still
 * varies sensibly across a real transcript, without any randomness (two runs
 * over the same input produce byte-identical output).
 */
export class FakeAnalysisClient implements AnalysisLLMClient, AnalysisLLMClientV3 {
  async runChunk(chunk: TranscriptChunk, _model?: string): Promise<AnalysisOutcome<ChunkResult>> {
    const mid = chunk.startSec + (chunk.endSec - chunk.startSec) / 2;
    const words = chunk.text.replace(/\[[^\]]*\]/g, "").trim().split(/\s+/).filter(Boolean);
    const labelSeed = words.slice(0, 6).join(" ").trim();
    const label = (labelSeed || `Segment at ${formatTimestamp(mid)}`).slice(0, 60);
    const importance: 1 | 2 | 3 = (((chunk.index % 3) + 1) as 1 | 2 | 3);
    return {
      kind: "ok",
      data: {
        pearls: [
          {
            t: Math.round(mid),
            label,
            insight: `A notable point comes up around ${formatTimestamp(mid)}, worth revisiting.`,
            importance,
          },
        ],
        concepts: [
          {
            title: labelSeed ? `Topic: ${labelSeed.slice(0, 40)}` : `Topic at ${formatTimestamp(chunk.startSec)}`,
            summary: `Covers the material discussed between ${formatTimestamp(chunk.startSec)} and ${formatTimestamp(chunk.endSec)}.`,
            body: `A closer look at this segment, walking through the key points raised between ${formatTimestamp(chunk.startSec)} and ${formatTimestamp(chunk.endSec)}.`,
            anchorSeconds: [chunk.startSec],
          },
        ],
      },
    };
  }

  async runMerge(pearls: readonly ChunkPearl[], concepts: readonly ChunkConcept[], _model?: string): Promise<AnalysisOutcome<MergeResult>> {
    const dedupedConcepts = new Map<string, ChunkConcept>();
    for (const c of concepts) {
      const existing = dedupedConcepts.get(c.title);
      if (existing) {
        existing.anchorSeconds = [...new Set([...existing.anchorSeconds, ...c.anchorSeconds])].sort((a, b) => a - b);
      } else {
        dedupedConcepts.set(c.title, { ...c, anchorSeconds: [...c.anchorSeconds] });
      }
    }
    const dedupedPearls = new Map<string, ChunkPearl>();
    for (const p of pearls) {
      const key = p.label;
      const existing = dedupedPearls.get(key);
      if (!existing || p.t < existing.t) dedupedPearls.set(key, p);
    }
    return {
      kind: "ok",
      data: {
        pearls: [...dedupedPearls.values()].sort((a, b) => a.t - b.t),
        concepts: [...dedupedConcepts.values()],
        themes: [
          {
            title: "Overarching theme",
            body: "A synthesized, whole-video takeaway drawn from the pearls and concepts above.",
          },
        ],
      },
    };
  }

  // --- V3-B B1: typed-spine methods (also deterministic, no randomness) ----

  /**
   * Phase 9 "Lens autogeneration": route-level tests need a way to exercise
   * the "none of the loaded lenses fit" path without a real LLM — a
   * transcript sample containing this marker (followed by a free-text
   * subject up to the next newline) makes the fake router respond exactly
   * as if a real model had judged no lens fits. Never matches real
   * transcript text (it's an unmistakably synthetic string).
   */
  static readonly FAKE_UNKNOWN_SUBJECT_TRIGGER = "STUDYLOOP_FAKE_UNKNOWN_SUBJECT:";

  /** Simple keyword-count heuristic — deterministic, no network call, mirrors the real router's classification without needing a model. Phase 5 "Lens registry": `clinical` keywords added alongside the original five — any domain string not covered here (a future/generated lens with no keyword list) simply never wins the count and the default "generic" is kept. */
  async runRouter(sampleText: string, _model?: string): Promise<AnalysisOutcome<RouterResult>> {
    const triggerIndex = sampleText.indexOf(FakeAnalysisClient.FAKE_UNKNOWN_SUBJECT_TRIGGER);
    if (triggerIndex !== -1) {
      const rest = sampleText.slice(triggerIndex + FakeAnalysisClient.FAKE_UNKNOWN_SUBJECT_TRIGGER.length);
      const subject = (rest.split("\n")[0] ?? "").trim() || "unknown subject";
      return { kind: "ok", data: { domain: "generic", noneFit: true, subject } };
    }
    const lower = sampleText.toLowerCase();
    const keywordsByDomain: Record<string, string[]> = {
      biology: ["cell", "organism", "enzyme", "protein", "mechanism", "biology", "dna", "tissue", "membrane"],
      history: ["century", "war", "empire", "revolution", "treaty", "historian", "era", "dynasty"],
      music: ["chord", "scale", "note", "melody", "rhythm", "harmony", "key signature", "cadence"],
      physical_skill: ["grip", "stance", "technique", "drill", "posture", "balance", "guard", "submission", "takedown"],
      clinical: ["patient", "nurse", "nursing", "dosage", "medication", "diagnosis", "vital signs", "nclex", "contraindication", "assessment"],
    };
    let best: Domain = "generic";
    let bestCount = 0;
    for (const [domain, keywords] of Object.entries(keywordsByDomain)) {
      const count = keywords.reduce((sum, kw) => sum + (lower.includes(kw) ? 1 : 0), 0);
      if (count > bestCount) {
        best = domain;
        bestCount = count;
      }
    }
    return { kind: "ok", data: { domain: best } };
  }

  async runChunkV3(chunk: TranscriptChunk, domain: Domain, _model?: string, slideContext?: string): Promise<AnalysisOutcome<ChunkV3Result>> {
    const mid = chunk.startSec + (chunk.endSec - chunk.startSec) / 2;
    const words = chunk.text.replace(/\[[^\]]*\]/g, "").trim().split(/\s+/).filter(Boolean);
    const labelSeed = words.slice(0, 6).join(" ").trim();
    const primaryLabel = (labelSeed || `Segment at ${formatTimestamp(mid)}`).slice(0, 60);
    const secondaryLabel = `Example: ${primaryLabel}`.slice(0, 60);
    const unitTypes: UnitType[] = ["CLAIM", "MECHANISM", "PROCEDURE", "EXAMPLE", "BOUNDARY"];
    const primaryType = unitTypes[chunk.index % unitTypes.length];
    const importance: 1 | 2 | 3 = (((chunk.index % 3) + 1) as 1 | 2 | 3);
    // Confidence cycles through a band straddling the 0.6 low-confidence
    // threshold (SPEC B3: "low-confidence (<0.6) edges do not affect
    // ordering") so both branches of that rule are exercisable in fake mode.
    const confidence = Math.round((0.5 + (chunk.index % 5) * 0.08) * 100) / 100;
    const leadQuote = words.slice(0, 12).join(" ") || primaryLabel;
    const tailQuote = words.slice(-12).join(" ") || secondaryLabel;
    // V3-D D2: every third chunk's primary unit is flagged threshold — deterministic (no randomness), and frequent enough that a short fake-mode transcript still exercises the REINFORCE-step/priority-scheduling paths.
    const threshold = chunk.index % 3 === 0;
    // Phase 6 "Slide-text channel": deterministic (no network, no randomness)
    // evidence signal — only set when this chunk actually got a slide
    // context block, cycling through "slides"/"both" so fake mode exercises
    // both non-default branches without ever claiming "transcript" is wrong.
    const primaryEvidence: UnitEvidence | undefined = slideContext ? (chunk.index % 2 === 0 ? "both" : "slides") : undefined;
    // ANLZ-02: every fourth chunk's primary unit is flagged enrichment — deterministic (no randomness), index 0 always flagged so a short fake transcript always exercises the true branch.
    const enrichment: true | undefined = chunk.index % 4 === 0 ? true : undefined;
    return {
      kind: "ok",
      data: {
        pearls: [
          {
            t: Math.round(mid),
            label: primaryLabel,
            insight: `A notable point comes up around ${formatTimestamp(mid)}, worth revisiting.`,
            importance,
            unitLabel: primaryLabel,
            // ANLZ-02: same deterministic cadence as the primary unit's
            // enrichment flag above, so a fake run always produces at least
            // one flagged pearl (chunk.index 0 always flagged).
            enrichment,
          },
        ],
        units: [
          {
            type: primaryType,
            label: primaryLabel,
            summary: `Covers the material discussed between ${formatTimestamp(chunk.startSec)} and ${formatTimestamp(chunk.endSec)}.`,
            body: `A closer look at this segment, walking through the key points raised between ${formatTimestamp(chunk.startSec)} and ${formatTimestamp(chunk.endSec)}.`,
            anchors: [{ t: chunk.startSec, quote: leadQuote }],
            confidence,
            overlay: fakeOverlayFor(domain, primaryLabel, chunk),
            threshold,
            evidence: primaryEvidence,
            enrichment,
          },
          {
            type: "EXAMPLE",
            label: secondaryLabel,
            summary: `A concrete example illustrating "${primaryLabel}".`,
            body: `An example drawn from around ${formatTimestamp(chunk.endSec)} that illustrates the point above.`,
            anchors: [{ t: chunk.endSec, quote: tailQuote }],
            confidence: Math.min(1, confidence + 0.1),
            threshold: false,
          },
        ],
        edges: [
          {
            sourceLabel: secondaryLabel,
            targetLabel: primaryLabel,
            type: "EXAMPLE_OF",
            quote: tailQuote,
            confidence,
          },
        ],
      },
    };
  }

  async runMergeV3(pearls: readonly ChunkPearlV3[], _model?: string): Promise<AnalysisOutcome<MergeV3Result>> {
    const candidates = createPearlCandidates(pearls);
    return {
      kind: "ok",
      data: materializePearlSelection(candidates, candidates.map(({ id, pearl }) => ({ id, importance: pearl.importance })),
        candidates.length ? [{ titleId: candidates[0].id, pearlIds: [candidates[0].id] }] : []),
    };
  }
}

let injectedClientForTests: AnalysisLLMClient | null = null;

/** Test-only: force `resolveAnalysisClient` to return a fake/spy implementation. */
export function __setAnalysisClientForTests(client: AnalysisLLMClient | null): void {
  injectedClientForTests = client;
}

export class NoApiKeyError extends Error {
  constructor() {
    super("No API key configured for the selected LLM provider");
    this.name = "NoApiKeyError";
  }
}

/**
 * Auth accepted by the resolvers below: a full ProviderAuth (routes pass the
 * result of lib/providers.ts's resolveProviderAuth), a bare string treated as
 * an Anthropic API key (back-compat with older callers/tests), or null (no
 * credential — throws NoApiKeyError outside fake/test mode).
 */
export type LLMClientAuth = string | ProviderAuth | null;

function callerFromAuth(auth: string | ProviderAuth): StructuredLLMCaller {
  const resolved: ProviderAuth = typeof auth === "string" ? { provider: "anthropic", mode: "api-key", apiKey: auth } : auth;
  return createStructuredCaller(resolved, {
    purpose: "analysis",
    onDiagnostics: (diagnostics) => console.info("[analysis-provider]", JSON.stringify(diagnostics)),
  });
}

/**
 * Resolves which LLM client an analyze run should use: a test-injected fake
 * (highest priority — never touches env/network from a test), then the
 * deterministic fake when `STUDYLOOP_FAKE_ANALYSIS=1` (dev/demo mode — no key
 * required), then the real provider-backed client (throws NoApiKeyError if
 * `auth` is null; callers should have already gated on this — see
 * routes/analyze.ts's `evaluateAnalyzeGuard`).
 */
export function resolveAnalysisClient(auth: LLMClientAuth): AnalysisLLMClient {
  if (injectedClientForTests) return injectedClientForTests;
  if (process.env.STUDYLOOP_FAKE_ANALYSIS === "1") return new FakeAnalysisClient();
  if (!auth) throw new NoApiKeyError();
  return new LLMAnalysisClient(callerFromAuth(auth));
}

let injectedClientForTestsV3: AnalysisLLMClientV3 | null = null;

/** Test-only: force `resolveAnalysisClientV3` to return a fake/spy implementation — decoupled from `__setAnalysisClientForTests` (see AnalysisLLMClientV3's doc comment for why). */
export function __setAnalysisClientV3ForTests(client: AnalysisLLMClientV3 | null): void {
  injectedClientForTestsV3 = client;
}

/**
 * V3-B B1 counterpart to `resolveAnalysisClient` — same priority order,
 * resolving the typed-spine interface instead. Phase 5 "Lens registry":
 * `dataDir` (default "" — harmless: repo lenses load regardless, only a
 * user-authored lens override would be missed) is threaded into the real
 * client so its router/chunk prompts are built from the actual lens
 * registry rather than a hardcoded five-domain list.
 */
export function resolveAnalysisClientV3(auth: LLMClientAuth, dataDir: string = ""): AnalysisLLMClientV3 {
  if (injectedClientForTestsV3) return injectedClientForTestsV3;
  if (process.env.STUDYLOOP_FAKE_ANALYSIS === "1") return new FakeAnalysisClient();
  if (!auth) throw new NoApiKeyError();
  return new LLMAnalysisClient(callerFromAuth(auth), dataDir);
}

export function isFakeAnalysisMode(): boolean {
  return (
    injectedClientForTests !== null || injectedClientForTestsV3 !== null || process.env.STUDYLOOP_FAKE_ANALYSIS === "1"
  );
}

// --- Concept id assignment (deterministic, not model-generated) -------------

function slugifyTitle(title: string): string {
  const base = title
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return base || "concept";
}

/** Assigns stable, unique ids to merged concepts (slug of the title, deduped with -2/-3/... suffixes). */
export function assignConceptIds(concepts: readonly ChunkConcept[]): AnalysisConcept[] {
  const seen = new Map<string, number>();
  return concepts.map((c) => {
    const base = slugifyTitle(c.title);
    const count = (seen.get(base) ?? 0) + 1;
    seen.set(base, count);
    const id = count === 1 ? base : `${base}-${count}`;
    return {
      id,
      title: c.title,
      summary: c.summary,
      body: c.body,
      anchors: c.anchorSeconds.map((t) => ({ t })),
    };
  });
}

// --- Orchestration -------------------------------------------------------------

export interface AnalysisJobParams {
  segments: readonly TranscriptSegment[];
  model: string;
  client: AnalysisLLMClient;
  onProgress?: (pct: number) => void;
  /** Provenance to stamp on the resulting analysis.json (default "model" — see AnalysisSchema). */
  source?: AnalysisSource;
}

export class AnalysisRunError extends Error {}

/**
 * Runs the full chunk -> per-chunk-extract -> merge pipeline. Per-chunk
 * refusal/max_tokens/parse failures are logged and skipped (SPEC: "skip
 * chunk with warning, never abort whole run") — the run only fails outright
 * if every chunk was skipped (nothing to merge) or the merge call itself
 * fails.
 */
export async function runAnalysisJob(params: AnalysisJobParams): Promise<Analysis> {
  const chunks = chunkTranscript(params.segments);
  if (chunks.length === 0) {
    throw new AnalysisRunError("Transcript has no content to analyze");
  }

  const collectedPearls: ChunkPearl[] = [];
  const collectedConcepts: ChunkConcept[] = [];
  let succeeded = 0;
  const skippedDetails: string[] = [];

  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i];
    // eslint-disable-next-line no-await-in-loop -- chunks are analyzed sequentially by design (progress reporting, bounded concurrency to the API)
    const outcome = await params.client.runChunk(chunk, params.model);
    if (outcome.kind === "ok") {
      succeeded++;
      collectedPearls.push(...outcome.data.pearls);
      collectedConcepts.push(...outcome.data.concepts);
    } else {
      const warning = `chunk ${i} (${formatTimestamp(chunk.startSec)}–${formatTimestamp(chunk.endSec)}) skipped: ${outcome.reason} — ${outcome.detail}`;
      skippedDetails.push(warning);
      // eslint-disable-next-line no-console
      console.warn(`[analysis] ${warning}`);
    }
    params.onProgress?.(Math.round(((i + 1) / (chunks.length + 1)) * 100));
  }

  if (succeeded === 0) {
    throw new AnalysisRunError(
      `All ${chunks.length} transcript chunk(s) were skipped — no analysis could be produced. ${skippedDetails.join("; ")}`
    );
  }

  const merge = await params.client.runMerge(collectedPearls, collectedConcepts, params.model);
  if (merge.kind !== "ok") {
    throw new AnalysisRunError(`Merge pass failed (${merge.reason}): ${merge.detail}`);
  }
  params.onProgress?.(100);

  return {
    generatedAt: new Date().toISOString(),
    model: params.model,
    version: 2,
    source: params.source ?? "model",
    pearls: merge.data.pearls,
    concepts: assignConceptIds(merge.data.concepts),
    themes: merge.data.themes,
  };
}

// --- V3-B B1: deterministic typed-spine merge (label-fingerprint) ----------

/**
 * Same slug shape as slugifyTitle, but returns "" for a label with no
 * alphanumeric characters instead of a "concept" fallback — callers decide
 * how to handle that case (see mergeUnitsByFingerprint). Exported for reuse
 * by lib/conceptRegistry.ts (V3-D D3), which fingerprints unit labels the
 * same way for cross-video identity matching.
 */
export function fingerprintLabel(label: string): string {
  return label
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function average(values: readonly number[]): number {
  return values.reduce((sum, v) => sum + v, 0) / values.length;
}

/**
 * SPEC B1: "Merge pass dedups by label-fingerprint, averages confidence,
 * keeps all anchors." Deterministic (no LLM call) — groups raw chunk units by
 * a slugified label, then per group: the most-common unit type wins (ties go
 * to the first occurrence), the longest summary/body is kept (a proxy for
 * "most complete"), anchors are unioned and deduped by timestamp, and
 * confidence is the arithmetic mean across the group. A label with no
 * alphanumeric characters at all gets its own synthetic, never-colliding
 * fingerprint (`unit-<n>`) rather than silently merging every such unit into
 * one — mirrors assignConceptIds' "concept" fallback, but without the false
 * merge that reusing one shared fallback string would cause here.
 */
/**
 * V3-D D1: merges a fingerprint-group's raw `overlay` objects into one —
 * scalar fields keep the first non-empty value across the group, array
 * fields union (deduped). Groups with no overlay content on any member (the
 * common case — most units don't populate overlay at all, and the generic
 * domain never does) return `{}`, which mergeUnitsByFingerprint below
 * converts to `undefined` rather than persisting an empty object.
 */
function mergeOverlayFields(group: readonly ChunkUnitRaw[]): UnitOverlay {
  const overlays = group.map((g) => g.overlay).filter((o): o is UnitOverlay => o !== undefined);
  const result: UnitOverlay = {};
  for (const key of OVERLAY_STRING_KEYS) {
    const value = overlays.map((o) => o[key]).find((v) => Boolean(v?.trim()));
    if (value) result[key] = value;
  }
  for (const key of OVERLAY_ARRAY_KEYS) {
    // Empty-string entries INSIDE an array survived the old union — models
    // emit `["", "bradycardia"]`-style fillers (2026-08-08 real-lecture
    // proof) — so filter them the same way scalar "" is already dropped.
    const union = [...new Set(overlays.flatMap((o) => o[key] ?? []).filter((v) => v.trim() !== ""))];
    if (union.length > 0) result[key] = union;
  }
  return result;
}

/**
 * Real-lecture proof finding (2026-08-08): models fill overlay fields the
 * resolved lens never declared (the prompt says "which ones to fill in is
 * named by the lens below — leave the rest as '' or []", but instruction
 * alone doesn't hold). Enforce it server-side: keep only the lens's own
 * `overlayFields` keys; an overlay emptied by the scrub collapses back to
 * `undefined`, same as mergeUnitsByFingerprint's `{}` rule.
 */
export function scrubOverlayToLens(units: readonly AnalysisUnit[], declaredKeys: ReadonlySet<string>): AnalysisUnit[] {
  return units.map((u) => {
    if (!u.overlay) return u;
    const scrubbed: UnitOverlay = {};
    for (const [key, value] of Object.entries(u.overlay)) {
      if (declaredKeys.has(key)) (scrubbed as Record<string, unknown>)[key] = value;
    }
    return { ...u, overlay: Object.keys(scrubbed).length > 0 ? scrubbed : undefined };
  });
}

/**
 * Phase 4 "Cluster unit type": unions a fingerprint-group's raw `members`
 * arrays, deduped by (case/whitespace-insensitive) label — first occurrence
 * wins, same "identify duplicates, keep the first" rule the rest of this
 * merge already applies to anchors. Capped at CLUSTER_MAX_MEMBERS
 * defensively (schema enforces 2..12 on the final unit; this keeps the
 * pre-schema value from ever exceeding it in the first place).
 */
function mergeClusterMembers(group: readonly ChunkUnitRaw[]): ClusterMember[] {
  const seen = new Map<string, ClusterMember>();
  for (const g of group) {
    for (const m of g.members ?? []) {
      const key = m.label.trim().toLowerCase();
      if (key && !seen.has(key)) seen.set(key, m);
    }
  }
  return [...seen.values()].slice(0, CLUSTER_MAX_MEMBERS);
}

/**
 * Phase 4: resolves the final (type, members) pair for a fingerprint group
 * whose majority-vote type is CLUSTER. The common case just merges members
 * and keeps CLUSTER; the rare edge case — overlapping/duplicate chunks whose
 * combined, deduped member set collapses below CLUSTER_MIN_MEMBERS — demotes
 * the unit to the group's next most-common NON-cluster type (CLAIM if the
 * group has none) rather than ever persisting a CLUSTER unit that would fail
 * AnalysisUnitSchema's members bound the next time analysis.json is read
 * (routes/review.ts, routes/analyze.ts, etc. all `AnalysisSchema.safeParse`
 * the whole file — one malformed unit would make the ENTIRE analysis
 * unreadable, not just that one unit).
 */
function resolveClusterType(group: readonly ChunkUnitRaw[]): { type: UnitType; members: ClusterMember[] | undefined } {
  const merged = mergeClusterMembers(group);
  if (merged.length >= CLUSTER_MIN_MEMBERS) return { type: "CLUSTER", members: merged };

  const nonClusterCounts = new Map<UnitType, number>();
  for (const g of group) {
    if (g.type !== "CLUSTER") nonClusterCounts.set(g.type, (nonClusterCounts.get(g.type) ?? 0) + 1);
  }
  let bestType: UnitType = "CLAIM";
  let bestCount = 0;
  for (const [type, count] of nonClusterCounts) {
    if (count > bestCount) {
      bestType = type;
      bestCount = count;
    }
  }
  return { type: bestType, members: undefined };
}

/**
 * Phase 6 "Slide-text channel": merges a fingerprint-group's raw `evidence`
 * values into one — "both" if the group has support for both transcript and
 * slides (across separate raw units, not just a single "both" value),
 * "slides" if only slide-attributed, "transcript" if only transcript-
 * attributed, and `undefined` (collapses to the "transcript" default via
 * `effectiveEvidence`) when nothing in the group ever set the field at all —
 * mirrors mergeOverlayFields' "don't persist a value nobody actually emitted"
 * rule above.
 */
function mergeEvidence(group: readonly { evidence?: UnitEvidence }[]): UnitEvidence | undefined {
  const values = group.map((g) => g.evidence).filter((v): v is UnitEvidence => v !== undefined);
  if (values.length === 0) return undefined;
  const hasSlides = values.some((v) => v === "slides" || v === "both");
  const hasTranscript = values.some((v) => v === "transcript" || v === "both");
  if (hasSlides && hasTranscript) return "both";
  return hasSlides ? "slides" : "transcript";
}

export function mergeUnitsByFingerprint(units: readonly ChunkUnitRaw[]): AnalysisUnit[] {
  const order: string[] = [];
  const groups = new Map<string, ChunkUnitRaw[]>();
  let emptyCounter = 0;
  for (const u of units) {
    const slug = fingerprintLabel(u.label);
    const fp = slug || `unit-${emptyCounter++}`;
    if (!groups.has(fp)) {
      groups.set(fp, []);
      order.push(fp);
    }
    groups.get(fp)!.push(u);
  }
  return order.map((fp) => {
    const group = groups.get(fp)!;
    const typeCounts = new Map<UnitType, number>();
    for (const g of group) typeCounts.set(g.type, (typeCounts.get(g.type) ?? 0) + 1);
    let bestType = group[0].type;
    let bestCount = 0;
    for (const [type, count] of typeCounts) {
      if (count > bestCount) {
        bestType = type;
        bestCount = count;
      }
    }
    const summary = group.reduce((a, b) => (b.summary.length > a.summary.length ? b : a)).summary;
    const body = group.reduce((a, b) => (b.body.length > a.body.length ? b : a)).body;
    const anchorByT = new Map<number, string>();
    for (const g of group) for (const a of g.anchors) if (!anchorByT.has(a.t)) anchorByT.set(a.t, a.quote);
    const anchors = [...anchorByT.entries()].sort((a, b) => a[0] - b[0]).map(([t, quote]) => ({ t, quote }));
    const mergedOverlay = mergeOverlayFields(group);
    // Phase 4: only resolve cluster members when the majority-vote type is
    // actually CLUSTER — a group where CLUSTER lost the vote just drops any
    // stray `members` a minority raw unit carried, same as any other field
    // that only makes sense on the winning type.
    const { type: finalType, members } = bestType === "CLUSTER" ? resolveClusterType(group) : { type: bestType, members: undefined };
    return {
      id: fp,
      type: finalType,
      label: group[0].label,
      summary,
      body,
      anchors,
      confidence: average(group.map((g) => g.confidence)),
      // V3-D D1/D2: overlay collapses to undefined rather than `{}` (nothing
      // for the Advanced fold to show); threshold is true if ANY unit in the
      // group was flagged (never "average away" a threshold signal). ANLZ-02
      // enrichment follows the same never-average-away rule as threshold,
      // but collapses to undefined (not false) when nothing in the group
      // ever set it — same "don't persist a value nobody actually emitted"
      // rule mergeEvidence/mergeOverlayFields already follow.
      overlay: Object.keys(mergedOverlay).length > 0 ? mergedOverlay : undefined,
      threshold: group.some((g) => g.threshold === true),
      // Phase 4: present only when finalType === "CLUSTER" (see resolveClusterType).
      members,
      // Phase 6: undefined (not "transcript") when nothing in the group ever set it — see mergeEvidence.
      evidence: mergeEvidence(group),
      // ANLZ-02: true | undefined, never false — a single flagged chunk emission
      // cannot be silently outvoted into looking lecture-derived.
      enrichment: group.some((g) => g.enrichment === true) ? true : undefined,
    };
  });
}

/**
 * Resolves raw chunk edges' sourceLabel/targetLabel against the final
 * (post-merge) unit id set via the same fingerprint function, deduping by
 * (source, target, type) and averaging confidence — same "label-fingerprint
 * + averages confidence" rule as units. Edges whose source or target doesn't
 * resolve to a known unit (a model referencing a unit that got filtered, or
 * a cross-chunk reference that was never in scope — SPEC: "Only emit edges
 * between two units both present in this same segment") or that would
 * self-loop are dropped rather than surfaced as broken data.
 */
/**
 * Real-lecture proof finding (2026-08-08): the model can emit the same fact
 * under two label VARIANTS — "tidal-volume-in-ac-mode" vs
 * "tidal-volume-setting-in-ac-mode" — which fingerprint differently, so
 * mergeUnitsByFingerprint keeps both and the doubled unit flows into
 * concepts and pearls. This second, deliberately conservative pass collapses
 * a pair only when ALL THREE hold: same final type, at least one shared
 * anchor timestamp (same `t`), and one label's fingerprint token set is a
 * proper subset of the other's. Genuinely distinct neighbors fail the
 * subset test (e.g. "patient-triggering-via-negative-pressure" vs
 * "ac-mode-trigger-and-volume-delivery" share an anchor but neither token
 * set contains the other) and are kept apart.
 *
 * The first-seen unit of a collapsed pair survives (stable ids — everything
 * downstream references unit ids); the absorbed unit contributes its
 * anchors, the longer summary/body, its threshold flag, its evidence, and
 * its ANLZ-02 enrichment flag. `aliases` maps each absorbed id to its
 * surviving id so edges and pearl unitIds can be remapped instead of
 * dangling.
 *
 * Real-lecture proof finding (2026-08-10, F-11, Phase 04.1-04): a
 * chunk-overlap near-duplicate can still escape this predicate even after
 * F-10's anchor-drift correction (correctAnalysisAnchors, 04.1-01/03) runs.
 * The observed pair — a MECHANISM unit id tokenizing to "vent" and a CLUSTER
 * unit id tokenizing to "ventilator", both stating "the first two [AC]
 * parameters affect CO2, the last two affect oxygenation" — is blocked by
 * TWO of the three conditions independently of anchor time: (a) the model
 * classified the same fact under two different unit types across its two
 * chunk calls, and (c) "vent"/"ventilator" are different literal tokens (no
 * stemming/fuzzy matching), so neither id's token set is a subset of the
 * other's. Condition (b) (shared exact anchor) does not independently save
 * the pair either — verified by running the real correction pass on the
 * pair's real quotes: the corrected/already-in-tolerance positions land
 * within a few seconds of each other but never exactly equal (server/test/
 * analysisV3.test.ts, "F-11 predicate-condition evidence").
 *
 * Disposition (D-01 item 3, CONTEXT.md): carried as a documented limitation,
 * not fixed. A token-alias normalization narrow enough to satisfy the
 * safety predicate (relax ONLY the id-token subset check, never type
 * equality or the shared-anchor requirement) would still leave this
 * specific pair un-merged, because condition (a) — type equality — blocks
 * it on its own, and relaxing type equality is explicitly out of scope: a
 * MECHANISM and a CLUSTER carry different payloads (`members` exists on one
 * and not the other; this function's collapse body has no defined semantics
 * for folding them), so a same-type-relaxation would put a
 * DOSAGE-into-CLAIM collapse one step away from the safety tier Phase 2
 * D-02 deliberately hardened. With no case in the existing corpus a
 * token-alias fix would actually resolve, adding one now would be a
 * speculative merge-semantics change on top of a locked guarantee (D-01)
 * for zero proven benefit — the narrowest-fix bar in D-01 item 3 is not
 * met, so the predicate below is left untouched. See 04.1-04-SUMMARY.md for
 * the full clause-by-clause evaluation.
 */
export function dedupeNearDuplicateUnits(units: readonly AnalysisUnit[]): { units: AnalysisUnit[]; aliases: Map<string, string> } {
  const tokensOf = (id: string) => new Set(id.split("-").filter(Boolean));
  const isProperSubset = (a: ReadonlySet<string>, b: ReadonlySet<string>) =>
    a.size < b.size && [...a].every((t) => b.has(t));

  const kept: AnalysisUnit[] = [];
  const aliases = new Map<string, string>();
  for (const unit of units) {
    const unitTokens = tokensOf(unit.id);
    const unitTs = new Set(unit.anchors.map((a) => a.t));
    const matchIdx = kept.findIndex((k) => {
      if (k.type !== unit.type) return false;
      if (!k.anchors.some((a) => unitTs.has(a.t))) return false;
      const keptTokens = tokensOf(k.id);
      return isProperSubset(unitTokens, keptTokens) || isProperSubset(keptTokens, unitTokens);
    });
    if (matchIdx === -1) {
      kept.push(unit);
      continue;
    }
    const survivor = kept[matchIdx];
    aliases.set(unit.id, survivor.id);
    const anchorByT = new Map<number, string>(survivor.anchors.map((a) => [a.t, a.quote]));
    for (const a of unit.anchors) if (!anchorByT.has(a.t)) anchorByT.set(a.t, a.quote);
    kept[matchIdx] = {
      ...survivor,
      summary: unit.summary.length > survivor.summary.length ? unit.summary : survivor.summary,
      body: unit.body.length > survivor.body.length ? unit.body : survivor.body,
      anchors: [...anchorByT.entries()].sort((a, b) => a[0] - b[0]).map(([t, quote]) => ({ t, quote })),
      confidence: Math.max(survivor.confidence, unit.confidence),
      threshold: survivor.threshold || unit.threshold,
      evidence: survivor.evidence === unit.evidence ? survivor.evidence : mergeEvidence([survivor, unit]),
      // ANLZ-02: OR survivor and absorbed, collapsing to undefined when neither was flagged — D-01 leaves the match predicate above untouched, this field is passenger data on the collapse.
      enrichment: survivor.enrichment === true || unit.enrichment === true ? true : undefined,
    };
  }
  return { units: kept, aliases };
}

/** Rewrites edge endpoints through dedupeNearDuplicateUnits' alias map, dropping self-loops and duplicate (source, target, type) rows the collapse creates. */
export function remapEdgeAliases(edges: readonly AnalysisEdge[], aliases: ReadonlyMap<string, string>): AnalysisEdge[] {
  if (aliases.size === 0) return [...edges];
  const seen = new Set<string>();
  const out: AnalysisEdge[] = [];
  for (const e of edges) {
    const source = aliases.get(e.source) ?? e.source;
    const target = aliases.get(e.target) ?? e.target;
    if (source === target) continue;
    const key = `${source}::${target}::${e.type}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ ...e, source, target });
  }
  return out;
}

export function mergeEdgesByFingerprint(edges: readonly ChunkEdgeRaw[], units: readonly AnalysisUnit[]): AnalysisEdge[] {
  const knownIds = new Set(units.map((u) => u.id));
  const order: string[] = [];
  const groups = new Map<string, ChunkEdgeRaw[]>();
  for (const e of edges) {
    const source = fingerprintLabel(e.sourceLabel);
    const target = fingerprintLabel(e.targetLabel);
    if (!knownIds.has(source) || !knownIds.has(target) || source === target) continue;
    const key = `${source}::${target}::${e.type}`;
    if (!groups.has(key)) {
      groups.set(key, []);
      order.push(key);
    }
    groups.get(key)!.push(e);
  }
  return order.map((key) => {
    const [source, target, type] = key.split("::") as [string, string, EdgeType];
    const group = groups.get(key)!;
    const quote = group.reduce((a, b) => (b.quote.length > a.quote.length ? b : a)).quote;
    return { source, target, type, quote, confidence: average(group.map((g) => g.confidence)) };
  });
}

/** SPEC B1: "pearls get unitId? linking them to a unit when applicable." Resolves a chunk pearl's unitLabel to a final unit id via the same fingerprint, or undefined if it's empty/unresolved. */
export function resolvePearlUnitId(unitLabel: string, knownUnitIds: ReadonlySet<string>): string | undefined {
  if (!unitLabel.trim()) return undefined;
  const fp = fingerprintLabel(unitLabel);
  return knownUnitIds.has(fp) ? fp : undefined;
}

/** Deterministic mirror of merged units into the legacy AnalysisConcept shape — see AnalysisSchema's doc comment for why v3 still populates `concepts`. */
export function unitsToConceptsMirror(units: readonly AnalysisUnit[]): AnalysisConcept[] {
  return units.map((u) => ({
    id: u.id,
    title: u.label,
    summary: u.summary,
    body: u.body,
    anchors: u.anchors.map((a) => ({ t: a.t })),
  }));
}

export interface AnalysisJobParamsV3 {
  segments: readonly TranscriptSegment[];
  model: string;
  client: AnalysisLLMClientV3;
  onProgress?: (pct: number) => void;
  /** Provenance to stamp on the resulting analysis.json (default "model" — see AnalysisSchema). */
  source?: AnalysisSource;
  /**
   * Phase 6 "Slide-text channel": this project's uploaded slide deck pages
   * (from slides.json, see lib/slides.ts), if any — absent/empty for a
   * project with no deck attached. Naively distributed across chunks by
   * index (see buildSlideContextBlock) rather than synced to actual
   * transcript timing; that's future work, not this slice.
   */
  slidePages?: readonly { page: number; text: string }[];
  /**
   * Phase 9 "Lens autogeneration": the project's dataDir — needed so a
   * generated lens can be persisted to `<dataDir>/lenses/<id>.json` and made
   * visible to THIS run (see lib/lenses.ts's generateAndPersistLens).
   * Defaults to "" (never attempts generation into a real dataDir, but also
   * never crashes an existing caller that doesn't pass one) so every
   * pre-Phase-9 test/call site keeps compiling and behaving unchanged.
   */
  dataDir?: string;
  /**
   * Phase 9: resolved once per analyze run by routes/analyze.ts (see
   * lib/lenses.ts's resolveLensGenerationClient) — `null`/absent simply means
   * "no generation available this run" (no credential, or the caller didn't
   * wire one up), which is treated identically to "generation failed": the
   * router's "none of the loaded lenses fit" verdict falls back to domain
   * "generic" rather than blocking the run.
   */
  lensGenerationClient?: LensGenerationLLMClient | null;
}

/**
 * V3-B B1: the typed-spine pipeline — one router call, then one typed
 * extraction call per chunk (same chunk count as v2's runAnalysisJob), then
 * a deterministic in-code merge for units/edges plus one LLM merge call for
 * pearls/themes. A router failure degrades to "generic" rather than aborting
 * the run (same "skip with warning, never abort" philosophy runAnalysisJob
 * already applies to individual chunks) — domain is a lens, not a
 * requirement, and the user can edit it afterward regardless.
 */
export async function runAnalysisJobV3(params: AnalysisJobParamsV3): Promise<Analysis> {
  const chunks = chunkTranscript(params.segments);
  if (chunks.length === 0) {
    throw new AnalysisRunError("Transcript has no content to analyze");
  }

  const sampleText = chunks
    .map((c) => c.text)
    .join("\n")
    .replace(/\[[^\]]*\]/g, "")
    .slice(0, 4000);
  const routerOutcome = await params.client.runRouter(sampleText, params.model);
  let domain: Domain = routerOutcome.kind === "ok" ? routerOutcome.data.domain : "generic";
  if (routerOutcome.kind !== "ok") {
    // eslint-disable-next-line no-console
    console.warn(`[analysis] router call skipped (${routerOutcome.reason} — ${routerOutcome.detail}); defaulting domain to "generic"`);
  } else if (routerOutcome.data.noneFit) {
    // Phase 9 "Lens autogeneration for unknown subjects": the router judged
    // no loaded lens fits — attempt exactly ONE lens-generation call (SPEC:
    // "generation happens at most once per analyze run" — this `else if`
    // branch itself is the enforcement: it can only be reached once, right
    // here, straight off the single router call above). Any failure at all
    // (no client available, LLM refusal/parse error, schema validation, disk
    // IO — all handled inside generateAndPersistLens) falls back to
    // "generic", never to the router's own best-guess `domain`, per SPEC's
    // literal wording ("on any failure ... fall back to generic").
    const subject = routerOutcome.data.subject?.trim();
    if (!subject) {
      // eslint-disable-next-line no-console
      console.warn(`[analysis] router reported noneFit with no usable subject label — defaulting domain to "generic"`);
      domain = "generic";
    } else if (!params.lensGenerationClient) {
      // eslint-disable-next-line no-console
      console.warn(`[analysis] router reported noneFit for subject "${subject}" but no lens-generation client is available — defaulting domain to "generic"`);
      domain = "generic";
    } else {
      const generated = await generateAndPersistLens({
        dataDir: params.dataDir ?? "",
        subject,
        client: params.lensGenerationClient,
        model: params.model,
      });
      if (generated) {
        domain = generated.id;
      } else {
        // eslint-disable-next-line no-console
        console.warn(`[analysis] lens generation failed for subject "${subject}" — defaulting domain to "generic"`);
        domain = "generic";
      }
    }
  }

  const collectedChunks: AnalysisChunkResult[] = [];
  let succeeded = 0;
  const skippedDetails: string[] = [];
  const skippedChunks: z.infer<typeof AnalysisCompletenessSchema>["skippedChunks"] = [];
  const itemLosses: NonNullable<z.infer<typeof AnalysisCompletenessSchema>["itemLosses"]> = [];

  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i];
    // Phase 6 "Slide-text channel": undefined when there's no deck (or
    // nothing landed in this chunk's mapped page range) — runChunkV3/
    // buildChunkV3SystemPrompt both treat undefined as "no slide context".
    const slideContext =
      params.slidePages && params.slidePages.length > 0
        ? buildSlideContextBlock(params.slidePages, i, chunks.length)
        : undefined;
    // eslint-disable-next-line no-await-in-loop -- chunks are analyzed sequentially by design (progress reporting, bounded concurrency to the API)
    const outcome = await params.client.runChunkV3(chunk, domain, params.model, slideContext);
    if (outcome.kind === "ok") {
      const losses = z.array(ChunkPearlItemLossSchema).safeParse(outcome.itemLosses ?? []);
      if (!losses.success || new Set(losses.data.map((loss) => `${loss.kind}:${loss.reason}`)).size !== losses.data.length) {
        throw new AnalysisRunError("Invalid chunk item-loss metadata");
      }
      for (const loss of losses.data) {
        // The host attaches the actual window. Clients cannot invent an index
        // or time range, including when empty transcript windows were skipped.
        itemLosses.push({ ...loss, index: i, startSec: chunk.startSec, endSec: chunk.endSec });
      }
      succeeded++;
      collectedChunks.push({ chunk, result: outcome.data });
    } else {
      const warning = `chunk ${i} (${formatTimestamp(chunk.startSec)}–${formatTimestamp(chunk.endSec)}) skipped: ${outcome.reason} — ${outcome.detail}`;
      skippedDetails.push(warning);
      skippedChunks.push({ index: i, startSec: chunk.startSec, endSec: chunk.endSec, reason: outcome.reason });
      // eslint-disable-next-line no-console
      console.warn(`[analysis] ${warning}`);
    }
    // +2 in the denominator: one slot already spent on the router call above, one reserved for the merge call below.
    params.onProgress?.(Math.round(((i + 1) / (chunks.length + 2)) * 100));
  }

  if (succeeded === 0) {
    throw new AnalysisRunError(
      `All ${chunks.length} transcript chunk(s) were skipped — no analysis could be produced. ${skippedDetails.join("; ")}`
    );
  }

  // Never splice fields or infer same-claim identity from similar labels.
  // Links resolve inside their original chunk before exact variants coalesce.
  let sourceMerge: ReturnType<typeof mergeAnalysisChunks>;
  try {
    sourceMerge = mergeAnalysisChunks(collectedChunks, params.segments);
  } catch (error) {
    if (error instanceof AnalysisUnitMergeError) throw new AnalysisRunError(error.message);
    throw error;
  }
  // Overlay scrub uses the SAME lens resolution the chunk prompts used, so
  // the fields kept are exactly the fields the lens told the model to fill.
  const analysisLens = resolveLensOrGeneric(params.dataDir ?? "", domain);
  const mergedUnits = scrubOverlayToLens(sourceMerge.units, new Set(analysisLens.overlayFields.map((f) => f.key)));
  const knownUnitIds = new Set(mergedUnits.map((u) => u.id));
  const mergedEdges = sourceMerge.edges;

  const merge = await params.client.runMergeV3(sourceMerge.pearls, params.model);
  if (merge.kind !== "ok") {
    throw new AnalysisRunError(`Merge pass failed (${merge.reason}): ${merge.detail}`);
  }
  params.onProgress?.(100);

  const finalPearlsPreCorrection: Pearl[] = merge.data.pearls.map((p) => {
    const resolved = resolvePearlUnitId(p.unitLabel, knownUnitIds);
    return {
      t: p.t,
      label: p.label,
      insight: p.insight,
      importance: p.importance,
      unitId: resolved,
      // ANLZ-02: field-by-field rebuild — a field not named here is silently
      // discarded even though it validated at the wire and survived the
      // merge call. undefined (not false) when the merge omitted it.
      enrichment: p.enrichment ? true : undefined,
      sourceAnchor: p.sourceAnchor,
    };
  });

  // Phase 04.1 D-01 item 2 (F-10, widened by 04.1-03): post-merge anchor
  // correction — cross-checks every unit anchor's claimed `t` against where
  // its own quote really occurs in the (F-09-deduped) caption stream
  // `params.segments` already holds, using the same matching machinery
  // `verifyAnchors` will later judge it against (D-03's oracle is not
  // tuned, it is satisfied). Runs ONCE after exact variant merging and lens
  // scrubbing. Native pearls already have exact cited segment times; legacy
  // pearls without sourceAnchor retain the existing linked-unit fallback.
  // The final evidence gate also verifies every new sourceAnchor. Takes only
  // `mergedUnits`/`finalPearlsPreCorrection` and `params.segments` — no
  // chunk index, no chunk count, no window bounds — so it cannot special-
  // case a chunk even by accident (RESEARCH's Open Question 1 was never
  // resolved either way; the design doesn't depend on the answer).
  const {
    analysis: corrected,
    corrections,
    unresolved,
    pearlCorrections,
    unresolvedPearls,
  } = correctAnalysisAnchors({ units: mergedUnits, pearls: finalPearlsPreCorrection }, params.segments);
  // An unlinked pearl has no quoted evidence from which to recover its time.
  // Fail before the route can replace a saved analysis; never guess or clamp it.
  if (unresolvedPearls.length > 0) {
    throw new AnalysisRunError(`Analysis contains ${unresolvedPearls.length} pearl(s) with unresolved timestamps`);
  }
  const correctedUnits = corrected.units ?? mergedUnits;
  const finalPearls = corrected.pearls ?? finalPearlsPreCorrection;

  logAnchorCorrectionSummary(corrections, unresolved, pearlCorrections, unresolvedPearls);

  const analysis: Analysis = {
    generatedAt: new Date().toISOString(),
    model: params.model,
    version: 3,
    source: params.source ?? "model",
    completeness: {
      status: skippedChunks.length || itemLosses.length ? "partial" : "complete",
      plannedChunks: chunks.length, successfulChunks: succeeded, skippedChunks,
      ...(itemLosses.length ? { itemLosses } : {}),
    },
    domain,
    pearls: finalPearls,
    concepts: unitsToConceptsMirror(correctedUnits),
    themes: merge.data.themes,
    units: correctedUnits,
    edges: mergedEdges,
  };
  try {
    assertAnalysisEvidence(analysis, params.segments);
  } catch (error) {
    if (error instanceof AnalysisEvidenceError) throw new AnalysisRunError(error.message);
    throw error;
  }
  return analysis;
}

/**
 * Phase 04.1-03 Task 2: per-run correction telemetry. Deliberately kept out
 * of the persisted schema (`AnalysisSchema` gains no field — no existing
 * analysis.json, downstream consumer, or existing test changes shape) and
 * emitted through the same `[analysis]` console.warn channel the pipeline
 * already uses for skipped chunks and router fallbacks. Silent when nothing
 * was corrected — a clean run produces zero correction log output. The
 * summary line's `anchor-correction:` prefix is stable and greppable (the
 * D-02 live re-run will want to capture it from the harness's server log).
 */
function logAnchorCorrectionSummary(
  corrections: readonly AnchorCorrection[],
  unresolved: readonly UnresolvedAnchor[],
  pearlCorrections: readonly PearlCorrection[],
  _unresolvedPearls: readonly UnresolvedPearl[]
): void {
  if (corrections.length === 0 && pearlCorrections.length === 0) return;

  const safetyTierCount = corrections.filter((c) => isSafetyTierUnitType(c.unitType)).length;
  // "unresolved" here counts unresolved QUOTES (unit anchors) specifically —
  // pearls carry no quote, so unresolvedPearls isn't folded into this count.
  // eslint-disable-next-line no-console
  console.warn(
    `[analysis] anchor-correction: units=${corrections.length} safetyTier=${safetyTierCount} pearls=${pearlCorrections.length} unresolved=${unresolved.length}`
  );
  for (const c of corrections) {
    // eslint-disable-next-line no-console
    console.warn(`[analysis] anchor-correction detail: unit=${c.unitId} type=${c.unitType} before=${c.before} after=${c.after}`);
  }
}

/** Stable content hash (first 8 hex chars of sha256) — used for overlay filenames (see lib/shareBundle.ts). */
export function shortHash(input: string): string {
  return crypto.createHash("sha256").update(input).digest("hex").slice(0, 8);
}
