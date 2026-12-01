import type { Analysis } from "./analysis.js";
import type { TranscriptSegmentInput } from "./models.js";
import { buildCaptionIndex, verifyAnchors } from "./anchorVerify.js";

/** Counts only: errors may reach a status endpoint or normal application log. */
export interface AnalysisEvidenceFailures {
  quoteNotFound: number;
  timeDrift: number;
  timestampOutOfRange: number;
  unanchoredTranscriptUnits: number;
  invalidSourceAnchors: number;
  duplicatePearlTimes: number;
  invalidMemberTimes: number;
}

export class AnalysisEvidenceError extends Error {
  constructor(readonly counts: AnalysisEvidenceFailures) {
    super(`Analysis evidence check failed: ${Object.entries(counts).filter(([, count]) => count > 0).map(([key, count]) => `${key}=${count}`).join(", ")}`);
    this.name = "AnalysisEvidenceError";
  }
}

/**
 * Last write-time check, after correction and synthesis. The established quote
 * oracle and its 15-second tolerance are unchanged. This establishes mechanical
 * provenance only: a quotation can exist while an interpretation is false.
 * Older pearls without sourceAnchor retain the oracle's range-only contract.
 */
export function assertAnalysisEvidence(analysis: Analysis, segments: readonly TranscriptSegmentInput[]): void {
  const report = verifyAnchors(analysis, buildCaptionIndex(segments));
  const counts: AnalysisEvidenceFailures = {
    quoteNotFound: report.violations.filter((v) => v.reason === "quote-not-found").length,
    timeDrift: report.violations.filter((v) => v.reason === "time-drift").length,
    timestampOutOfRange: report.violations.filter((v) => v.reason === "timestamp-out-of-range").length,
    unanchoredTranscriptUnits: (analysis.units ?? []).filter((unit) => unit.evidence !== "slides" && unit.anchors.length === 0).length,
    invalidSourceAnchors: 0,
    // The existing review store keys pearls by time. Never silently alias two
    // distinct claims or fabricate offsets to work around that identity model.
    duplicatePearlTimes: analysis.pearls.length - new Set(analysis.pearls.map((pearl) => pearl.t)).size,
    invalidMemberTimes: 0,
  };
  const end = segments.reduce((last, segment) => Math.max(last, segment.end), 0);
  for (const unit of analysis.units ?? []) {
    for (const member of unit.members ?? []) {
      if (member.anchorSec !== undefined && (!Number.isFinite(member.anchorSec) || member.anchorSec < 0 || member.anchorSec > end)) counts.invalidMemberTimes++;
    }
  }
  for (const pearl of analysis.pearls) {
    if (!Number.isFinite(pearl.t) || pearl.t < 0) counts.timestampOutOfRange++;
    if (!pearl.sourceAnchor) continue;
    const { segmentId, quote } = pearl.sourceAnchor;
    const segment = Number.isInteger(segmentId) && segmentId >= 0 ? segments[segmentId] : undefined;
    if (!segment || !quote.trim() || !segment.text.includes(quote) || pearl.t !== segment.start) counts.invalidSourceAnchors++;
  }
  if (Object.values(counts).some((count) => count > 0)) throw new AnalysisEvidenceError(counts);
}
