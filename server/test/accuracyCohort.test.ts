import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { assessAccuracyCase } from "../src/lib/accuracyCohort.js";
import { auditAccuracyCohort, assertReportOutsideProjects } from "../src/scripts/auditAccuracyCohort.js";

function fixture() {
  return {
    project: { id: "project-1", title: "PRIVATE TITLE", source: { type: "local", path: "/private/corpus/video.mp4" }, transcript: { type: "file", path: "captions.json" }, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" },
    analysis: {
      generatedAt: "2026-01-01T00:00:00Z", model: "test-model", version: 3, source: "model", domain: "physical_skill",
      units: [{ id: "unit-1", type: "CLAIM", label: "PRIVATE UNIT", summary: "PRIVATE SUMMARY", body: "PRIVATE BODY", confidence: 0.9, anchors: [{ t: 0, quote: "PRIVATE QUOTE" }] }],
      edges: [], concepts: [], themes: [],
      pearls: [{ t: 1, label: "PRIVATE PEARL", insight: "PRIVATE INSIGHT", importance: 2, unitId: "unit-1" }],
    },
    captions: { segments: [{ start: 0, end: 5, text: "PRIVATE QUOTE" }] },
  };
}

describe("cohort admission and mechanical checks", () => {
  it("keeps a mechanically clean run on HOLD and separates quote matches from pearl ranges", () => {
    const result = assessAccuracyCase(fixture());
    expect(result.admission.eligible).toBe(true);
    expect(result.mechanicalVerdict).toBe("PASS");
    expect(result.anchors).toMatchObject({ unitAnchorChecks: 1, pearlRangeChecks: 1, quoteMatches: { exact: 1, normalized: 0 }, toleranceSec: 15 });
    expect(result.reviewGate).toMatchObject({ status: "PASS", untouchedCards: 0, attestedCards: 2, dismissedCards: 0, undoneCards: 0 });
    expect(result.depthTierGate.verdict).toBe("HOLD");
    expect(result.depthTierGate.missingEvidence).toContain("independent_semantic_and_safety_audit");
  });

  it("rejects the zero-unit false positive even when the unchanged oracle would have no violations", () => {
    const data = fixture();
    data.analysis.units = [];
    data.analysis.pearls = [];
    const result = assessAccuracyCase(data);
    expect(result.admission.reasons).toContain("empty_units");
    expect(result.mechanicalVerdict).toBe("NOT_RUN");
    expect(result.anchors).toBeNull();
  });

  it("excludes explicitly partial processing even when all available anchors would pass", () => {
    const data = fixture();
    const result = assessAccuracyCase({ ...data, analysis: { ...data.analysis, completeness: {
      status: "partial", plannedChunks: 2, successfulChunks: 1,
      skippedChunks: [{ index: 1, startSec: 420, endSec: 900, reason: "max_tokens" }],
    } } });
    expect(result.admission).toEqual({ eligible: false, reasons: ["partial_analysis"] });
    expect(result.mechanicalVerdict).toBe("NOT_RUN");
    expect(result.anchors).toBeNull();
    expect(result.depthTierGate.verdict).toBe("HOLD");
  });

  it.each(["stub", undefined])("does not infer real model provenance from %s", (source) => {
    const data = fixture();
    const analysis: Record<string, unknown> = { ...data.analysis, source };
    const result = assessAccuracyCase({ ...data, analysis });
    expect(result.admission.reasons).toContain("requires_explicit_model_provenance");
  });

  it("excludes legacy version, duplicate ids, and unanchored units", () => {
    const data = fixture();
    data.analysis.version = 2;
    data.analysis.units.push({ ...data.analysis.units[0], anchors: [] });
    const result = assessAccuracyCase(data);
    expect(result.admission.reasons).toEqual(expect.arrayContaining(["requires_explicit_v3_analysis", "duplicate_unit_ids", "missing_or_blank_unit_anchor"]));
  });

  it("fails an actual drifting quote at the unchanged tolerance", () => {
    const data = fixture();
    data.analysis.units[0].anchors[0].t = 16;
    const result = assessAccuracyCase(data);
    expect(result.mechanicalVerdict).toBe("FAIL");
    expect(result.anchors?.violations.timeDrift).toBe(1);
    expect(result.depthTierGate.verdict).toBe("HOLD");
  });

  it("rejects orphan links and blank edge quotes before claiming eligibility", () => {
    const data = fixture();
    const result = assessAccuracyCase({ ...data, analysis: { ...data.analysis, edges: [{ source: "unit-1", target: "missing", type: "REQUIRES", quote: "", confidence: 0.5 }] } });
    expect(result.admission.reasons).toEqual(expect.arrayContaining(["invalid_edge_endpoint", "blank_edge_quote"]));
  });

  it("exercises cluster-member review gating without mutating the input", () => {
    const data = fixture();
    const analysis = { ...data.analysis, units: [{ ...data.analysis.units[0], type: "CLUSTER", members: [{ label: "one", body: "first" }, { label: "two", body: "second" }] }] };
    const before = JSON.stringify(analysis);
    const result = assessAccuracyCase({ ...data, analysis });
    expect(result.reviewGate).toMatchObject({ status: "PASS", attestedCards: 3, expectedAttestedCards: 3, dismissedCards: 0 });
    expect(JSON.stringify(analysis)).toBe(before);
  });

  it.each([6, Number.POSITIVE_INFINITY])("excludes a cluster member timestamp outside the finite transcript range: %s", (anchorSec) => {
    const data = fixture();
    const analysis = { ...data.analysis, units: [{ ...data.analysis.units[0], type: "CLUSTER", members: [
      { label: "one", body: "first", anchorSec }, { label: "two", body: "second", anchorSec: 0 },
    ] }] };
    const result = assessAccuracyCase({ ...data, analysis });
    expect(result.admission.reasons).toContain("invalid_cluster_member_timestamp");
    expect(result.mechanicalVerdict).toBe("NOT_RUN");
  });

  it("fails review derivation when distinct pearls collide on a card identity", () => {
    const data = fixture();
    data.analysis.pearls.push({ ...data.analysis.pearls[0], label: "SECOND PRIVATE PEARL", insight: "A different insight" });
    const result = assessAccuracyCase({ ...data, attestations: { "unit-1": { status: "attested", at: "2026-01-01T00:00:00Z" } } });
    expect(result.admission.eligible).toBe(true);
    expect(result.anchors?.violations).toMatchObject({ unit: 0, edge: 0, pearl: 0 });
    expect(result.reviewGate).toMatchObject({
      status: "FAIL", attestedCards: 3, expectedAttestedCards: 3,
      duplicateCardIdsByState: { untouched: 0, attested: 1, dismissed: 0, undone: 0, stored: 1 },
    });
    expect(result.mechanicalVerdict).toBe("FAIL");
  });
});

describe("cohort file audit", () => {
  let root: string;
  let projectDir: string;
  let manifestPath: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "studyloop-cohort-"));
    projectDir = path.join(root, "private-project");
    manifestPath = path.join(root, "manifest.json");
    await fs.mkdir(projectDir);
    const data = fixture();
    for (const [name, value] of Object.entries(data)) await fs.writeFile(path.join(projectDir, `${name}.json`), JSON.stringify(value));
    await fs.writeFile(manifestPath, JSON.stringify({ applicationCommit: "abcdef1", cases: [{ caseId: "c1", sourceId: "PRIVATE SOURCE", cohort: "historical", projectDir: "private-project" }] }));
  });
  afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });

  it("hashes actual inputs, preserves them, excludes historical cases from holdout counts and emits no source content", async () => {
    const before = await fs.readFile(path.join(projectDir, "analysis.json"), "utf8");
    const out = path.join(root, "reports");
    const summary = await auditAccuracyCohort(manifestPath, out);
    const report = JSON.parse(await fs.readFile(path.join(out, "case-c1.json"), "utf8"));
    expect(summary.admittedCases).toBe(1);
    expect(summary.distinctAdmittedHoldoutSources).toBe(0);
    expect(summary.depthTierGate.verdict).toBe("HOLD");
    expect(report.inputSha256["analysis.json"]).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify({ summary, report })).not.toMatch(/PRIVATE|\/private\/corpus|private-project/);
    expect(await fs.readFile(path.join(projectDir, "analysis.json"), "utf8")).toBe(before);
  });

  it("does not count repeated holdouts or proof-source reruns as independent holdout sources", async () => {
    const independentDir = path.join(root, "independent-project");
    await fs.mkdir(independentDir);
    const independent = fixture();
    independent.project.source.path = "/private/corpus/independent.mp4";
    independent.captions.segments[0].text += " Another source.";
    for (const [name, value] of Object.entries(independent)) await fs.writeFile(path.join(independentDir, `${name}.json`), JSON.stringify(value));
    await fs.writeFile(manifestPath, JSON.stringify({ applicationCommit: "abcdef1", cases: [
      { caseId: "p", sourceId: "proof", cohort: "proof", projectDir },
      { caseId: "repeat-proof", sourceId: "proof", cohort: "holdout", projectDir },
      { caseId: "h1", sourceId: "new", cohort: "holdout", projectDir: independentDir },
      { caseId: "h2", sourceId: "new", cohort: "holdout", projectDir: independentDir },
    ] }));
    const summary = await auditAccuracyCohort(manifestPath, path.join(root, "reports"));
    expect(summary.distinctAdmittedHoldoutSources).toBe(1);
    expect(summary.admittedHoldoutCases).toBe(2);
    expect(summary.holdoutCasesSharingProofSource).toBe(1);
    expect(summary.repeatedSourceCases).toBe(2);
  });

  it.each([
    ["proof", "declared-source"], ["proof", "canonical-project"], ["proof", "captions-digest"],
    ["historical", "declared-source"], ["historical", "canonical-project"], ["historical", "captions-digest"],
  ] as const)("excludes a holdout reusing a %s case by %s", async (cohort, identity) => {
    const candidateDir = path.join(root, "candidate");
    if (identity === "canonical-project") {
      await fs.symlink(projectDir, candidateDir);
    } else {
      await fs.mkdir(candidateDir);
      const candidate = fixture();
      candidate.project.source.path = "/private/corpus/candidate.mp4";
      if (identity === "declared-source") candidate.captions.segments[0].text += " Different transcript bytes.";
      for (const [name, value] of Object.entries(candidate)) await fs.writeFile(path.join(candidateDir, `${name}.json`), JSON.stringify(value));
    }
    await fs.writeFile(manifestPath, JSON.stringify({ applicationCommit: "abcdef1", cases: [
      { caseId: "reference", sourceId: "PRIVATE REFERENCE", cohort, projectDir },
      { caseId: "candidate", sourceId: identity === "declared-source" ? "PRIVATE REFERENCE" : "PRIVATE ALIAS", cohort: "holdout", projectDir: candidateDir },
    ] }));
    const summary = await auditAccuracyCohort(manifestPath, path.join(root, "reports"));
    expect(summary.admittedHoldoutCases).toBe(0);
    expect(summary.distinctAdmittedHoldoutSources).toBe(0);
    expect(summary.holdoutExclusionReasonCounts).toEqual({ [`reused_${cohort}_source`]: 1 });
    expect(summary.caseReports[1].holdoutAdmission).toEqual({ eligible: false, reasons: [`reused_${cohort}_source`] });
    expect(JSON.stringify(summary)).not.toMatch(/PRIVATE|private-project|private\/corpus/);
  });

  it("deduplicates exact transcript copies with different declared holdout source IDs", async () => {
    const copyDir = path.join(root, "copy");
    await fs.mkdir(copyDir);
    for (const [name, value] of Object.entries(fixture())) await fs.writeFile(path.join(copyDir, `${name}.json`), JSON.stringify(value));
    await fs.writeFile(manifestPath, JSON.stringify({ applicationCommit: "abcdef1", cases: [
      { caseId: "h1", sourceId: "one", cohort: "holdout", projectDir },
      { caseId: "h2", sourceId: "two", cohort: "holdout", projectDir: copyDir },
    ] }));
    const summary = await auditAccuracyCohort(manifestPath, path.join(root, "reports"));
    expect(summary.admittedHoldoutCases).toBe(2);
    expect(summary.distinctAdmittedHoldoutSources).toBe(1);
    expect(summary.repeatedSourceCases).toBe(1);
  });

  it("records invalid JSON as an exclusion without leaking the parse error or stopping other cases", async () => {
    await fs.writeFile(path.join(projectDir, "analysis.json"), "PRIVATE MALFORMED JSON");
    const summary = await auditAccuracyCohort(manifestPath, path.join(root, "reports"));
    expect(summary.excludedCases).toBe(1);
    expect(summary.caseReports[0].admission.reasons).toContain("invalid_json_analysis");
    expect(JSON.stringify(summary)).not.toContain("PRIVATE");
  });

  it("retains a partial attempt in the denominator without counting it as an admitted holdout", async () => {
    const data = fixture();
    await fs.writeFile(path.join(projectDir, "analysis.json"), JSON.stringify({ ...data.analysis, completeness: {
      status: "partial", plannedChunks: 2, successfulChunks: 1,
      skippedChunks: [{ index: 1, startSec: 420, endSec: 900, reason: "max_tokens" }],
    } }));
    await fs.writeFile(manifestPath, JSON.stringify({ applicationCommit: "abcdef1", cases: [
      { caseId: "p1", sourceId: "PRIVATE SOURCE", cohort: "holdout", projectDir },
    ] }));
    const summary = await auditAccuracyCohort(manifestPath, path.join(root, "reports"));
    expect(summary).toMatchObject({ cases: 1, excludedCases: 1, admittedCases: 0, admittedHoldoutCases: 0, distinctAdmittedHoldoutSources: 0, mechanicallyPassingCases: 0 });
    expect(summary.caseReports[0].admission.reasons).toContain("partial_analysis");
  });

  it("refuses writes inside any project, including through a symlink", async () => {
    await expect(assertReportOutsideProjects(path.join(projectDir, "reports"), [projectDir])).rejects.toThrow("outside");
    const alias = path.join(root, "alias");
    await fs.symlink(projectDir, alias);
    await expect(auditAccuracyCohort(manifestPath, path.join(alias, "new-reports"))).rejects.toThrow("outside");
    await expect(fs.stat(path.join(projectDir, "new-reports"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("refuses to overwrite a symlinked report file pointing at a source", async () => {
    const out = path.join(root, "reports");
    await fs.mkdir(out);
    const source = path.join(projectDir, "analysis.json");
    const before = await fs.readFile(source, "utf8");
    await fs.symlink(source, path.join(out, "case-c1.json"));
    await expect(auditAccuracyCohort(manifestPath, out)).rejects.toMatchObject({ code: "EEXIST" });
    expect(await fs.readFile(source, "utf8")).toBe(before);
  });

  it("refuses an existing report directory before adding any files from a second audit", async () => {
    const out = path.join(root, "reports");
    await auditAccuracyCohort(manifestPath, out);
    const files = await fs.readdir(out);
    const originalSummary = await fs.readFile(path.join(out, "summary.json"), "utf8");
    await fs.writeFile(manifestPath, JSON.stringify({ applicationCommit: "abcdef1", cases: [
      { caseId: "new-case", sourceId: "new-source", cohort: "holdout", projectDir },
    ] }));
    await expect(auditAccuracyCohort(manifestPath, out)).rejects.toMatchObject({ code: "EEXIST" });
    expect(await fs.readdir(out)).toEqual(files);
    expect(await fs.readFile(path.join(out, "summary.json"), "utf8")).toBe(originalSummary);
  });
});
