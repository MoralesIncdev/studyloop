import type { Analysis } from "./types";

/** Processing and validation losses are not a measure of semantic accuracy. */
export function partialAnalysisDetails(completeness: Analysis["completeness"]): string | null {
  if (completeness?.status !== "partial") return null;
  const processing = completeness.skippedChunks.length
    ? `${completeness.successfulChunks} of ${completeness.plannedChunks} sections processed.`
    : `${completeness.plannedChunks} section${completeness.plannedChunks === 1 ? "" : "s"} processed.`;
  const omitted = (completeness.itemLosses ?? []).reduce((total, item) => total + item.count, 0);
  return `${processing}${omitted ? ` ${omitted} proposed insight${omitted === 1 ? " was" : "s were"} omitted because validation failed.` : ""}`;
}
