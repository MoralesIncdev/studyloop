#!/usr/bin/env node
// Read-only, offline cohort audit. The output never contains project paths,
// titles, source text, quotes, model output, or attestations. All project inputs
// are hashed; reports are written only outside every supplied project directory.
// Manifest case IDs are public: the auditor must choose opaque pseudonyms.
// Usage: npx tsx src/scripts/auditAccuracyCohort.ts manifest.json --out reports
import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { AccuracyManifestSchema, assessAccuracyCase, excludedAssessment, type AccuracyCase, type CaseAssessment } from "../lib/accuracyCohort.js";

const INPUT_NAMES = ["project.json", "captions.json", "analysis.json", "attestations.json", "slides.json"] as const;
type InputName = typeof INPUT_NAMES[number];
const OPTIONAL = new Set<InputName>(["attestations.json", "slides.json"]);
const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

// Resolve the nearest existing parent too, so an output created beneath a
// symlink cannot bypass the read-only guard when the leaf doesn't exist yet.
async function canonicalPath(input: string): Promise<string> {
  const resolved = path.resolve(input);
  try { return await fs.realpath(resolved); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const parent = path.dirname(resolved);
    if (parent === resolved) throw error;
    return path.join(await canonicalPath(parent), path.basename(resolved));
  }
}

export async function assertReportOutsideProjects(outDir: string, projectDirs: string[]): Promise<void> {
  const out = await canonicalPath(outDir);
  for (const projectDir of projectDirs) {
    const project = await canonicalPath(projectDir);
    const relative = path.relative(project, out);
    if (relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))) {
      throw new Error("Report output must be outside every project directory");
    }
  }
}

interface CaseReport extends CaseAssessment {
  caseId: string;
  cohort: AccuracyCase["cohort"];
  sourceIdSha256: string;
  inputSha256: Partial<Record<InputName, string>>;
  domainSha256?: string;
  slidesPresent: boolean;
  holdoutAdmission?: { eligible: boolean; reasons: string[] };
}

async function readCase(item: AccuracyCase, baseDir: string): Promise<CaseReport> {
  const projectDir = path.resolve(baseDir, item.projectDir);
  const hashes: Partial<Record<InputName, string>> = {};
  const data: Partial<Record<InputName, unknown>> = {};
  const errors: string[] = [];
  for (const name of INPUT_NAMES) {
    let bytes: Buffer;
    try { bytes = await fs.readFile(path.join(projectDir, name)); } catch (error) {
      if (OPTIONAL.has(name) && (error as NodeJS.ErrnoException).code === "ENOENT") continue;
      errors.push(`unreadable_${name.replace(".json", "")}`);
      continue;
    }
    hashes[name] = digest(bytes);
    try { data[name] = JSON.parse(bytes.toString("utf8")); } catch { errors.push(`invalid_json_${name.replace(".json", "")}`); }
  }
  const assessment = errors.length ? excludedAssessment(errors) : assessAccuracyCase({
    project: data["project.json"], analysis: data["analysis.json"], captions: data["captions.json"], attestations: data["attestations.json"],
  });
  return {
    caseId: item.caseId, cohort: item.cohort, sourceIdSha256: digest(item.sourceId), inputSha256: hashes,
    domainSha256: typeof (data["analysis.json"] as { domain?: unknown } | undefined)?.domain === "string"
      ? digest((data["analysis.json"] as { domain: string }).domain) : undefined,
    slidesPresent: hashes["slides.json"] !== undefined,
    ...assessment,
  };
}

export async function auditAccuracyCohort(manifestPath: string, outDir: string) {
  const manifestBytes = await fs.readFile(manifestPath);
  let manifestRaw: unknown;
  try { manifestRaw = JSON.parse(manifestBytes.toString("utf8")); } catch { throw new Error("Invalid manifest JSON"); }
  const parsed = AccuracyManifestSchema.safeParse(manifestRaw);
  if (!parsed.success) throw new Error("Invalid cohort manifest: require commit, unique safe case IDs, source IDs, cohort and projectDir");
  const manifest = parsed.data;
  const baseDir = path.dirname(path.resolve(manifestPath));
  await assertReportOutsideProjects(outDir, manifest.cases.map((item) => path.resolve(baseDir, item.projectDir)));
  const cases: CaseReport[] = [];
  for (const item of manifest.cases) cases.push(await readCase(item, baseDir));
  // Treat matching declarations, canonical directories, or exact transcript
  // bytes as the same candidate source, including aliases linked transitively.
  // Canonical paths stay internal and are never serialized into a report.
  const groups = cases.map((_, index) => index);
  const groupOf = (index: number): number => {
    while (groups[index] !== index) { groups[index] = groups[groups[index]]; index = groups[index]; }
    return index;
  };
  const identities = new Map<string, number>();
  for (let index = 0; index < cases.length; index++) {
    const item = cases[index];
    const canonicalProject = await canonicalPath(path.resolve(baseDir, manifest.cases[index].projectDir));
    const keys = [`source:${item.sourceIdSha256}`, `project:${canonicalProject}`];
    if (item.inputSha256["captions.json"]) keys.push(`captions:${item.inputSha256["captions.json"]}`);
    for (const key of keys) {
      const previous = identities.get(key);
      if (previous !== undefined) groups[groupOf(index)] = groupOf(previous);
      identities.set(key, index);
    }
  }
  const proofGroups = new Set(cases.flatMap((item, index) => item.cohort === "proof" ? [groupOf(index)] : []));
  const historicalGroups = new Set(cases.flatMap((item, index) => item.cohort === "historical" ? [groupOf(index)] : []));
  const holdoutExclusionReasonCounts: Record<string, number> = {};
  for (let index = 0; index < cases.length; index++) {
    const item = cases[index];
    if (item.cohort !== "holdout") continue;
    const reasons: string[] = [];
    if (!item.admission.eligible) reasons.push("case_not_admitted");
    if (proofGroups.has(groupOf(index))) reasons.push("reused_proof_source");
    if (historicalGroups.has(groupOf(index))) reasons.push("reused_historical_source");
    item.holdoutAdmission = { eligible: reasons.length === 0, reasons };
    for (const reason of reasons) holdoutExclusionReasonCounts[reason] = (holdoutExclusionReasonCounts[reason] ?? 0) + 1;
  }
  const admittedHoldouts = cases.filter((item) => item.holdoutAdmission?.eligible);
  const summary = {
    schemaVersion: 1,
    checkedAt: new Date().toISOString(),
    applicationCommit: manifest.applicationCommit,
    applicationCommitMeaning: "declared_evaluator_commit_not_verified_generation_provenance",
    manifestSha256: digest(manifestBytes),
    inputContract: "captions.json must contain the exact effective transcript used by analysis; identity is declared, not proven by this audit",
    sourceIdentityPolicy: "Matching source IDs, canonical project directories, or exact captions bytes join a source group; aliases may remain undetected",
    cases: cases.length,
    admittedCases: cases.filter((item) => item.admission.eligible).length,
    excludedCases: cases.filter((item) => !item.admission.eligible).length,
    mechanicallyPassingCases: cases.filter((item) => item.mechanicalVerdict === "PASS").length,
    mechanicallyFailingCases: cases.filter((item) => item.mechanicalVerdict === "FAIL").length,
    cohortCounts: Object.fromEntries((["holdout", "historical", "proof"] as const).map((cohort) => [cohort, cases.filter((item) => item.cohort === cohort).length])),
    admittedHoldoutCases: admittedHoldouts.length,
    distinctAdmittedHoldoutSources: new Set(cases.flatMap((item, index) => item.holdoutAdmission?.eligible ? [groupOf(index)] : [])).size,
    distinctAdmittedHoldoutDomains: new Set(admittedHoldouts.map((item) => item.domainSha256).filter(Boolean)).size,
    holdoutCasesSharingProofSource: cases.filter((item, index) => item.cohort === "holdout" && proofGroups.has(groupOf(index))).length,
    holdoutCasesSharingHistoricalSource: cases.filter((item, index) => item.cohort === "holdout" && historicalGroups.has(groupOf(index))).length,
    holdoutExclusionReasonCounts,
    repeatedSourceCases: cases.length - new Set(cases.map((_, index) => groupOf(index))).size,
    depthTierGate: {
      verdict: "HOLD",
      reason: "Mechanical checks cannot establish semantic accuracy, genuine learner use, slide provenance or cross-project merge correctness",
    },
    limitations: [
      "Unit quotes and 15-second anchor tolerance use the unchanged committed oracle",
      "Edge quote existence does not establish relationship correctness; pearls receive range checks only",
      "Pure review derivation is not a live review queue, persisted scheduling, or proof of learner action",
      "Historical and proof cases never count as holdout sources; duplicates are not independent sources",
      "No pass rate is an extraction-accuracy score; no automatic depth-tier PASS is emitted",
    ],
    caseReports: cases.map((item) => ({ caseId: item.caseId, cohort: item.cohort, admission: item.admission, holdoutAdmission: item.holdoutAdmission, mechanicalVerdict: item.mechanicalVerdict, report: `case-${item.caseId}.json` })),
  };
  await fs.mkdir(path.dirname(path.resolve(outDir)), { recursive: true });
  await fs.mkdir(outDir, { recursive: false });
  // Exclusive creates prevent accidental replacement (including symlinks to
  // inputs). Every audit gets a fresh report directory, preserving old evidence.
  for (const report of cases) await fs.writeFile(path.join(outDir, `case-${report.caseId}.json`), `${JSON.stringify(report, null, 2)}\n`, { flag: "wx" });
  await fs.writeFile(path.join(outDir, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`, { flag: "wx" });
  return summary;
}

async function main(): Promise<void> {
  const [manifest, flag, out, ...rest] = process.argv.slice(2);
  if (!manifest || flag !== "--out" || !out || rest.length) throw new Error("Usage: auditAccuracyCohort.ts manifest.json --out reports");
  const summary = await auditAccuracyCohort(manifest, out);
  console.log(`Cohort audit: ${summary.cases} cases, ${summary.admittedCases} admitted, ${summary.mechanicallyFailingCases} mechanical failures, ${summary.excludedCases} excluded. Depth-tier gate: HOLD.`);
  process.exitCode = summary.mechanicallyFailingCases || summary.excludedCases ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch(() => {
    // Error objects from filesystem/schema libraries may contain private paths
    // and source values. Keep CLI stderr safe; callers can inspect exit status.
    console.error("Cohort audit could not complete. Check the manifest, readable inputs, and an output directory outside the projects.");
    process.exitCode = 1;
  });
}
