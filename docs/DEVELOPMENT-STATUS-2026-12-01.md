# StudyLoop development status — December 1, 2026

The core feature set is built. StudyLoop is in reliability and accuracy hardening; the broader accuracy gate is not complete. There is no defensible overall percentage or release date from the available evidence.

## Implemented features and remaining gates

| Area | Current evidence | Status |
| --- | --- | --- |
| Core product and post-review additions | The [execution plan](../design/EXECUTION-PLAN-post-review-v1.md) marks all eleven implementation phases done: browser harness, terminology, integrity, clusters, lenses/clinical, slide text, retention/export, document mode, generated lenses, transcript source chain and local ASR adapters. The [requirements ledger](../.planning/REQUIREMENTS.md) records 26 baseline product requirements shipped. | Implemented; this is a construction claim, not an accuracy guarantee |
| Historical pipeline/fidelity/attestation/compile proof | The requirements ledger and [quality roadmap](../.planning/ROADMAP.md) close PIPE/ANLZ/GATE/COMP/PROOF work against bounded historical evidence. | Recorded complete for those historical scopes |
| Current generation and source fidelity | The latest approved batch at `c703f00` produced zero complete analyses, one partial and three rejected analyses. Its partial result also failed semantic review. See [frozen evidence](STRUCTURED-ANALYSIS-2026-12-01.md). | HOLD |
| Independent validation | The recent four-source comparisons reuse sources already inspected and used for repair. They supply regression evidence, not independent holdouts. Learner, visual/deck and cross-project evidence remain incomplete. | Outstanding |
| Cross-library depth tier | DPTH-01 prerequisite paths across videos, DPTH-02 multi-video lessons and DPTH-03 Threads remain unstarted under the roadmap's accuracy entry gate. | Deferred until accuracy is demonstrated beyond the original proof |
| Rollout to the original checkout | Read-only inspection found the original Antemo checkout at `64c3ec1`; PR #14 merged to main as `83b1276`. This is a checkout comparison, not proof of which build is serving. No app installation or restart was performed. | Separate rollout step |

The old `.planning/STATE.md` still describes PROOF-01 and plan 04.1-07 as pending although the roadmap and requirements ledger close them. Its counters are stale and should not be converted into a completion percentage. This dated report uses the newer recorded evidence while retaining those historical documents.

## Current repair after PR #14

Native extraction now validates each pearl independently after JSON, envelope, unit and edge structure validation succeeds. A pearl with missing fields, extra fields or a mismatched source reference is omitted; independently valid pearls and units can continue. Missing prose is never fabricated and wrong source IDs are not guessed. Every omission is counted in host-owned `completeness.itemLosses`, with its real chunk window and reason. Any loss makes the saved result partial even when every chunk was processed.

Malformed JSON, an invalid envelope/unit/edge structure, invalid retained quotations, unresolved local links, and duplicate pearl timestamp identity still fail under the existing gates. When a rejected response has no surviving study items, that chunk fails. A failed rerun retains the saved analysis. This repair isolates pearl-level defects; it does not generally salvage arbitrary malformed objects or establish the truth of retained claims.

The study screen, completion notice, shared overlays and compiled documents disclose omitted insights separately from unprocessed sections. Share export/import retains the metadata. Study Path now follows source chronology: a high-confidence model relation cannot become a learning prerequisite merely because its quotation exists. Saved relation proposals and learner history remain intact; no relation-confirmation UI is added.

Existing saved analyses remain readable by the new code. Older binaries can reject new item-only partial results because their old completeness validator requires a failed whole chunk; importing those new results requires an updated reader. The original checkout was not changed, so this format was not written into its projects.

These changes address recovery and the consequences of unverified relationships. They do not correct every semantic claim. Remaining examples include lost qualifications, unsupported actors or movement phases, mechanism classifications, citation-to-insight mismatch, theme grouping and cross-project identity decisions.

Validation passes: 1,369 server tests, 376 web tests, both typechecks, production build and six browser tests. The browser tests cover both whole-section loss and item-only loss through the real saved-analysis API and page reload. Production route tests cover saved-result retention and share/export/import; independent review found no implementation blocker. These are software checks, not new model accuracy evidence.

The refreshed staged impact report enumerated 120 changed symbols and 108 affected flows across 23 files, with CRITICAL risk from the shared analysis contract and store. The full structured report and affected entrypoints were inspected. FTS remains unavailable and static interface/process coverage is bounded; this is supporting review evidence, not exhaustive safety proof.

An [offline replay](item-recovery-evidence-2026-12-01/offline-replay.json) at `fa2cd776e75877ad9b8a9629614b5dfc904756bf` preserves the frozen source/output bytes and makes no provider calls. Five captured responses run through the current native parser; P3's one successful raw response was not captured, so its unchanged intermediate is reused. Stored router decisions and deterministic selection with no themes replace generation. Outputs are stamped `stub` and kept outside application data.

| Case | Frozen result | Offline recovery simulation | Retained units / pearls / edges | Explicit pearl omissions |
| --- | --- | --- | --- | --- |
| P1 | Failed | Partial simulation | 11 / 0 / 3 | 7 schema failures |
| P2 | Failed | Still rejected by the strict edge-quote check | No final output | 1 schema failure before the later rejection |
| P3 | Partial | Partial simulation | 18 / 8 / 9 | 4 schema failures |
| C1 | Failed | Partial simulation | 25 / 8 / 8 | 2 invalid source references |

The three retained simulations pass the unchanged mechanical oracle. They are not new analyses generated by the model, do not establish prompt reliability or semantic accuracy, and receive no independent-holdout credit. Existing unsupported claims and relationships can still be present. P2's continued rejection shows that pearl recovery has not bypassed the downstream quote gate.

## What completion still requires

1. Demonstrate generation reliability with a frozen build, a prospectively defined acceptance protocol and complete attempts; keep all failed/partial cases in the denominator.
2. Review complete accepted outputs against prewritten source facts across all displayed surfaces. Quote occurrence and timestamp checks remain separate from semantic entailment.
3. Admit independent sources across relevant domains, including visual or slide evidence where captions cannot resolve a claim.
4. Exercise the current build through real learner attestation, review and compile/export, including partial-result visibility and history retention.
5. Validate cross-project grouping and relationship trust before opening the depth-tier work.
6. Install an approved revision and smoke-test the actual app as a distinct rollout action.

No new provider calls are part of this repair's offline validation. The prior four-attempt authorization is consumed; a further live comparison requires its own bounded authorization.
