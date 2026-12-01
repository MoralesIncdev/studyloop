import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Analysis } from "../src/lib/analysis.js";

// Config reads its root at import time; load the routes only after installing
// a disposable config, as in reviewRoutes.test.ts. No provider calls are made.
let configRoot: string;
let dataRoot: string;
let app: FastifyInstance;
let compileRoutes: typeof import("../src/routes/compile.js")["compileRoutes"];
let shareRoutes: typeof import("../src/routes/share.js")["shareRoutes"];
const previousConfigRoot = process.env.STUDYLOOP_CONFIG_DIR;
const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const partial: NonNullable<Analysis["completeness"]> = {
  status: "partial", plannedChunks: 3, successfulChunks: 2,
  skippedChunks: [{ index: 1, startSec: 420, endSec: 900, reason: "max_tokens" }],
};
const itemPartial: NonNullable<Analysis["completeness"]> = {
  status: "partial", plannedChunks: 2, successfulChunks: 2, skippedChunks: [],
  itemLosses: [
    { index: 0, startSec: 0, endSec: 480, kind: "pearl", reason: "schema_validation", count: 2 },
    { index: 1, startSec: 420, endSec: 600, kind: "pearl", reason: "invalid_evidence", count: 1 },
  ],
};

beforeAll(async () => {
  configRoot = await fs.mkdtemp(path.join(os.tmpdir(), "studyloop-export-config-"));
  dataRoot = await fs.mkdtemp(path.join(os.tmpdir(), "studyloop-export-data-"));
  process.env.STUDYLOOP_CONFIG_DIR = configRoot;
  await fs.writeFile(path.join(configRoot, "config.json"), JSON.stringify({ dataDir: dataRoot, anthropicApiKey: null }));
  ({ compileRoutes } = await import("../src/routes/compile.js"));
  ({ shareRoutes } = await import("../src/routes/share.js"));
});

afterAll(async () => {
  if (previousConfigRoot === undefined) delete process.env.STUDYLOOP_CONFIG_DIR;
  else process.env.STUDYLOOP_CONFIG_DIR = previousConfigRoot;
  await fs.rm(configRoot, { recursive: true, force: true });
  await fs.rm(dataRoot, { recursive: true, force: true });
});

beforeEach(async () => {
  await fs.rm(path.join(dataRoot, "projects"), { recursive: true, force: true });
  app = Fastify();
  await app.register(compileRoutes);
  await app.register(shareRoutes);
  await app.ready();
});
afterEach(async () => { await app.close(); });

async function seed(completeness: Analysis["completeness"], sourceAnchor?: Analysis["pearls"][number]["sourceAnchor"]): Promise<string> {
  const projectDir = path.join(dataRoot, "projects", PROJECT_ID);
  await fs.mkdir(projectDir, { recursive: true });
  await fs.writeFile(path.join(projectDir, "project.json"), JSON.stringify({
    id: PROJECT_ID, title: "Synthetic lesson", source: { type: "youtube", videoId: "abc123", url: "https://youtu.be/abc123" },
    transcript: { type: "none" }, createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z",
    lessonSummary: "My synthesis remains available.",
  }));
  await fs.writeFile(path.join(projectDir, "notes.md"), "My notes remain available.");
  const analysis: Analysis = {
    version: 3, source: "model", model: "synthetic-test", generatedAt: "2026-12-01T00:00:00Z", domain: "generic",
    units: [{ id: "u1", type: "CLAIM", label: "Available unit", summary: "An available summary.", body: "An available body.",
      confidence: 0.8, threshold: false, anchors: [{ t: 5, quote: "Synthetic evidence." }] }],
    pearls: [{ t: 5, label: "Available pearl", insight: "An available insight.", importance: 2, unitId: "u1", sourceAnchor }],
    concepts: [], edges: [], themes: [], completeness,
  };
  await fs.writeFile(path.join(projectDir, "analysis.json"), JSON.stringify(analysis));
  await fs.writeFile(path.join(projectDir, "attestations.json"), JSON.stringify({ u1: { status: "attested", at: "2026-12-01T00:00:00Z" } }));
  return projectDir;
}

describe("analysis completeness in exported artifacts", () => {
  it("preserves optional pearl provenance through share export, import, and overlay listing", async () => {
    const sourceAnchor = { segmentId: 2, quote: "Synthetic evidence." };
    const projectDir = await seed(undefined, sourceAnchor);
    const analysisPath = path.join(projectDir, "analysis.json");
    const original = await fs.readFile(analysisPath, "utf8");
    const expectedPearls = (JSON.parse(original) as Analysis).pearls;
    const exported = await app.inject({ method: "POST", url: `/api/projects/${PROJECT_ID}/export-analysis` });
    expect(exported.statusCode).toBe(200);
    const body = exported.json<{ path: string; bundle: { pearls: Analysis["pearls"] } }>();
    expect(body.bundle.pearls).toEqual(expectedPearls);
    expect(JSON.parse(await fs.readFile(body.path, "utf8")).pearls).toEqual(expectedPearls);
    const imported = await app.inject({ method: "POST", url: `/api/projects/${PROJECT_ID}/import-analysis`, payload: { path: body.path } });
    expect(imported.statusCode).toBe(201);
    expect(imported.json().bundle.pearls).toEqual(expectedPearls);
    const overlays = await app.inject({ method: "GET", url: `/api/projects/${PROJECT_ID}/overlays` });
    expect(overlays.statusCode).toBe(200);
    expect(overlays.json().overlays[0].bundle.pearls).toEqual(expectedPearls);
    expect(await fs.readFile(analysisPath, "utf8")).toBe(original);
  });

  it("carries stored partial metadata into the response and saved compiled document without changing source analysis", async () => {
    const projectDir = await seed(partial);
    const original = await fs.readFile(path.join(projectDir, "analysis.json"), "utf8");
    const response = await app.inject({ method: "POST", url: `/api/projects/${PROJECT_ID}/compile` });
    expect(response.statusCode).toBe(200);
    const body = response.json<{ path: string; markdown: string }>();
    expect(body.markdown).toContain("**Partial AI analysis:** 1 of 3 overlapping transcript sections");
    expect(body.markdown).toContain("My notes remain available.");
    expect(body.markdown).toContain("My synthesis remains available.");
    expect(body.markdown).toContain("An available body.");
    expect(body.markdown).toContain("An available insight.");
    expect(await fs.readFile(body.path, "utf8")).toBe(body.markdown);
    expect(await fs.readFile(path.join(projectDir, "analysis.json"), "utf8")).toBe(original);
  });

  it.each<Analysis["completeness"]>([
    undefined,
    { status: "complete", plannedChunks: 3, successfulChunks: 3, skippedChunks: [] },
    partial,
    itemPartial,
  ])("preserves completeness through saved share export, import, and overlay listing", async (completeness) => {
    await seed(completeness);
    const exported = await app.inject({ method: "POST", url: `/api/projects/${PROJECT_ID}/export-analysis` });
    expect(exported.statusCode).toBe(200);
    const body = exported.json<{ path: string; bundle: { completeness?: Analysis["completeness"]; notes: string } }>();
    expect(body.bundle.completeness).toEqual(completeness);
    expect(body.bundle.notes).toBe("My notes remain available.");
    const saved = JSON.parse(await fs.readFile(body.path, "utf8"));
    expect(saved.completeness).toEqual(completeness);
    const imported = await app.inject({ method: "POST", url: `/api/projects/${PROJECT_ID}/import-analysis`, payload: { path: body.path } });
    expect(imported.statusCode).toBe(201);
    expect(imported.json().bundle.completeness).toEqual(completeness);
    const overlays = await app.inject({ method: "GET", url: `/api/projects/${PROJECT_ID}/overlays` });
    expect(overlays.statusCode).toBe(200);
    expect(overlays.json().overlays).toHaveLength(1);
    expect(overlays.json().overlays[0].bundle.completeness).toEqual(completeness);
    if (completeness === undefined) expect(saved).not.toHaveProperty("completeness");
  });
});
