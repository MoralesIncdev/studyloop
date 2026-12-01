import { beforeEach, describe, expect, it } from "vitest";
import { LLMAnalysisClient } from "../src/lib/analysis.js";
import { EXTRACTION_FIDELITY_PROMPT, SYNTHESIS_FIDELITY_PROMPT } from "../src/lib/analysisFidelity.js";
import { __resetLensRegistryCacheForTests } from "../src/lib/lenses.js";
import type { StructuredLLMCaller, StructuredLLMRequest } from "../src/lib/providers.js";

type MergePearl = Parameters<LLMAnalysisClient["runMergeV3"]>[0][number];

function captureCaller(response: unknown): { client: LLMAnalysisClient; requests: StructuredLLMRequest[] } {
  const requests: StructuredLLMRequest[] = [];
  const caller: StructuredLLMCaller = {
    call: async (request) => {
      requests.push(request);
      return { kind: "ok", text: JSON.stringify(response) };
    },
  };
  return { client: new LLMAnalysisClient(caller), requests };
}

// These test the real request boundary and the ability to return sparse output.
// The stub never evaluates source fidelity: only independent review of actual
// model output can establish whether the model follows these instructions.
describe("source-fidelity instructions at the LLM boundary", () => {
  beforeEach(() => __resetLensRegistryCacheForTests());

  it("delivers extraction rules after a domain lens without repairing ambiguous source text", async () => {
    const source = "[0:00] Put the brint beside this. Move it that way. Usually this helps, but only for a waxed tray.";
    const { client, requests } = captureCaller({ pearls: [], units: [], edges: [] });
    const result = await client.runChunkV3({ index: 0, startSec: 0, endSec: 20, text: source }, "physical_skill", "test-model");

    expect(result).toEqual({ kind: "ok", data: { pearls: [], units: [], edges: [] } });
    expect(requests).toHaveLength(1);
    const request = requests[0];
    expect(request.userPrompt).toContain(source);
    expect(request.system).not.toContain(source);
    expect(request.system).toContain(EXTRACTION_FIDELITY_PROMPT);
    expect(request.system.indexOf(EXTRACTION_FIDELITY_PROMPT)).toBeGreaterThan(request.system.indexOf("Domain lens: physical skill."));
    expect(request.system).not.toContain("a drill that isolates it");
    expect(request.system).not.toContain("said/shown in the video");
  });

  it("keeps supplied slide text within the extraction evidence boundary", async () => {
    const source = "[0:05] This dimension is unclear in the recording.";
    const slideText = "Slide deck text (pages 1–1)\nPage 1: Diagram omitted; width unspecified.";
    const { client, requests } = captureCaller({ pearls: [], units: [], edges: [] });
    await client.runChunkV3({ index: 0, startSec: 0, endSec: 15, text: source }, "generic", "test-model", slideText);

    expect(requests).toHaveLength(1);
    expect(requests[0].userPrompt).toContain(source);
    expect(requests[0].system).toContain(slideText);
    expect(requests[0].system.indexOf(EXTRACTION_FIDELITY_PROMPT)).toBeGreaterThan(requests[0].system.indexOf(slideText));
    expect(requests[0].system).not.toContain(SYNTHESIS_FIDELITY_PROMPT);
  });

  it("allows sparse notes to produce no themes without asserting whole-video coverage", async () => {
    const notes: MergePearl[] = [{
      t: 9,
      label: "Optional rest for this mixture",
      insight: "For this mixture, a short rest may help; it can be skipped when time is limited.",
      importance: 1,
      unitLabel: "",
      enrichment: false,
    }];
    const { client, requests } = captureCaller({ selections: [{ id: "pearl-0", importance: 1 }], themes: [] });
    const result = await client.runMergeV3(notes, "test-model");

    expect(result).toMatchObject({ kind: "ok", data: { themes: [] } });
    expect(requests).toHaveLength(1);
    expect(requests[0].userPrompt).toContain(JSON.stringify(notes.map((note, i) => ({ id: `pearl-${i}`, ...note }))));
    expect(requests[0].system).toContain(SYNTHESIS_FIDELITY_PROMPT);
    expect(requests[0].system).not.toContain(EXTRACTION_FIDELITY_PROMPT);
    expect(requests[0].system).not.toMatch(/2[–-]6 overarching themes|now that you can see everything|span the entire video/);
  });

  it("passes distinct conditions and enrichment flags intact to synthesis", async () => {
    const notes: MergePearl[] = [{
      t: 4,
      label: "Cool-room setting",
      insight: "In a cool room this example usually needs a longer setting time.",
      importance: 2,
      unitLabel: "Cool-room example",
      enrichment: false,
    }, {
      t: 12,
      label: "Warm-room uncertainty",
      insight: "The source does not specify the setting time in a warm room.",
      importance: 1,
      unitLabel: "Warm-room example",
      enrichment: true,
    }];
    const original = JSON.stringify(notes);
    const { client, requests } = captureCaller({ selections: notes.map((note, i) => ({ id: `pearl-${i}`, importance: note.importance })), themes: [] });
    const result = await client.runMergeV3(notes, "test-model");

    expect(requests[0].userPrompt).toContain(JSON.stringify(notes.map((note, i) => ({ id: `pearl-${i}`, ...note }))));
    expect(JSON.stringify(notes)).toBe(original);
    expect(result).toMatchObject({ kind: "ok", data: { pearls: notes, themes: [] } });
    expect(requests[0].system).toContain(SYNTHESIS_FIDELITY_PROMPT);
  });

  it("keeps extraction and synthesis instructions out of the routing call", async () => {
    const { client, requests } = captureCaller({ domain: "generic", noneFit: false, subject: "" });
    await client.runRouter("A short introductory narration.", "test-model");

    expect(requests).toHaveLength(1);
    expect(requests[0].system).not.toContain(EXTRACTION_FIDELITY_PROMPT);
    expect(requests[0].system).not.toContain(SYNTHESIS_FIDELITY_PROMPT);
  });
});
