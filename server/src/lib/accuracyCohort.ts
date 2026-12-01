// Read-only cohort checks. Mechanical fidelity is necessary, never sufficient,
// for the real-use accuracy gate: semantic and learner evidence stay separate.
import { z } from "zod";
import { AnalysisSchema, type Analysis } from "./analysis.js";
import { AttestationsFileSchema, type AttestationsFile } from "./attestation.js";
import { buildCaptionIndex, parseCaptionsFile, verifyAnchors, type AnchorVerifyReport } from "./anchorVerify.js";
import { ProjectSchema } from "./models.js";
import { deriveLiveCards } from "./review.js";

export const AccuracyManifestSchema = z.object({
  applicationCommit: z.string().regex(/^[a-f0-9]{7,40}$/i),
  cases: z.array(z.object({
    // Public opaque pseudonym supplied by the auditor. Syntax validation does
    // not classify private content; never use a private title or person here.
    caseId: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/),
    sourceId: z.string().trim().min(1).max(1000),
    cohort: z.enum(["holdout", "historical", "proof"]),
    projectDir: z.string().min(1),
  })).min(1).max(1000),
}).superRefine((manifest, ctx) => {
  if (new Set(manifest.cases.map((item) => item.caseId)).size !== manifest.cases.length) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "caseId must be unique", path: ["cases"] });
  }
});
export type AccuracyManifest = z.infer<typeof AccuracyManifestSchema>;
export type AccuracyCase = AccuracyManifest["cases"][number];

export interface ReviewGateResult {
  status: "PASS" | "FAIL";
  untouchedCards: number;
  attestedCards: number;
  expectedAttestedCards: number;
  dismissedCards: number;
  undoneCards: number;
  storedAttestationEntries: number;
  observedStoredDerivedCards: number;
  duplicateCardIdsByState: { untouched: number; attested: number; dismissed: number; undone: number; stored: number };
  scope: "pure_derivation_only_not_persisted_queue_or_learner_use";
}

export interface CaseAssessment {
  admission: { eligible: boolean; reasons: string[] };
  mechanicalVerdict: "PASS" | "FAIL" | "NOT_RUN";
  counts: { units: number; unitAnchors: number; edges: number; pearls: number; clusterMembers: number; safetyTierUnits: number };
  anchors: null | {
    toleranceSec: number;
    unitAnchorChecks: number;
    edgeQuoteChecks: number;
    pearlRangeChecks: number;
    quoteMatches: { exact: number; normalized: number };
    violations: { unit: number; edge: number; pearl: number; quoteNotFound: number; timeDrift: number; timestampOutOfRange: number };
  };
  reviewGate: ReviewGateResult | null;
  depthTierGate: { verdict: "HOLD"; missingEvidence: string[] };
}

const EMPTY_COUNTS: CaseAssessment["counts"] = { units: 0, unitAnchors: 0, edges: 0, pearls: 0, clusterMembers: 0, safetyTierUnits: 0 };
const SAFETY_TYPES = new Set(["DOSAGE", "CONTRAINDICATION", "LAB_VALUE", "PRIORITIZATION"]);
const MISSING_EVIDENCE = [
  "independent_semantic_and_safety_audit",
  "source_fact_coverage_and_omission_audit",
  "verified_generation_commit_provider_and_input_provenance",
  "genuine_learner_use_and_fresh_attestation_compile_cycle",
  "slide_provenance_and_cross_project_merge_audit",
];

export function excludedAssessment(reasons: string[]): CaseAssessment {
  return {
    admission: { eligible: false, reasons },
    mechanicalVerdict: "NOT_RUN",
    counts: { ...EMPTY_COUNTS },
    anchors: null,
    reviewGate: null,
    depthTierGate: { verdict: "HOLD", missingEvidence: [...MISSING_EVIDENCE] },
  };
}

function summarizeAnchors(report: AnchorVerifyReport): NonNullable<CaseAssessment["anchors"]> {
  const pearlViolations = report.violations.filter((v) => v.kind === "pearl").length;
  // The original oracle counts in-range pearls as "exact" despite checking no
  // quote. Keep its result unchanged, but separate those checks in this report.
  return {
    toleranceSec: report.toleranceSec,
    unitAnchorChecks: report.totals.units,
    edgeQuoteChecks: report.totals.edges,
    pearlRangeChecks: report.totals.pearls,
    quoteMatches: { exact: report.results.exact - (report.totals.pearls - pearlViolations), normalized: report.results.normalized },
    violations: {
      unit: report.violations.filter((v) => v.kind === "unit").length,
      edge: report.violations.filter((v) => v.kind === "edge").length,
      pearl: pearlViolations,
      quoteNotFound: report.violations.filter((v) => v.reason === "quote-not-found").length,
      timeDrift: report.violations.filter((v) => v.reason === "time-drift").length,
      timestampOutOfRange: report.violations.filter((v) => v.reason === "timestamp-out-of-range").length,
    },
  };
}

function checkReviewGate(project: z.infer<typeof ProjectSchema>, analysis: Analysis, stored: AttestationsFile): ReviewGateResult {
  const units = analysis.units ?? [];
  const at = "2000-01-01T00:00:00.000Z";
  const attested = Object.fromEntries(units.map((unit) => [unit.id, { status: "attested" as const, at }]));
  const dismissed = Object.fromEntries(units.map((unit) => [unit.id, { status: "dismissed" as const, userTake: "audit-only attempt", at }]));
  const derive = (entries: AttestationsFile) => deriveLiveCards(project, [], analysis, false, entries, new Set());
  const unitIds = new Set(units.map((unit) => unit.id));
  const expectedAttestedCards = units.reduce((n, unit) => n + (unit.type === "CLUSTER" ? unit.members?.length ?? 0 : 1), 0)
    + analysis.pearls.filter((pearl) => pearl.unitId !== undefined && unitIds.has(pearl.unitId)).length;
  // Separate empty input represents deletion/undo; no real files are mutated.
  const derived = { untouched: derive({}), attested: derive(attested), dismissed: derive(dismissed), undone: derive({}), stored: derive(stored) };
  const duplicateIds = (cards: ReturnType<typeof derive>) => cards.length - new Set(cards.map((card) => card.id)).size;
  const duplicateCardIdsByState = {
    untouched: duplicateIds(derived.untouched), attested: duplicateIds(derived.attested),
    dismissed: duplicateIds(derived.dismissed), undone: duplicateIds(derived.undone), stored: duplicateIds(derived.stored),
  };
  const untouchedCards = derived.untouched.length;
  const attestedCards = derived.attested.length;
  const dismissedCards = derived.dismissed.length;
  const undoneCards = derived.undone.length;
  return {
    status: untouchedCards === 0 && dismissedCards === 0 && undoneCards === 0 && attestedCards === expectedAttestedCards
      && Object.values(duplicateCardIdsByState).every((count) => count === 0) ? "PASS" : "FAIL",
    untouchedCards, attestedCards, expectedAttestedCards, dismissedCards, undoneCards,
    storedAttestationEntries: Object.keys(stored).length,
    observedStoredDerivedCards: derived.stored.length,
    duplicateCardIdsByState,
    scope: "pure_derivation_only_not_persisted_queue_or_learner_use",
  };
}

export function assessAccuracyCase(input: { project: unknown; analysis: unknown; captions: unknown; attestations?: unknown }): CaseAssessment {
  const project = ProjectSchema.safeParse(input.project);
  const analysis = AnalysisSchema.safeParse(input.analysis);
  const captions = (() => { try { return parseCaptionsFile(input.captions); } catch { return null; } })();
  const attestations = AttestationsFileSchema.safeParse(input.attestations ?? {});
  const reasons: string[] = [];
  if (!project.success) reasons.push("invalid_project_schema");
  if (!analysis.success) reasons.push("invalid_analysis_schema");
  if (!captions) reasons.push("invalid_captions_schema");
  if (!attestations.success) reasons.push("invalid_attestations_schema");
  if (!project.success || !analysis.success || !captions || !attestations.success) return excludedAssessment(reasons);

  const data = analysis.data;
  const raw = input.analysis as Record<string, unknown>;
  if (raw.version !== 3) reasons.push("requires_explicit_v3_analysis");
  if (raw.source !== "model") reasons.push("requires_explicit_model_provenance");
  if (!data.model.trim()) reasons.push("missing_model_identifier");
  if (!Number.isFinite(Date.parse(data.generatedAt))) reasons.push("invalid_generation_time");
  if (data.staleReason) reasons.push("stale_analysis");
  // This records chunk processing only. Legacy absence remains unknown;
  // explicitly partial output must not count as an admitted complete attempt.
  if (data.completeness?.status === "partial") reasons.push("partial_analysis");
  if (!captions.segments.length || !captions.segments.some((segment) => segment.text.trim())) reasons.push("empty_transcript");
  const units = data.units ?? [];
  if (!units.length) reasons.push("empty_units");
  if (units.some((unit) => !unit.id.trim())) reasons.push("empty_unit_id");
  const ids = new Set(units.map((unit) => unit.id));
  if (ids.size !== units.length) reasons.push("duplicate_unit_ids");
  if (units.some((unit) => !unit.anchors.length || unit.anchors.some((anchor) => !anchor.quote.trim()))) reasons.push("missing_or_blank_unit_anchor");
  if ((data.edges ?? []).some((edge) => !ids.has(edge.source) || !ids.has(edge.target))) reasons.push("invalid_edge_endpoint");
  if ((data.edges ?? []).some((edge) => !edge.quote.trim())) reasons.push("blank_edge_quote");
  if (data.pearls.some((pearl) => pearl.unitId !== undefined && !ids.has(pearl.unitId))) reasons.push("orphan_pearl_unit_link");
  const transcriptEnd = captions.segments.reduce((end, segment) => Math.max(end, segment.end), 0);
  if (units.some((unit) => unit.members?.some((member) => member.anchorSec !== undefined
    && (!Number.isFinite(member.anchorSec) || member.anchorSec > transcriptEnd)))) reasons.push("invalid_cluster_member_timestamp");
  const counts = {
    units: units.length,
    unitAnchors: units.reduce((n, unit) => n + unit.anchors.length, 0),
    edges: data.edges?.length ?? 0,
    pearls: data.pearls.length,
    clusterMembers: units.reduce((n, unit) => n + (unit.members?.length ?? 0), 0),
    safetyTierUnits: units.filter((unit) => SAFETY_TYPES.has(unit.type)).length,
  };
  if (reasons.length) return { ...excludedAssessment(reasons), counts };

  const oracle = verifyAnchors(data, buildCaptionIndex(captions.segments));
  const reviewGate = checkReviewGate(project.data, data, attestations.data);
  return {
    admission: { eligible: true, reasons: [] },
    mechanicalVerdict: oracle.violations.length === 0 && reviewGate.status === "PASS" ? "PASS" : "FAIL",
    counts,
    anchors: summarizeAnchors(oracle),
    reviewGate,
    depthTierGate: { verdict: "HOLD", missingEvidence: [...MISSING_EVIDENCE] },
  };
}
