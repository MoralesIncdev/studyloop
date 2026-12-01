/** Pure provenance/selection checks. Matching evidence is not semantic entailment. */
export interface SourceSegmentReference {
  segmentId: number;
  start: number;
  end: number;
  text: string;
}

export interface PearlSourceAnchor {
  segmentId: number;
  quote: string;
}

interface ReferencedPearl {
  segmentId: number;
  quote: string;
}

/** Resolve only the cited occurrence, even when identical words occur elsewhere. */
export function groundPearls<T extends ReferencedPearl>(
  pearls: readonly T[],
  sourceSegments: readonly SourceSegmentReference[] | undefined
): Array<Omit<T, "segmentId" | "quote"> & { t: number; sourceAnchor: PearlSourceAnchor }> {
  if (pearls.length === 0) return [];
  if (!sourceSegments?.length) throw new Error("Pearl source segments are unavailable");
  const byId = new Map<number, SourceSegmentReference>();
  for (const segment of sourceSegments) {
    if (!Number.isSafeInteger(segment.segmentId) || segment.segmentId < 0 || byId.has(segment.segmentId)
      || !Number.isFinite(segment.start) || segment.start < 0 || !Number.isFinite(segment.end) || segment.end < segment.start) {
      throw new Error("Invalid or duplicate source segment reference");
    }
    byId.set(segment.segmentId, segment);
  }
  return pearls.map(({ segmentId, quote, ...pearl }) => {
    const segment = byId.get(segmentId);
    if (!segment) throw new Error("Pearl references a segment outside the supplied chunk");
    if (!quote.trim() || !segment.text.includes(quote)) throw new Error("Pearl quote is not verbatim in its referenced segment");
    return { ...pearl, t: segment.start, sourceAnchor: { segmentId, quote } };
  });
}

export interface SelectablePearl {
  t: number;
  label: string;
  insight: string;
  importance: 1 | 2 | 3;
  unitLabel: string;
  unitId?: string;
  enrichment?: boolean;
  sourceAnchor?: PearlSourceAnchor;
}

export interface PearlCandidate<T extends SelectablePearl> {
  id: string;
  pearl: T;
}

export interface PearlSelection {
  id: string;
  importance: 1 | 2 | 3;
}

export interface ReferencedTheme {
  titleId: string;
  pearlIds: string[];
}

/** Only exact duplicates of the same source/context collapse; labels alone never suffice. */
export function createPearlCandidates<T extends SelectablePearl>(pearls: readonly T[]): PearlCandidate<T>[] {
  const candidates: PearlCandidate<T>[] = [];
  const byContent = new Map<string, PearlCandidate<T>>();
  for (const pearl of pearls) {
    const key = JSON.stringify([
      pearl.t, pearl.label, pearl.insight, pearl.unitLabel, pearl.unitId ?? null,
      pearl.sourceAnchor?.segmentId ?? null, pearl.sourceAnchor?.quote ?? null,
    ]);
    const existing = byContent.get(key);
    if (existing) {
      existing.pearl = {
        ...existing.pearl,
        importance: Math.max(existing.pearl.importance, pearl.importance) as 1 | 2 | 3,
        ...(existing.pearl.enrichment || pearl.enrichment ? { enrichment: true } : {}),
      };
    } else {
      const candidate = { id: `pearl-${candidates.length}`, pearl: { ...pearl } };
      candidates.push(candidate);
      byContent.set(key, candidate);
    }
  }
  return candidates;
}

/** The model can rank and group references; it cannot supply replacement prose or times. */
export function materializePearlSelection<T extends SelectablePearl>(
  candidates: readonly PearlCandidate<T>[],
  selections: readonly PearlSelection[],
  themes: readonly ReferencedTheme[]
): { pearls: T[]; themes: Array<{ title: string; body: string }> } {
  const byId = new Map(candidates.map(candidate => [candidate.id, candidate.pearl]));
  if (byId.size !== candidates.length) throw new Error("Duplicate pearl candidate IDs");
  if (selections.length !== candidates.length) throw new Error("Synthesis must select every distinct pearl exactly once");
  const seen = new Set<string>();
  const pearls = selections.map(selection => {
    const pearl = byId.get(selection.id);
    if (!pearl || seen.has(selection.id)) throw new Error("Unknown or duplicate pearl selection");
    if (![1, 2, 3].includes(selection.importance)) throw new Error("Invalid pearl importance");
    seen.add(selection.id);
    return { ...pearl, importance: selection.importance };
  });
  if (themes.length > 6) throw new Error("Too many referenced themes");
  const renderedThemes = themes.map(theme => {
    const titlePearl = byId.get(theme.titleId);
    if (!titlePearl || !theme.pearlIds.includes(theme.titleId) || theme.pearlIds.length === 0
      || new Set(theme.pearlIds).size !== theme.pearlIds.length || theme.pearlIds.some(id => !seen.has(id))) {
      throw new Error("Invalid theme source references");
    }
    return { title: titlePearl.label, body: theme.pearlIds.map(id => byId.get(id)!.insight).join("\n\n") };
  });
  return { pearls, themes: renderedThemes };
}
