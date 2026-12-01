import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useStudyLoopStore } from "./store";
import type { Analysis, Project } from "../lib/types";

const project: Project = { id: "retained", title: "Retained fixture", source: { type: "local", path: "/fixture.mp4" }, transcript: { type: "none" }, lastPosition: 0, watchedUpTo: 0, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" };
const partial: Analysis = { generatedAt: "2026-01-01T00:00:00Z", model: "fixture", version: 3, source: "model", pearls: [], concepts: [], themes: [], completeness: { status: "partial", plannedChunks: 2, successfulChunks: 1, skippedChunks: [{ index: 0, startSec: 0, endSec: 480, reason: "max_tokens" }] } };
const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });
const initial = useStudyLoopStore.getState();
beforeEach(() => { vi.useFakeTimers(); useStudyLoopStore.setState({ ...initial, currentProject: null, analysis: null, toasts: [] }); });
afterEach(() => { useStudyLoopStore.getState().clearProjectSession(); vi.unstubAllGlobals(); vi.useRealTimers(); });

function fallback(url: string): Response {
  if (url.endsWith("/projects/retained")) return json(project);
  if (url.endsWith("/transcript")) return json({ segments: [] });
  if (url.endsWith("/bubbles")) return json({ bubbles: [] });
  if (url.endsWith("/overlays")) return json({ overlays: [] });
  if (url.endsWith("/notes")) return new Response("");
  return json({});
}

describe("saved analysis recovery", () => {
  it("reopens saved partial output while retaining the failed rerun status", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/analyze/status")) return json({ state: "error", message: "Run failed" });
      if (url.endsWith("/analysis")) return json(partial);
      return fallback(url);
    }));
    await useStudyLoopStore.getState().loadProjectSession(project.id);
    expect(useStudyLoopStore.getState().analysis).toEqual(partial);
    expect(useStudyLoopStore.getState().analyzeStatus).toEqual({ state: "error", message: "Run failed" });
  });

  it("does not let a slow retained response overwrite the completed rerun", async () => {
    let release!: (response: Response) => void;
    const retainedRead = new Promise<Response>((resolve) => { release = resolve; });
    const complete: Analysis = { ...partial, generatedAt: "2026-01-02T00:00:00Z", completeness: { status: "complete", plannedChunks: 2, successfulChunks: 2, skippedChunks: [] } };
    let statusCalls = 0; let analysisCalls = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/analyze/status")) return json(++statusCalls === 1 ? { state: "running", pct: 90 } : { state: "done" });
      if (url.endsWith("/analysis")) return ++analysisCalls === 1 ? retainedRead : json(complete);
      return fallback(url);
    }));
    const loading = useStudyLoopStore.getState().loadProjectSession(project.id);
    await vi.advanceTimersByTimeAsync(1500);
    expect(statusCalls).toBe(1);
    release(json(partial));
    await loading;
    await vi.advanceTimersByTimeAsync(1000);
    expect(useStudyLoopStore.getState().analysis).toEqual(complete);
  });

  it.each([partial, { ...partial, completeness: { status: "partial", plannedChunks: 1, successfulChunks: 1, skippedChunks: [], itemLosses: [{ index: 0, startSec: 0, endSec: 480, kind: "pearl", reason: "schema_validation", count: 2 }] } } satisfies Analysis])("announces partial processing or validation rather than complete analysis", async (saved) => {
    useStudyLoopStore.setState({ currentProject: project });
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/analyze/status")) return json({ state: "done" });
      if (url.endsWith("/analysis")) return json(saved);
      return fallback(url);
    }));
    useStudyLoopStore.getState().pollAnalyzeStatus(project.id);
    await vi.advanceTimersByTimeAsync(1000);
    expect(useStudyLoopStore.getState().toasts.some((toast) => toast.message.startsWith("Partial analysis saved") && toast.kind === "info")).toBe(true);
    expect(useStudyLoopStore.getState().toasts.some((toast) => /Analysis complete/.test(toast.message))).toBe(false);
  });
});
