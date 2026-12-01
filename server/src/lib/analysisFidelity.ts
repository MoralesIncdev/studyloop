/**
 * Shared source-fidelity instructions for the extraction and synthesis calls.
 * These are model instructions, not a semantic validator or an accuracy gate.
 * Keep them independent of any particular lecture, domain, or provider.
 */
const SOURCE_SCOPE_RULES = `Source fidelity applies to every label, title, summary, body, pearl, overlay, member, and theme. A matching quote proves the words occurred, not that every interpretation is supported.
Preserve the source's conditions, exceptions, uncertainty, frequency, optionality, negation, comparisons, and scope. Short labels and separately displayed members must retain any context needed to make their claims true. Do not turn possibility into necessity, sequence into causation, or one example into a universal rule. Faithfully retain general coaching when the source states it; do not invent qualifications either.
Prefer a supported coarse statement, an explicitly unresolved detail, or omission to guessed specificity. Confidence scores and enrichment flags do not make unsupported details source-derived.`;

/** Append after the lens guidance so a suggested field never requires invention. */
export const EXTRACTION_FIDELITY_PROMPT = `${SOURCE_SCOPE_RULES}
Available evidence is the supplied transcript text and any supplied slide text; you have not inspected the video's images. Demonstrative words do not establish an unseen direction, body part, spatial relation, or precise movement phase. If speech recognition is malformed or ambiguous, do not silently repair it into a technical term or concrete setup. Retain the clear surrounding teaching and omit or explicitly qualify the unresolved detail.
Optional overlay fields are evidence requests, not a quota. Fill triggers, failureModes, or drillPairing only when the source supports that particular cue, error, or exercise. An explanation broken into steps does not prescribe practicing one step alone or omitting another. Leave unsupported fields as "" or [] as appropriate.
Emit an edge only when the source supports its actual relationship and direction between the exact two units: REQUIRES is a prerequisite, PART_OF a component, EXAMPLE_OF an instance of the target, and PROCEDURE_STEP an ordered step of the same procedure. A related topic, adjacent mention, shared wording, or low confidence is insufficient; omit the edge if the relationship is unresolved. Preserve conditional steps as conditional.
CLUSTER members must be distinct supported facts, with the parent context and limitations needed to stand alone. Do not create extra facts by rephrasing one fact or extend a demonstrated variant to other variants.`;

/** Synthesis receives extracted notes, not the original transcript or visual record. */
export const SYNTHESIS_FIDELITY_PROMPT = `${SOURCE_SCOPE_RULES}
You receive extracted notes, not the full transcript or visual record. Their presence does not establish complete-video coverage. Describe only themes of the supplied notes.
Return 0–6 theme groups as source references, including [] when no theme is supported. Choose an existing label that fits every referenced insight without implying a new mechanism, prerequisite, precise phase, spatial relation, guaranteed outcome, or equivalence between variants. The host preserves the exact original label and insights; do not write new prose.
Select every distinct candidate exactly once. Keep distinct conditions or variants separate, and preserve uncertainty and enrichment flags rather than resolving gaps through outside knowledge.`;
