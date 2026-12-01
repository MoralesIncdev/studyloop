# Broader extraction accuracy validation — 2026-12-01

**Verdict: HOLD.** PR #11 was squash-merged at `a1c797149f008e075fe9132dee7006d8310cf069`. This follow-up extends validation beyond the earlier lecture proof. The fresh cohort exposes generation failures and unsupported claims even when anchor quotes match. It does not unlock Phase 5.

## Method and scope

Four previously unanalysed source projects were selected before generation: two related judo clips (P1/P2), an independently authored grappling clip (P3), and an introductory endocrine lecture (C1). These are four unique sources across two subject domains; the successful-output domain count must be reported separately. This is a purposive diagnostic cohort, not a representative accuracy estimate or a newly imposed numerical phase requirement.

The user authorized these four source transcripts to the configured Z.ai `glm-5` provider. Each received one isolated analysis attempt using the production pipeline at the merged application commit. No fake-analysis mode, prompt tuning, model substitution, or paid retry was used. Input captions, application/prompt code, and lens files were hashed before calls. Provider warnings and failed attempts are retained in the private run manifests. Results are not written into the learner's original analyses.

C1 initially had no effective transcript through the existing fallback. Fetching the same video's manual English track supplied 164 segments ending at 544.338 seconds. Its first model attempt used that isolated input; the unsuccessful caption preflight was not a model attempt. The production fix was verified separately, leaving generation code frozen.

Independent source-fact checklists were prepared before inspecting generated output: P1 has 6 caption-verifiable items, P2 has 6, P3 has 12, and C1 has 17. Another 3 P1 and 2 P2 items require visual evidence and are excluded from strict caption-only omission scoring. The sparse French captions cannot establish exact grips, technique names, or all demonstrated directions.

The unchanged `anchorVerify.ts` oracle retains its 15-second tolerance. It verifies unit quote existence/timing, edge quote existence, and pearl timestamp ranges. An exact match does not establish the meaning of a claim, the correctness of an edge relation, or a pearl's content. The cohort auditor separates quote checks from pearl ranges and never emits a depth-tier PASS.

## Fresh results

The final per-case generation results and mechanical reports are recorded in `accuracy-evidence-2026-12-01/`. Failed planned attempts remain in the denominator and the audit manifest, including when there is no `analysis.json` to inspect.

| Case | Transcript end | Generation outcome | Generated units / pearls | Mechanical result | Complete-run evidence |
| --- | ---: | --- | ---: | --- | --- |
| P1 | 308.72 s | Failed: only chunk hit output limit | — | Not run; no analysis | No |
| P2 | 267.84 s | Complete | 7 / 7 | Pass: 38 checks, 0 violations | Yes, but semantic review fails |
| P3 | 523.60 s | Partial: first 0–8 min chunk failed; overlapping final chunk succeeded | 10 / 7 | Pass: 33 checks, 0 violations | No |
| C1 | 544.338 s | Failed: both chunks hit output limit | — | Not run; no analysis | No |

Thus four attempted runs yielded one complete output, one partial output, and two failures. Both generated outputs are in the physical-skill domain. Four of six extraction chunks hit the output limit; two succeeded. No successful fresh clinical output exists. The auditor's two admitted cases mean two structurally auditable outputs, not two complete or semantically valid runs. Its two exclusions preserve the failed attempts.

### P2 semantic review

An independent Codex agent reviewed all 7 units, 7 pearls, 7 edges, 4 themes, and 7 exact concept mirrors against the frozen transcript and the checklist prepared before generation. This is caption-grounded review, not human domain-expert validation or video verification. There were no cluster units or members. The unchanged oracle passed all 38 checks: 24 unit anchors, 7 edge quotes, and 7 pearl ranges.

That mechanical pass coexists with a semantic failure. Three units, two pearls, one edge, and two themes need revision. Findings include treating corrupted speech as a definite setup, adding unsupported isolated practice drills, asserting an unsupported prerequisite, and strengthening timing or exclusivity beyond the captions. Themes amplify some of these claims. No direct contradiction was established where ASR or missing visual evidence prevents a reliable determination.

Four other units, three other pearls, and the other two themes have qualified support; they should not be read as unconditionally verified mechanics.

Five of the six prespecified caption-verifiable source facts were fully represented; one was partially represented with a timing distortion. None was wholly omitted. These item counts describe this audit only and are not an accuracy percentage. All questionable claims remain visible in the private review; generation output was not repaired to manufacture a passing result.

### P3 partial-output review

The independent Codex review covered all 10 units, 7 pearls, 6 edges, 4 themes, 10 concept mirrors, and the 4 members of one cluster. The oracle passed 33 checks: 20 unit anchors, 6 edge quotes, and 7 pearl ranges. The four member timestamps also passed range checks separately.

Against the full-source checklist, 3 of 12 facts were covered, 1 was partially covered, and 8 were wholly omitted. All eight omissions concern evidence outside the surviving chunk and are attributable to failed-chunk coverage loss. The surviving nominal 7:00–8:44 window also includes a boundary segment beginning at 413.28 seconds under the overlap rule; it is not a hard cutoff at exactly seven minutes.

Four units, two pearls, two edges, and all four themes need revision for stronger conditions, directions, timing, relationship assertions, or cross-variant generalizations than the captions establish. Four additional units, two pearls, one edge, and two cluster members require qualification. A second review downgraded one initially flagged cluster unit to qualified support because its full body retained the source's setup and conditional sequence; no added causality was established for that unit. These are bounded source-fidelity judgments, not independent biomechanical validation.

P3 fails both complete-run admission and semantic review. Its mechanically clean tail does not establish coverage of the lecture or compensate for the missing chunk. The original partial output is preserved.

## Demonstrated input fixes

### Ambiguous glossary expansion

The default clinical glossary rewrote `AC`/`ac`/`ay see` to “before meals.” This changed meaning and broke previously valid quotes in ventilation transcripts. The automatic entry is removed. Explicit learner corrections still apply.

Pure transforms on copied historical inputs isolate the cause:

| Historical case | Oracle checks | Violations with old effective captions | After glossary fix | Parsed-source baseline |
| --- | ---: | ---: | ---: | ---: |
| H2, earlier clinical proof | 51 | 8 | 2 | 2 |
| H3, repaired clinical proof | 59 | 5 | 0 | 0 |

For both cases, patched caption segments and complete oracle results equal their parsed-source baselines. H3 returns to 57 exact and 2 normalized checks with zero violations. Those exact totals include 11 in-range pearls; they are not 57 semantic confirmations. The parser and rolling-caption deduplication did not cause these two regressions.

H1, a separate historical physical-skill analysis, still has 29 violations against the current effective transcript: 19 quote mismatches and 10 timestamp drifts. Applying the existing anchor corrector to an in-memory copy removes the 10 drifts but leaves the 19 quote mismatches. One mismatch appears after removal of a repeated cue; deciding whether that cue is genuine repetition or ASR duplication requires audio review. This is historical compatibility evidence, not fresh model performance. H4 is the older version of H3's proof source and supplies no independent source coverage.

The initial historical snapshot helper unexpectedly appended three derived correction-log entries. Their pre-recovery bytes were archived, the two newly created logs were removed, and the older log's original two entries were preserved. Source project/transcript checks remained unchanged; original analysis files were not rewritten. The helper was replaced with pure transforms for subsequent investigation.

### Manual YouTube subtitles

The caption resolver previously requested only automatic captions. It now also requests manual subtitles while retaining automatic fallback. A manual-only regression fixture exercises this behavior. Live checks of C1 passed through both `captionsOnly` recovery and normal new-video ingestion: 164 segments, the same end time, a real title on the normal path, and resolver-owned temporary files cleaned up.

## Generation-limit diagnosis

The observed `max_tokens` failures come from the provider's `finish_reason: "length"`. The request correctly sends `max_tokens: 32768`; this is not the malformed-JSON error path. The caller currently discards usage and reasoning-content metrics, so these runs cannot establish whether reasoning, visible output, or repetition exhausted the allowance.

Official documentation says GLM-5 defaults to thinking enabled and supports `thinking: {type: "disabled"}`. Its documented output maximum is higher than this application's setting. `reasoning_effort` is documented for GLM-5.2 and later, so it is not an appropriate control for this configured model. See [GLM-5](https://docs.z.ai/guides/llm/glm-5), [chat completions](https://docs.z.ai/api-reference/llm/chat-completion), and [thinking controls](https://docs.z.ai/guides/capabilities/thinking).

The next bounded experiment should capture model/cap/finish reason, usage when available, and visible/reasoning character counts without storing reasoning text; then evaluate one separately labelled thinking-disabled pilot. Blindly increasing every request's allowance or silently retrying this cohort would obscure the baseline. Truncated output must stay rejected. The production pipeline can return a partial analysis when only some chunks succeed; skipped-chunk status is not persisted in `analysis.json`, so the run manifest must govern completeness.

## Reusable offline audit

From the repository root:

```sh
node --import tsx server/src/scripts/auditAccuracyCohort.ts /private/path/manifest.json --out /private/path/new-report-directory
```

Minimal manifest shape:

```json
{
  "applicationCommit": "e7f35024b74d6e20c1b09be13494931d0423761a",
  "cases": [
    {"caseId": "P1", "sourceId": "stable-private-source-identity", "cohort": "holdout", "projectDir": "projects/P1"}
  ]
}
```

Use public opaque case IDs. Relative project paths resolve from the manifest directory. Each project supplies `project.json`, `captions.json`, and, when generation succeeded, `analysis.json`; attestations and slides are optional. Captions must be the exact effective generation input. The supplied commit identifies the evaluator and does not prove generation provenance; preserve the separate frozen run manifest. Missing analyses are reported as excluded attempts, never silently removed.

The tool rejects stubs, implicit provenance, empty units, dangling edge endpoints or blank edge quotes, orphan pearl links, invalid cluster-member timestamps, and stale analyses. It does not establish relationship semantics. It groups source aliases using declared identity, canonical project directory, or exact caption bytes; groups shared with proof/historical cases cannot count as independent holdouts. Undetected aliases remain possible.

Review checks use pure derivation to examine untouched, attested, dismissed, and undone states, including duplicate card IDs. They do not claim learner activity, persisted scheduling, or a live queue test. Reports include hashes and aggregate counts, without transcript text, model prose, project titles, or paths. Reports must use a new directory outside every input project; existing directories and symlink aliases are guarded. Exit 1 means exclusions or mechanical failures; exit 0 still leaves the depth gate on HOLD.

## Validation and remaining gate

The changes passed 1,170 server tests, 357 web tests, both typechecks, and the production build. The offline audit has 24 focused cases covering false-positive admission, repeated-source aliases, cluster timestamps, duplicate review IDs, output isolation, and source-content omission from reports. Both affected caption flows were tested live. No UI components changed in this follow-up.

GitNexus impact checks preceded existing-symbol edits: glossary loading and audit entry points were LOW; the shared caption resolver was HIGH and both callers were exercised. The combined change report rated the new audit and caption paths CRITICAL. Global process enumeration is bounded and keyword search was unavailable, so graph results are not evidence of exhaustive coverage. Regression review and runtime tests supplement them.

Phase 5 remains on HOLD for unresolved semantic claims, generation completeness/reliability, genuinely independent cross-domain evidence, visual-dependent physical mechanics, actual learner use with fresh attestation/compile, an independently sourced overlapping slide deck, and cross-project merge correctness. The historical single-source proof remains useful regression evidence; it cannot supply these missing broader checks.
