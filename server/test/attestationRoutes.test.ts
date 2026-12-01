import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { MAX_ATTESTATIONS_PER_PROJECT, type AttestationsFile } from "../src/lib/attestation.js";
import type { Analysis } from "../src/lib/analysis.js";

// Real routes and on-disk state; configuration is isolated before route import.
let routes: typeof import("../src/routes/attestation.js");
let configRoot: string;
let dataRoot: string;
let app: FastifyInstance;
let projectDir: string;
let statePath: string;
const priorConfigRoot = process.env.STUDYLOOP_CONFIG_DIR;
const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const baseUrl = `/api/projects/${PROJECT_ID}/attestations`;

beforeAll(async () => {
  configRoot = await fs.mkdtemp(path.join(os.tmpdir(), "studyloop-attestation-config-"));
  dataRoot = await fs.mkdtemp(path.join(os.tmpdir(), "studyloop-attestation-data-"));
  process.env.STUDYLOOP_CONFIG_DIR = configRoot;
  await fs.writeFile(path.join(configRoot, "config.json"), JSON.stringify({ dataDir: dataRoot, anthropicApiKey: null }));
  routes = await import("../src/routes/attestation.js");
  projectDir = path.join(dataRoot, "projects", PROJECT_ID);
  statePath = path.join(projectDir, "attestations.json");
  await fs.mkdir(projectDir, { recursive: true });
  await fs.writeFile(path.join(projectDir, "project.json"), JSON.stringify({
    id: PROJECT_ID, title: "Synthetic lesson", source: { type: "youtube", videoId: "synthetic", url: "https://youtu.be/synthetic" },
    transcript: { type: "none" }, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
  }));
});

beforeEach(async () => {
  app = Fastify();
  await app.register(routes.attestationRoutes);
  await app.ready();
});
afterEach(async () => { await app.close(); });
afterAll(async () => {
  if (priorConfigRoot === undefined) delete process.env.STUDYLOOP_CONFIG_DIR;
  else process.env.STUDYLOOP_CONFIG_DIR = priorConfigRoot;
  await fs.rm(configRoot, { recursive: true, force: true });
  await fs.rm(dataRoot, { recursive: true, force: true });
});

function entries(prefix: string, count = MAX_ATTESTATIONS_PER_PROJECT): AttestationsFile {
  return Object.fromEntries(Array.from({ length: count }, (_, index) => [`${prefix}-${index}`, {
    status: "attested" as const,
    userTake: `Original learner take ${index}  `,
    userBody: `Original body ${index}\n\nOnly in the stated condition.`,
    at: "2026-01-01T00:00:00Z",
  }]));
}

async function seed(currentIds: string[], state: AttestationsFile): Promise<void> {
  const analysis: Analysis = {
    generatedAt: "2026-01-01T00:00:00Z", model: "synthetic", version: 3, source: "model",
    pearls: [], concepts: [], themes: [], edges: [],
    units: currentIds.map((id) => ({ id, type: "CLAIM", label: id, summary: "Synthetic teaching.", body: "Synthetic teaching.",
      anchors: [{ t: 0, quote: "Synthetic teaching." }], confidence: 1, threshold: false })),
  };
  await fs.writeFile(path.join(projectDir, "analysis.json"), JSON.stringify(analysis));
  await fs.writeFile(statePath, JSON.stringify(state));
}

describe("attestation cap across analysis identity changes", () => {
  it("allows a current claim after 500 retired entries and retains every retired take through GET and disk", async () => {
    const retired = entries("retired");
    expect(Object.keys(retired)).toHaveLength(500);
    await seed(["current-hashed-claim"], retired);
    const response = await app.inject({ method: "PATCH", url: `${baseUrl}/current-hashed-claim`, payload: { status: "attested", userTake: "My new take" } });
    expect(response.statusCode).toBe(200);
    const updated = response.json<AttestationsFile>();
    expect(Object.keys(updated)).toHaveLength(501);
    expect(updated["current-hashed-claim"]).toMatchObject({ status: "attested", userTake: "My new take" });
    for (const [id, entry] of Object.entries(retired)) expect(updated[id]).toEqual(entry);
    expect(JSON.parse(await fs.readFile(statePath, "utf8"))).toEqual(updated);
    const read = await app.inject({ method: "GET", url: baseUrl });
    expect(read.statusCode).toBe(200);
    expect(read.json()).toEqual(updated);
  });

  it("still rejects a 501st active claim without changing current or retired state", async () => {
    const current = entries("current");
    const retired = entries("retired", 2);
    const state = { ...current, ...retired };
    await seed([...Object.keys(current), "current-500"], state);
    const before = await fs.readFile(statePath, "utf8");
    const response = await app.inject({ method: "PATCH", url: `${baseUrl}/current-500`, payload: { status: "attested" } });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ error: "Too many attestation entries for this project" });
    expect(await fs.readFile(statePath, "utf8")).toBe(before);
  });

  it("allows updates to an existing current claim at the active cap", async () => {
    const current = entries("current");
    const retired = entries("retired", 2);
    await seed(Object.keys(current), { ...current, ...retired });
    const response = await app.inject({ method: "PATCH", url: `${baseUrl}/current-0`, payload: { userTake: "Revised current take" } });
    expect(response.statusCode).toBe(200);
    const updated = response.json<AttestationsFile>();
    expect(Object.keys(updated)).toHaveLength(502);
    expect(updated["current-0"]).toMatchObject({ userTake: "Revised current take", userBody: current["current-0"].userBody });
    for (const [id, entry] of Object.entries({ ...current, ...retired })) {
      if (id !== "current-0") expect(updated[id]).toEqual(entry);
    }
  });

  it.each(["unknown", "retired-0"])("rejects noncurrent ID %s before applying the cap and leaves history intact", async (id) => {
    const retired = entries("retired");
    await seed(["current-hashed-claim"], retired);
    const before = await fs.readFile(statePath, "utf8");
    const response = await app.inject({ method: "PATCH", url: `${baseUrl}/${id}`, payload: { status: "attested" } });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ error: "Unknown unit id — it must exist in this project's current v3 analysis" });
    expect(await fs.readFile(statePath, "utf8")).toBe(before);
  });
});
