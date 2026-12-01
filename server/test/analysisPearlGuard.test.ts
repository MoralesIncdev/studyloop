import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Analysis, AnalysisLLMClientV3, ChunkV3Result } from "../src/lib/analysis.js";

// Exercise the production route and job against disposable files. Only the
// existing model-client injection seam is replaced; no provider call is made.
let analysisModule: typeof import("../src/lib/analysis.js");
let routeModule: typeof import("../src/routes/analyze.js");
let configRoot: string;
let dataRoot: string;
let app: FastifyInstance;
let analysisPath: string;
const previousConfigRoot = process.env.STUDYLOOP_CONFIG_DIR;
const previousFakeMode = process.env.STUDYLOOP_FAKE_ANALYSIS;
const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const unitLabel = "Synthetic teaching";
const priorAnalysis: Analysis = {
  generatedAt: "2026-01-01T00:00:00Z", model: "synthetic-prior", version: 2, source: "model",
  pearls: [], concepts: [], themes: [],
};
// Preserve formatting as well as values: a failed rerun must not rewrite it.
const priorBytes = ` ${JSON.stringify(priorAnalysis, null, 2)}\n\n`;

function client(pearlTime: number, linked: boolean, alterChunk?: (result: ChunkV3Result) => void): AnalysisLLMClientV3 {
  return {
    runRouter: async () => ({ kind: "ok", data: { domain: "generic" } }),
    runChunkV3: async () => {
      const data: ChunkV3Result = {
        pearls: [{ t: pearlTime, label: "Private synthetic pearl", insight: "Synthetic evidence.", importance: 2, unitLabel: linked ? unitLabel : "" }], edges: [],
        units: [{
          type: "CLAIM", label: unitLabel, summary: "Synthetic evidence.", body: "Synthetic evidence.",
          anchors: [{ t: 999, quote: "Synthetic evidence." }], confidence: 0.9,
        }],
      };
      alterChunk?.(data);
      return { kind: "ok", data };
    },
    runMergeV3: async (pearls) => ({
      kind: "ok", data: {
        pearls: [...pearls],
        themes: [],
      },
    }),
  };
}

beforeAll(async () => {
  configRoot = await fs.mkdtemp(path.join(os.tmpdir(), "studyloop-pearl-guard-config-"));
  dataRoot = await fs.mkdtemp(path.join(os.tmpdir(), "studyloop-pearl-guard-data-"));
  process.env.STUDYLOOP_CONFIG_DIR = configRoot;
  process.env.STUDYLOOP_FAKE_ANALYSIS = "1";
  await fs.writeFile(path.join(configRoot, "config.json"), JSON.stringify({ dataDir: dataRoot, anthropicApiKey: null }));
  // Config captures its root at import time, so imports follow isolation setup.
  analysisModule = await import("../src/lib/analysis.js");
  routeModule = await import("../src/routes/analyze.js");
});

afterAll(async () => {
  if (previousConfigRoot === undefined) delete process.env.STUDYLOOP_CONFIG_DIR;
  else process.env.STUDYLOOP_CONFIG_DIR = previousConfigRoot;
  if (previousFakeMode === undefined) delete process.env.STUDYLOOP_FAKE_ANALYSIS;
  else process.env.STUDYLOOP_FAKE_ANALYSIS = previousFakeMode;
  await fs.rm(configRoot, { recursive: true, force: true });
  await fs.rm(dataRoot, { recursive: true, force: true });
});

beforeEach(async () => {
  routeModule.analysisJobs.resetForTests(PROJECT_ID);
  const projectDir = path.join(dataRoot, "projects", PROJECT_ID);
  await fs.mkdir(projectDir, { recursive: true });
  const captionsPath = path.join(projectDir, "captions.json");
  await fs.writeFile(captionsPath, JSON.stringify({ segments: [{ start: 10, end: 15, text: "Synthetic evidence." }] }));
  await fs.writeFile(path.join(projectDir, "project.json"), JSON.stringify({
    id: PROJECT_ID, title: "Synthetic lesson", source: { type: "youtube", videoId: "synthetic", url: "https://youtu.be/synthetic" },
    transcript: { type: "file", path: "captions.json" }, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
  }));
  analysisPath = path.join(projectDir, "analysis.json");
  await fs.writeFile(analysisPath, priorBytes);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  app = Fastify();
  await app.register(routeModule.analyzeRoutes);
  await app.ready();
});

afterEach(async () => {
  analysisModule.__setAnalysisClientV3ForTests(null);
  routeModule.analysisJobs.resetForTests(PROJECT_ID);
  await app.close();
  vi.restoreAllMocks();
});

async function rerun(expectedState: "done" | "error"): Promise<Record<string, unknown>> {
  const started = await app.inject({ method: "POST", url: `/api/projects/${PROJECT_ID}/analyze`, payload: { force: true } });
  expect(started.statusCode, started.body).toBe(202);
  let status: Record<string, unknown> = {};
  await vi.waitFor(async () => {
    const response = await app.inject({ method: "GET", url: `/api/projects/${PROJECT_ID}/analyze/status` });
    expect(response.statusCode).toBe(200);
    status = response.json<Record<string, unknown>>();
    expect(status.state).toBe(expectedState);
  });
  return status;
}

describe("analysis job pearl timestamp guard", () => {
  it("rejects an unresolved out-of-range pearl and preserves the prior saved analysis byte-for-byte", async () => {
    analysisModule.__setAnalysisClientV3ForTests(client(350, false));
    const status = await rerun("error");
    expect(status).toEqual({ state: "error", message: "Analysis contains 1 pearl(s) with unresolved timestamps" });
    expect(await fs.readFile(analysisPath, "utf8")).toBe(priorBytes);
    const saved = await app.inject({ method: "GET", url: `/api/projects/${PROJECT_ID}/analysis` });
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toEqual(priorAnalysis);
  });

  it("still saves an out-of-range linked pearl at its unit's corrected anchor", async () => {
    analysisModule.__setAnalysisClientV3ForTests(client(350, true));
    await rerun("done");
    const saved = JSON.parse(await fs.readFile(analysisPath, "utf8")) as Analysis;
    expect(saved.units?.[0].anchors).toEqual([{ t: 10, quote: "Synthetic evidence." }]);
    expect(saved.pearls).toHaveLength(1);
    expect(saved.pearls[0].t).toBe(10);
    expect(saved.pearls[0].unitId).toBe(saved.units?.[0].id);
  });

  it("still saves a valid unlinked pearl without dropping or relocating it", async () => {
    analysisModule.__setAnalysisClientV3ForTests(client(12, false));
    await rerun("done");
    const saved = JSON.parse(await fs.readFile(analysisPath, "utf8")) as Analysis;
    expect(saved.pearls).toEqual([{ t: 12, label: "Private synthetic pearl", insight: "Synthetic evidence.", importance: 2 }]);
  });
});

describe("analysis route evidence gate and saved-analysis retention", () => {
  const invalidCases: Array<{ name: string; reason: string; alterChunk: (data: ChunkV3Result) => void }> = [
    {
      name: "a unit quotation absent from the transcript", reason: "quoteNotFound=1",
      alterChunk: data => { data.units[0].anchors = [{ t: 10, quote: "An absent synthetic quotation." }]; },
    },
    {
      name: "an edge quotation absent from its source chunk", reason: "edge_quote_not_found=1",
      alterChunk: data => {
        data.units.push({ ...data.units[0], label: "Second synthetic teaching" });
        data.edges.push({ sourceLabel: unitLabel, targetLabel: "Second synthetic teaching", type: "REQUIRES", quote: "An absent synthetic relationship.", confidence: 0.9 });
      },
    },
    {
      name: "a source anchor whose valid-range timestamp differs from the cited segment start", reason: "invalidSourceAnchors=1",
      alterChunk: data => { data.pearls[0].sourceAnchor = { segmentId: 0, quote: "Synthetic evidence." }; },
    },
    {
      name: "a source anchor with the wrong quotation", reason: "invalidSourceAnchors=1",
      alterChunk: data => { data.pearls[0].t = 10; data.pearls[0].sourceAnchor = { segmentId: 0, quote: "An absent synthetic quotation." }; },
    },
    {
      name: "a source anchor referring to an unknown segment", reason: "invalidSourceAnchors=1",
      alterChunk: data => { data.pearls[0].t = 10; data.pearls[0].sourceAnchor = { segmentId: 7, quote: "Synthetic evidence." }; },
    },
  ];

  it.each(invalidCases)("rejects $name and preserves the previous file exactly", async ({ reason, alterChunk }) => {
    analysisModule.__setAnalysisClientV3ForTests(client(12, false, alterChunk));
    const status = await rerun("error");
    expect(status.message).toContain(reason);
    expect(status.message).not.toMatch(/Synthetic|quotation|relationship/);
    expect(await fs.readFile(analysisPath, "utf8")).toBe(priorBytes);
    const response = await app.inject({ method: "GET", url: `/api/projects/${PROJECT_ID}/analysis` });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(priorAnalysis);
  });

  it("returns the verified source anchor through saved analysis and the analysis API", async () => {
    const sourceAnchor = { segmentId: 0, quote: "Synthetic evidence." };
    analysisModule.__setAnalysisClientV3ForTests(client(10, true, data => { data.pearls[0].sourceAnchor = sourceAnchor; }));
    await rerun("done");
    const saved = JSON.parse(await fs.readFile(analysisPath, "utf8")) as Analysis;
    expect(saved.pearls[0]).toMatchObject({ t: 10, sourceAnchor, unitId: saved.units?.[0].id });
    const response = await app.inject({ method: "GET", url: `/api/projects/${PROJECT_ID}/analysis` });
    expect(response.statusCode).toBe(200);
    expect(response.json().pearls).toEqual(saved.pearls);
  });
});
