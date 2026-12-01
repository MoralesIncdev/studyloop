# Structured analysis and evidence preservation

PR #13 merged at `06e6f8d82e993d4b11e97c02262f4ed9ad55bbed`. The previous [same-source comparison](ANALYSIS-REPAIR-2026-12-01.md) remains unchanged: two malformed extraction responses and semantic failures in all four cases. This follow-up has offline validation only; it does not establish that live JSON generation or semantic accuracy has improved.

## Smaller requests and reproducible failures

The native extraction schema now includes only the active lens's supported overlay fields. For example, physical-skill and biology lenses each request three overlay fields instead of all nineteen. Unknown custom fields retain the existing unsupported behavior. Chunk windows remain eight minutes with one minute of overlap; source text, quotation lengths, output limits and retry policy are unchanged.

An optional callback captures a failed visible JSON response for an isolated diagnostic runner. It distinguishes JSON syntax from schema validation, records schema and full-response hashes, and bounds retained text at 65,536 UTF-16 code units without splitting surrogate pairs. The application does not enable the callback or write response text by default. It excludes reasoning, prompts, configuration, credentials and raw upstream errors from the callback contract. Parser error messages exposed through ordinary status/logging paths are fixed or count-only. Callback failure does not trigger another model request.

The original malformed response bodies were not retained. No specific syntax defect can be reproduced from those earlier numeric diagnostics, and no speculative JSON repair or retry has been added. Smaller payloads remain a reliability hypothesis pending new generation evidence.

## Preserve source identity through extraction and synthesis

New native pearls must cite an exact nonblank quote and a global caption-segment ID. The host derives their timestamp from that segment, including when the same words occur elsewhere. Optional persisted `sourceAnchor` metadata survives API, share export/import and overlay listing. Existing saved analyses and trusted injected client interfaces remain readable.

Synthesis receives identified pearl candidates and returns references and importance ratings. Every distinct candidate must appear exactly once. Theme titles and insights are copied from referenced candidates; the model cannot rewrite their wording, timestamps, links or enrichment flags at this stage. Exact duplicate candidates collapse only when their full context and source identity agree. Theme grouping and importance remain model judgments and can still be wrong.

Unit merging now preserves variants with different bodies, summaries, conditions, overlays, cluster members, evidence or enrichment. Only complete matching display/provenance payloads coalesce; their full timestamp/quote anchors are unioned. Stable IDs include the full display/provenance payload hash, excluding anchors and confidence. Edge endpoints and pearl links resolve against unique labels within their originating chunk before coalescing, preventing an ambiguous label from silently selecting a different variant. Edge quotes must occur in the corresponding chunk. The host still cannot prove that the quoted text entails the relationship type or direction.

Before a new result can be returned for persistence, the existing anchor oracle runs with its unchanged 15-second tolerance. The additional gate requires transcript-backed units to have anchors, verifies new pearl source references and exact segment-start times, rejects invalid cluster-member times, and rejects duplicate pearl timestamps. The latter is deliberate rejection: the current review store keys pearls by time, so saving two distinct claims at the same time would alias them. No offsets are invented and no claims are silently dropped. A rejected rerun retains the existing saved analysis.

New unit identities do not inherit attestations from a different claim. Graded orphan unit/member review entries remain stored without resurfacing as current cards. Retired attestation entries and learner takes also remain intact; only current analysis IDs count toward the unchanged 500-active-entry limit. Unknown or retired IDs cannot be patched through the current analysis route. Current progress displays count only current unit IDs, so retired attestations do not inflate the current lesson totals.

## Verification and limits

All 1,332 server tests and 365 web tests pass, together with both typechecks, the production build and all five browser tests. Five new production-route tests cover the attestation cap adjustment, and five web regressions cover current-unit progress counts. Focused tests exercise native request schemas, parse-failure capture, exact repeated-quote timestamps, reference-only synthesis, conservative merging, final evidence rejection, saved-result retention, share round trips, and retained learner history.

The refreshed staged GitNexus review enumerated 353 changed symbols and 43 affected flows across 27 files, with CRITICAL risk because shared analysis contracts and study-view components change. The full structured report was retained and its affected flows inspected. FTS remains unavailable and static interface dispatch/process enumeration have coverage limits; graph results do not establish exhaustive safety. Independent code review identified and resolved the retired-history cap and progress-count regressions.

An offline replay of the four previous frozen outputs through the new final evidence gate rejected P2 for its unfindable quote and out-of-range pearl. P1, P3 and C1 passed that mechanical replay. Those outputs lack the new required native pearl references, and the earlier semantic failures remain. This is neither new generation nor semantic acceptance. The sanitized [replay record](structured-analysis-evidence-2026-12-01/prior-gate-replay.json) contains only case aliases, hashes, counts and result codes.

The broader accuracy gate remains **HOLD**. Matching quotes cannot prove the surrounding claim, actor, direction, qualification or relation. Conservative merging can increase card counts. Same-time pearls currently cause rejection until review identity is redesigned. Theme grouping, cross-project registry merging, study-path relationship trust, learner outcomes, visual evidence and slide evidence require separate validation. Previously reviewed sources can provide regression comparisons, not independent fresh holdouts.

## Next isolated comparison

The prepared private runner permits one attempt per source with the same frozen captions and configured Z.ai GLM-5 account. P3 runs first. Once that attempt finishes with valid telemetry, infrastructure and unchanged original-file hashes, the other three cases may run even if the pilot was partial or rejected by an application gate. A failed application result is comparison evidence. Infrastructure or integrity failure stops the batch. The protocol allows fourteen expected provider calls and at most eighteen including optional lens generation, with no retry or code/input change between cases.

Failed visible responses and intermediate outcomes remain private for offline diagnosis; public evidence is limited to allowlisted counts and hashes. The original application and its configuration are not modified or restarted. The earlier four-run authorization is exhausted; a new batch requires renewed authorization before any provider call.
