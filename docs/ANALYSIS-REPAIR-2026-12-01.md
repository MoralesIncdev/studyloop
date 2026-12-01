# Analysis reliability and source fidelity repair

PR #12 merged at `3e7ba65d20aa1cd515c86111ba83a06560aea6b7`. The repair implementation is frozen at `66126f2fa56581c11f4c214e59a4647905caf91b` for a new isolated evaluation against the earlier cohort's unchanged captions.

## Token-limit failures

The earlier cohort lost four of six extraction chunks at the provider's output limit. The shared caller now accepts an explicit analysis purpose. Only Z.ai calls for the exact `glm-5` model with that purpose send `thinking: {type: "disabled"}`. Card transforms, lens generation, other providers, and other model names keep their existing thinking settings. The effective cap remains 32,768 tokens for GLM-5; no automatic retry or cap increase was added.

The stream reader flushes its final event even without a trailing newline. A `length` finish, missing completion event, malformed event, stream error, or non-text completion is rejected. Diagnostic callbacks expose only provider identity, configured/effective caps, requested thinking mode, allowlisted outcome/finish codes, character counts, and reported numeric usage. Reasoning text and upstream error bodies are not stored by diagnostics; callback failure cannot fail a completed request. OpenAI-compatible analysis calls log the safe record; other callers remain opt-in.

This control is documented for GLM-5; newer model names are not assumed to support it. See [Z.ai chat completions](https://docs.z.ai/api-reference/llm/chat-completion) and [thinking controls](https://docs.z.ai/guides/capabilities/thinking). Runtime model improvement and reliability still require live evidence.

## Semantic accuracy

Extraction rules now apply to every displayed surface, including short labels, overlays, and independently displayed cluster members. They require preserving conditions, optionality, negation, scope, and uncertain speech; matching a quote is explicitly insufficient to establish the surrounding interpretation. Unobserved visual directions, body parts, and precise phases remain unresolved. Relations must support the exact type, direction, and units involved.

The physical-skill lens requests only source-supported cues, errors, and exercises. It no longer asks the model to invent a drill that isolates a step. Synthesis is scoped to the notes it actually receives, permits zero to six themes, and preserves conditions and variant distinctions. It no longer claims to see the entire video when a chunk may have failed.

These are prompt constraints, not a semantic validator. Request-boundary tests establish that the instructions and original synthetic inputs reach the model interface; they do not establish model accuracy. The previous independent source-fact checklists and failed/partial outputs remain the baseline. Phase 5 stays on HOLD pending a passing caption-grounded review and the broader learner, visual, slide, and cross-project evidence.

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

The frozen implementation passed 1,220 server tests, 360 web tests, both typechecks, production build, and all five browser tests. The initial browser launch lacked the configured local browser path; the successful suite used the already installed browser. Its GitNexus comparison enumerated 162 changed symbols and 118 affected flows with CRITICAL risk, `partial: false`, and `truncated: false`. Global process enumeration remains bounded and FTS unavailable; graph results are not exhaustive proof of safety.

## Same-source live comparison

The user explicitly approved four additional isolated runs after the previous four-run allowance was exhausted. The runner made one attempt per source, starting with P1 and continuing only after that pilot completed. All four used code `66126f2`, the same configured Z.ai GLM-5 account, and byte-identical baseline captions. Code, lens, dependency, runner and input hashes were frozen before generation. Original app/configuration/project hashes stayed unchanged; earlier results remain intact. Raw source/output text stays private; [generation evidence](analysis-repair-evidence-2026-12-01/generation-results.json) contains only allowlisted hashes, counts and numeric diagnostics.

| Case | Earlier result | Repaired result | Parsed chunks | Remaining generation failure |
| --- | --- | --- | --- | --- |
| P1 | Failed, output limit | Complete | 1/1 | None |
| P2 | Complete | Complete | 1/1 | None |
| P3 | Partial, output limit | Partial | 1/2 | First 0–480s chunk: invalid JSON |
| C1 | Failed, output limit | Partial | 1/2 | First 0–480s chunk: invalid JSON |

The earlier cohort lost four of six extraction chunks at the output limit. This comparison lost zero chunks to that limit and two to JSON syntax failures. All 14 provider calls reported `stop` at the unchanged 32,768-token cap. Total reported usage was 57,593 tokens, including 183 reasoning tokens: diagnostics confirm the disabled-thinking setting was **sent**, not that the provider emitted no reasoning. Provider `outcomeOk` records stream completion; application JSON/schema parsing is a separate gate. The two malformed responses had 5,342 and 7,397 completion tokens, well below the cap. The raw malformed bodies were not retained, so their precise syntax defect is not independently reproducible from numeric telemetry.

The caller already uses the documented [Z.ai JSON mode](https://docs.z.ai/guides/capabilities/struct-output). No speculative JSON repair, automatic retry, or extra provider call was used to hide these failures. The next diagnostic step is opt-in private capture of a failed visible response, excluding credentials and reasoning, so its syntax failure can be reproduced offline. Smaller extraction payloads or stronger structure constraints remain hypotheses requiring implementation and a separately bounded live evaluation.

These are repeated, previously reviewed sources used to tune the repair. They count as **same-source regression evidence**, not independent new holdouts. The [cohort audit](analysis-repair-evidence-2026-12-01/mechanical/summary.json) therefore classifies them as historical comparison cases: two complete cases admitted for mechanical review, two explicitly partial cases excluded, one admitted mechanical failure, and zero new admitted holdouts. Its nonzero exit is the expected failure signal, not a test-infrastructure error.

## Semantic review of the comparison

All generated units, overlays, labels, pearls, themes, typed edges and concept mirrors were checked against the unchanged captions and source-fact checklists prepared before generation. C1 received an independent second review to distinguish qualified topic headings from universal assertions. No output clears the source-fidelity gate.

| Case | Unchanged anchor oracle on available output | Prewritten eligible facts: covered / partial / omitted | Main remaining issue families |
| --- | --- | --- | --- |
| P1 | 25 checks, 0 violations | 5 / 1 / 0 | Unresolved visual references converted to definite mechanics; unsupported relations; misplaced in-range pearl times |
| P2 | 21 checks, 2 violations | 5 / 1 / 0 | One unfindable edge quote; one out-of-range pearl; unsupported relationship types; another misplaced in-range pearl |
| P3 | 19 checks, 0 violations | 3 / 1 / 8 | Missing earlier teaching; actor/direction ambiguity; lost conditions; misplaced in-range pearl times |
| C1 | 23 checks, 0 violations | 3 / 4 / 10 | Missing earlier teaching; explicit all-individuals claims lose the source qualification |

Partial outputs are shown here descriptively, even though the cohort auditor excludes them from admission. Repeated tail concepts can earn partial checklist credit for earlier facts; a failed chunk does not automatically make every earlier fact wholly absent. Oracle counts combine unit-quote checks, edge-quote existence and pearl range checks. An exact quote does not validate an edge relationship, and an in-range pearl can still point at the wrong teaching. None of these totals is an accuracy percentage.

The repeated P2 sample no longer contains several prior invented setup/drill/exclusivity details, but retains or introduces relationship, purpose, qualification and timing defects. Its mechanical violations increased from zero to two. P3 improves some conditional wording while retaining substantial omissions and unsupported details; its manual pearl-timing check regressed from no misses among seven pearls to two misses among five, despite both outputs passing the range-only oracle. P1 and C1 had no previously completed outputs to compare semantically. A single stochastic run per case cannot establish a general improvement rate. See the sanitized [P1](analysis-repair-evidence-2026-12-01/semantic-P1.json), [P2](analysis-repair-evidence-2026-12-01/semantic-P2.json), [P3](analysis-repair-evidence-2026-12-01/semantic-P3.json) and [C1](analysis-repair-evidence-2026-12-01/semantic-C1.json) reviews.

## Follow-up from the live findings

P2 exposed an unlinked pearl beyond the transcript end. With no linked evidence, the existing corrector intentionally cannot invent a replacement timestamp. A follow-up guard rejects that result before persistence, allowing the existing saved-analysis recovery flow to retain prior work. It does not clamp times, guess a unit link, or claim to fix in-range semantic drift. Regression tests cover invalid unlinked times, legitimate linked correction, valid unlinked pearls and retained prior analysis.

This guard is commit `c5cbe0728fba6d8a40c7d50dd6df77eb4fbc030f`, later than the frozen `66126f2` evaluation, and has offline validation only. The follow-up passed all 1,223 server tests, both typechecks and the production build; the unchanged web/browser coverage passed earlier as described above. Its staged GitNexus report enumerated 25 changed symbols and one affected flow with MEDIUM risk, `partial: false`, and `truncated: false`.

The four live outputs above remain unchanged; no additional model attempts were made after the approved batch. Phase 5 remains **HOLD** for malformed long responses, unresolved semantic and navigation defects, and absent learner, visual, slide and cross-project merge evidence.
