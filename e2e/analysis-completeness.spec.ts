import { test, expect } from "@playwright/test";
import fs from "node:fs/promises";
import path from "node:path";

for (const mode of ["sections", "insights"] as const) {
test(`saved partial analysis (${mode}) stays visible after a failed rerun and reload`, async ({ page }) => {
  // Disposable seeded data only. The failure status is simulated; the saved
  // analysis is read through the real API, schema and browser store.
  const projectId = "c9b3be38-c152-4eb9-a397-476b3616022a";
  const file = path.resolve("e2e/.tmp/data/projects", projectId, "analysis.json");
  const before = await fs.readFile(file);
  const analysis = JSON.parse(before.toString());
  analysis.completeness = mode === "sections"
    ? { status: "partial", plannedChunks: 2, successfulChunks: 1, skippedChunks: [{ index: 0, startSec: 0, endSec: 8, reason: "max_tokens" }] }
    : { status: "partial", plannedChunks: 1, successfulChunks: 1, skippedChunks: [], itemLosses: [{ index: 0, startSec: 0, endSec: 8, kind: "pearl", reason: "schema_validation", count: 2 }] };
  const notice = mode === "sections" ? "Partial analysis: 1 of 2 sections processed" : "Partial analysis: 1 section processed. 2 proposed insights were omitted";
  await fs.writeFile(file, JSON.stringify(analysis));
  try {
    await page.route(`**/api/projects/${projectId}/analyze/status`, (route) => route.fulfill({ json: { state: "error", message: "Fixture rerun failed" } }));
    await page.goto("/#/library");
    await page.getByRole("button", { name: /Study Loop Smoke Fixture/ }).click();
    await expect(page.getByRole("status").filter({ hasText: notice })).toBeVisible();
    await expect(page.getByRole("status").filter({ hasText: "Your saved result is still available" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Re-analyze", exact: true })).toBeEnabled();
    await page.reload();
    await expect(page.getByRole("status").filter({ hasText: notice })).toBeVisible();
    await expect(page.getByRole("button", { name: "Re-analyze", exact: true })).toBeEnabled();
    await page.screenshot({ path: `../accuracy-private/recovery-partial-${mode}-ui.png`, fullPage: true });
  } finally {
    await fs.writeFile(file, before);
  }
});
}
