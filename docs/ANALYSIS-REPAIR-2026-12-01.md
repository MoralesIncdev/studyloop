# Analysis reliability and source fidelity repair

PR #12 merged at `3e7ba65d20aa1cd515c86111ba83a06560aea6b7`. The repair implementation is frozen at `66126f2fa56581c11f4c214e59a4647905caf91b` for a new isolated evaluation against the earlier cohort's unchanged captions.

## Token-limit failures

The earlier cohort lost four of six extraction chunks at the provider's output limit. The shared caller now accepts an explicit analysis purpose. Only Z.ai calls for the exact `glm-5` model with that purpose send `thinking: {type: "disabled"}`. Card transforms, lens generation, other providers, and other model names keep their existing thinking settings. The effective cap remains 32,768 tokens for GLM-5; no automatic retry or cap increase was added.

The stream reader flushes its final event even without a trailing newline. A `length` finish, missing completion event, malformed event, stream error, or non-text completion is rejected. Diagnostic callbacks expose only provider identity, configured/effective caps, requested thinking mode, allowlisted outcome/finish codes, character counts, and reported numeric usage. Reasoning text and upstream error bodies are not stored by diagnostics; callback failure cannot fail a completed request. OpenAI-compatible analysis calls log the safe record; other callers remain opt-in.

This control is documented for GLM-5; newer model names are not assumed to support it. See [Z.ai chat completions](https://docs.z.ai/api-reference/llm/chat-completion) and [thinking controls](https://docs.z.ai/guides/capabilities/thinking). Runtime model improvement and reliability still require live evidence.

## Semantic accuracy

Extraction rules now apply to every displayed surface, including short labels, overlays, and independently displayed cluster members. They require preserving conditions, optionality, negation, scope, and uncertain speech; matching a quote is explicitly insufficient to establish the surrounding interpretation. Unobserved visual directions, body parts, and precise phases remain unresolved. Relations must support the exact type, direction, and units involved.

The physical-skill lens requests only source-supported cues, errors, and exercises. It no longer asks the model to invent a drill that isolates a step. Synthesis is scoped to the notes it actually receives, permits zero to six themes, and preserves conditions and variant distinctions. It no longer claims to see the entire video when a chunk may have failed.

These are prompt constraints, not a semantic validator. Request-boundary tests establish that the instructions and original synthetic inputs reach the model interface; they do not establish model accuracy. The previous independent source-fact checklists and failed/partial outputs remain the baseline. Phase 5 stays on HOLD pending fresh caption-grounded review and the broader learner, visual, slide, and cross-project evidence.

## Partial-result visibility and retention

New v3 results persist optional `completeness` metadata: processing status, planned/successful chunk counts, and skipped indices/windows/reasons. Validation enforces consistent totals, unique in-range indices, and finite ordered time ranges. Older analyses remain unknown rather than being backfilled as complete. Complete processing is not a claim of factual accuracy or full source-fact coverage; chunk windows overlap.

The study screen reports partial processing and preserves the saved result when a later run fails. Loading a retained result finishes before polling can install a newer one, preventing a slow old response from replacing the new result. Completion toasts distinguish partial output. Compiled documents display a partial-processing note; share export/import retains metadata and imported overlays display a partial label. Learner notes and available insights remain accessible. The offline cohort auditor excludes explicitly partial output from admitted holdout evidence while retaining the attempted case in the denominator.

## Verification

The user flow is saved analysis → API schema → study screen → compile/share artifact. Evidence covers each boundary:

| Boundary | Evidence |
| --- | --- |
| Provider request and stream | 26 mocked-provider regressions, including scoped thinking control, terminal events, UTF-8 splits, length rejection, safe diagnostics, and callback isolation |
| Source-fidelity instructions | 5 tests through actual extraction/synthesis request boundaries with synthetic source text |
| Processing metadata | Production job tests preserve partial windows through JSON/schema parsing and reject inconsistent metadata |
| Saved-result recovery | Store regressions cover failed-rerun reopening, a delayed retained read followed by completion, and truthful partial toasts |
| Browser rendering | Isolated browser fixture reads partial analysis through the real API; simulated failed-job status and page reload retain the warning and usable Re-analyze action |
| Compile/share | On-disk route tests verify compiled warnings, unchanged source analysis, and share export → saved file → import → overlay listing for partial, complete, and legacy results |

Full checks passed: 1,220 server tests, 360 web tests, both typechecks, production build, and all five browser tests. The initial browser launch lacked the configured local browser path; the final suite used the already installed browser. The final GitNexus change report enumerated 162 changed symbols and 118 affected flows with CRITICAL risk, `partial: false`, and `truncated: false`. Global process enumeration remains bounded and FTS unavailable; graph results are not exhaustive proof of safety.

## Fresh evaluation status

Live evaluation is pending. No additional provider output is included in this implementation report. The prepared runner permits one attempt per selected case, starts with the previously failed P1 pilot, keeps the same Z.ai GLM-5 model and caption bytes, freezes code/lens/input hashes, stores safe diagnostic metrics separately from private content, and preserves the original app/configuration and all earlier evidence.
