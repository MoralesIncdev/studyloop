import { describe, expect, it, vi } from "vitest";
import { chunkTranscript, LLMAnalysisClient, PearlSchema, runAnalysisJobV3, type TranscriptChunk } from "../src/lib/analysis.js";
import { createPearlCandidates, groundPearls, materializePearlSelection, type SelectablePearl } from "../src/lib/analysisProvenance.js";
import type { StructuredLLMCaller, StructuredLLMRequest } from "../src/lib/providers.js";
import { ShareBundleSchema } from "../src/lib/shareBundle.js";
import type { FailedVisibleResponse } from "../src/lib/analysisWire.js";

const source = [
  { start: 3.25, end: 8, text: "Rest only if the surface is wet; do not heat it." },
  { start: 77.125, end: 82, text: "Rest only if the surface is wet; do not heat it." },
];
const wirePearl = {
  segmentId: 1, quote: "Rest only if the surface is wet; do not heat it.",
  label: "Rest only when wet", insight: "Rest only if the surface is wet; do not heat it.",
  importance: 2 as const, unitLabel: "Wet surface", enrichment: false,
};
const note: SelectablePearl = {
  t: 77.125, label: wirePearl.label, insight: wirePearl.insight, importance: 2,
  unitLabel: "wet-surface-unit", enrichment: false,
  sourceAnchor: { segmentId: 1, quote: wirePearl.quote },
};
const wireUnit = {
  type: "BOUNDARY", label: "Wet surface", summary: wirePearl.insight, body: wirePearl.insight,
  anchors: [{ t: source[0].start, quote: wirePearl.quote }], confidence: 1,
  overlay: {}, threshold: false, members: [], evidence: "transcript", enrichment: false,
};

function clientReturning(response: unknown) {
  const requests: StructuredLLMRequest[] = [];
  const caller: StructuredLLMCaller = { call: async request => {
    requests.push(request);
    return { kind: "ok", text: JSON.stringify(response) };
  } };
  return { client: new LLMAnalysisClient(caller), requests };
}

describe("native pearl source references", () => {
  it("names the complete native pearl contract at the actual request boundary and preserves a separate insight", async () => {
    const insight = "Let a wet surface rest and avoid heating it.";
    const { client, requests } = clientReturning({ pearls: [{ ...wirePearl, insight }], units: [], edges: [] });
    const result = await client.runChunkV3(chunkTranscript(source)[0], "generic", "test-model");
    expect(requests).toHaveLength(1);
    const request = requests[0];
    const declared = request.system.match(/Each pearl must contain exactly these JSON properties: ([^.]+)\./)?.[1];
    expect(declared).toBeDefined();
    const promptKeys = [...declared!.matchAll(/"([^"]+)"/g)].map(match => match[1]);
    const expectedKeys = ["segmentId", "quote", "label", "insight", "importance", "unitLabel", "enrichment"];
    const pearlWire = (request.jsonSchema as { properties: { pearls: { items: {
      properties: Record<string, unknown>; required: string[]; additionalProperties: boolean;
    } } } }).properties.pearls.items;
    expect(promptKeys).toEqual(expectedKeys);
    expect([...pearlWire.required].sort()).toEqual([...expectedKeys].sort());
    expect(Object.keys(pearlWire.properties).sort()).toEqual([...expectedKeys].sort());
    expect(pearlWire.additionalProperties).toBe(false);
    expect(request.system).toContain('providing "quote" does not replace "insight"');
    expect(request.system).toContain('Copy "segmentId" from THAT SAME line, never an adjacent line.');
    expect(result).toMatchObject({ kind: "ok", data: { pearls: [{ insight, sourceAnchor: { quote: wirePearl.quote } }] } });
  });

  it.each([
    { insight: undefined },
    { insalt: "Unexpected property" },
  ])("rejects incomplete or extra pearl fields without repairing prose %j", async changes => {
    const { client } = clientReturning({ pearls: [{ ...wirePearl, ...changes }], units: [], edges: [] });
    expect(await client.runChunkV3(chunkTranscript(source)[0], "generic", "test-model"))
      .toMatchObject({ kind: "skipped", reason: "parse_error", detail: "Discarded 1 invalid pearl(s); no valid study items remained" });
  });

  it("binds a repeated quotation to the cited occurrence's exact start, not the earliest occurrence", async () => {
    const chunk = chunkTranscript(source)[0];
    const { client, requests } = clientReturning({ pearls: [wirePearl], units: [], edges: [] });
    const result = await client.runChunkV3(chunk, "generic", "test-model");
    expect(result).toEqual({ kind: "ok", data: { pearls: [{ ...note, unitLabel: "Wet surface" }], units: [], edges: [] } });
    expect(requests).toHaveLength(1);
    expect(requests[0].userPrompt).toContain("[segmentId=1; t=77.125s]");
    // Two source occurrences, each once; no second copy of chunk.text.
    expect(requests[0].userPrompt.split(source[0].text)).toHaveLength(3);
    expect(requests[0].jsonSchema).toMatchObject({ properties: { pearls: { items: {
      required: expect.arrayContaining(["segmentId", "quote"]),
    } } } });
  });

  it("keeps global segment IDs stable across overlapping chunk windows and preserves the legacy text", () => {
    const segments = [
      { start: 65, end: 70, text: "First statement." },
      { start: 425.875, end: 430, text: "Repeated window statement." },
      { start: 485, end: 490, text: "Last statement." },
    ];
    const chunks = chunkTranscript(segments);
    expect(chunks).toHaveLength(2);
    expect(chunks[0].text).toContain("[1:05] First statement.");
    expect(chunks[0].sourceSegments?.find(s => s.segmentId === 1)).toEqual({ segmentId: 1, ...segments[1] });
    expect(chunks[1].sourceSegments?.[0]).toEqual({ segmentId: 1, ...segments[1] });
  });

  it.each([
    { segmentId: 7, quote: wirePearl.quote },
    { segmentId: 1, quote: "Always heat the surface." },
    { segmentId: 1, quote: "Rest only...do not heat it." },
    { segmentId: 1, quote: " " },
  ])("fails closed on invalid source evidence %j", async evidence => {
    const { client } = clientReturning({ pearls: [{ ...wirePearl, ...evidence }], units: [], edges: [] });
    const result = await client.runChunkV3(chunkTranscript(source)[0], "generic", "test-model");
    expect(result).toMatchObject({ kind: "skipped", reason: "invalid_evidence" });
  });

  it("does not borrow a quotation from a different segment", () => {
    expect(() => groundPearls([{ ...wirePearl, segmentId: 0 }], [
      { segmentId: 0, start: 3, end: 8, text: "A different condition applies here." },
      { segmentId: 1, ...source[1] },
    ])).toThrow("not verbatim");
  });

  it.each([
    { t: 77.125 },
    { segmentId: undefined },
    { quote: undefined },
  ])("rejects native wire pearls with fabricated time or missing required provenance %j", async changes => {
    const { client } = clientReturning({ pearls: [{ ...wirePearl, ...changes }], units: [], edges: [] });
    expect(await client.runChunkV3(chunkTranscript(source)[0], "generic", "test-model"))
      .toMatchObject({ kind: "skipped", reason: "parse_error" });
  });

  it("permits empty pearls on a legacy manual chunk but never silently accepts unbound provenance", async () => {
    const chunk: TranscriptChunk = { index: 0, startSec: 0, endSec: 90, text: "[0:03] " + source[0].text };
    expect(await clientReturning({ pearls: [], units: [], edges: [] }).client.runChunkV3(chunk, "generic", "test-model"))
      .toMatchObject({ kind: "ok" });
    expect(await clientReturning({ pearls: [wirePearl], units: [], edges: [] }).client.runChunkV3(chunk, "generic", "test-model"))
      .toMatchObject({ kind: "skipped", reason: "invalid_evidence" });
  });
});

describe("native per-pearl recovery", () => {
  it("retains exact valid pearls, units and edges while counting each rejected pearl once", async () => {
    const secondUnit = { ...wireUnit, label: "Rest", type: "CLAIM" };
    const edge = { sourceLabel: "Rest", targetLabel: "Wet surface", type: "REQUIRES", quote: wirePearl.quote, confidence: 0.8 };
    const response = { pearls: [
      wirePearl,
      { ...wirePearl, insight: undefined, label: undefined },
      { ...wirePearl, insalt: "PRIVATE EXTRA PROPERTY" },
      { ...wirePearl, segmentId: 99 },
    ], units: [wireUnit, secondUnit], edges: [edge] };
    const before = structuredClone(response);
    const { client, requests } = clientReturning(response);
    const result = await client.runChunkV3(chunkTranscript(source)[0], "generic", "test-model");
    expect(result).toEqual({ kind: "ok", data: {
      pearls: [{ ...note, unitLabel: "Wet surface" }], units: [wireUnit, secondUnit], edges: [edge],
    }, itemLosses: [
      { kind: "pearl", reason: "schema_validation", count: 2 },
      { kind: "pearl", reason: "invalid_evidence", count: 1 },
    ] });
    expect(requests).toHaveLength(1);
    expect(response).toEqual(before);
    expect(JSON.stringify(result)).not.toContain("PRIVATE");
  });

  it("drops a wrong-ID pearl instead of relocating its quotation to the other supplied line", async () => {
    const distinct = [{ start: 0, end: 4, text: "A different condition applies." }, source[1]];
    const { client } = clientReturning({ pearls: [wirePearl, { ...wirePearl, segmentId: 0 }], units: [], edges: [] });
    expect(await client.runChunkV3(chunkTranscript(distinct)[0], "generic", "test-model")).toEqual({
      kind: "ok", data: { pearls: [{ ...note, unitLabel: "Wet surface" }], units: [], edges: [] },
      itemLosses: [{ kind: "pearl", reason: "invalid_evidence", count: 1 }],
    });
  });

  it("retains units when every pearl is rejected without synthesizing an insight from its quote", async () => {
    const { client } = clientReturning({ pearls: [{ ...wirePearl, insight: undefined }], units: [wireUnit], edges: [] });
    expect(await client.runChunkV3(chunkTranscript(source)[0], "generic", "test-model")).toEqual({
      kind: "ok", data: { pearls: [], units: [wireUnit], edges: [] },
      itemLosses: [{ kind: "pearl", reason: "schema_validation", count: 1 }],
    });
  });

  it.each([
    { pearls: {}, units: [wireUnit], edges: [] },
    { pearls: [wirePearl], units: [wireUnit, { ...wireUnit, confidence: 9 }], edges: [] },
    { pearls: [wirePearl], units: [wireUnit], edges: [{ sourceLabel: "Wet surface" }] },
  ])("keeps malformed envelopes, units and edges atomic %#", async response => {
    const { client, requests } = clientReturning(response);
    expect(await client.runChunkV3(chunkTranscript(source)[0], "generic", "test-model"))
      .toMatchObject({ kind: "skipped", reason: "parse_error" });
    expect(requests).toHaveLength(1);
  });

  it.each(["schema_validation", "invalid_evidence"] as const)("captures a partly retained response for %s only through the opted-in sink", async reason => {
    const text = JSON.stringify({ pearls: [wirePearl, reason === "schema_validation"
      ? { ...wirePearl, insight: undefined } : { ...wirePearl, segmentId: 99 }], units: [], edges: [] });
    const events: FailedVisibleResponse[] = [];
    const caller = vi.fn(async () => ({ kind: "ok" as const, text }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      const client = new LLMAnalysisClient({ call: caller }, "", { onFailedVisibleResponse: async event => { events.push(event); throw Error("PRIVATE SINK ERROR"); } });
      const result = await client.runChunkV3(chunkTranscript(source)[0], "generic", "test-model");
      expect(result).toMatchObject({ kind: "ok", itemLosses: [{ kind: "pearl", reason, count: 1 }] });
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ failureKind: reason, parserInputText: text, truncated: false });
      expect(caller).toHaveBeenCalledTimes(1);
      expect(warn).not.toHaveBeenCalled();
      expect(info).not.toHaveBeenCalled();
    } finally { warn.mockRestore(); info.mockRestore(); }
  });

  it("captures mixed failures once while preserving both reason counts", async () => {
    const text = JSON.stringify({ pearls: [wirePearl, { ...wirePearl, insight: undefined }, { ...wirePearl, segmentId: 99 }], units: [], edges: [] });
    const sink = vi.fn();
    const client = new LLMAnalysisClient({ call: async () => ({ kind: "ok", text }) }, "", { onFailedVisibleResponse: sink });
    expect(await client.runChunkV3(chunkTranscript(source)[0], "generic", "test-model"))
      .toMatchObject({ kind: "ok", itemLosses: [{ reason: "schema_validation", count: 1 }, { reason: "invalid_evidence", count: 1 }] });
    expect(sink).toHaveBeenCalledTimes(1);
    expect(sink).toHaveBeenCalledWith(expect.objectContaining({ failureKind: "schema_validation", parserInputText: text }));
  });
});

describe("immutable reference-only pearl synthesis", () => {
  it("retains different conditions, times, source occurrences, and linked units despite identical labels", () => {
    const variants: SelectablePearl[] = [note,
      { ...note, insight: "When dry, do not rest the surface." },
      { ...note, t: 3.25 },
      { ...note, sourceAnchor: { ...note.sourceAnchor!, segmentId: 0 } },
      { ...note, unitLabel: "different-context-unit" },
    ];
    expect(createPearlCandidates(variants)).toHaveLength(variants.length);
  });

  it("collapses only an exact same-context duplicate, preserves enrichment, and never mutates input", () => {
    const original = Object.freeze({ ...note, sourceAnchor: Object.freeze({ ...note.sourceAnchor! }) });
    const candidates = createPearlCandidates([original, { ...note, importance: 3, enrichment: true }]);
    expect(candidates).toHaveLength(1);
    expect(candidates[0].pearl).toEqual({ ...note, importance: 3, enrichment: true });
    expect(original).toEqual(note);
  });

  it("only changes ranking and renders themes from exact original text, preserving conditions and negation", async () => {
    const second: SelectablePearl = { ...note, t: 90, label: "Heat may be omitted", insight: "Heat may be omitted only for this sample.", sourceAnchor: { segmentId: 8, quote: "Heat may be omitted only for this sample." } };
    const original = JSON.stringify([note, second]);
    const { client } = clientReturning({
      selections: [{ id: "pearl-1", importance: 1 }, { id: "pearl-0", importance: 3 }],
      themes: [{ titleId: "pearl-0", pearlIds: ["pearl-0", "pearl-1"] }],
    });
    expect(await client.runMergeV3([note, second], "test-model")).toEqual({ kind: "ok", data: {
      pearls: [{ ...second, importance: 1 }, { ...note, importance: 3 }],
      themes: [{ title: note.label, body: `${note.insight}\n\n${second.insight}` }],
    } });
    expect(JSON.stringify([note, second])).toBe(original);
  });

  it.each([
    { selections: [] },
    { selections: [{ id: "unknown", importance: 2 }] },
    { selections: [{ id: "pearl-0", importance: 2 }, { id: "pearl-0", importance: 3 }] },
  ])("rejects omitted, unknown, or duplicate selection IDs %j", async ({ selections }) => {
    const { client } = clientReturning({ selections, themes: [] });
    expect(await client.runMergeV3([note], "test-model")).toMatchObject({ kind: "skipped", reason: "invalid_evidence" });
  });

  it("rejects duplicate IDs even when the selection count matches the candidate count", () => {
    const candidates = createPearlCandidates([note, { ...note, insight: "A distinct condition." }]);
    expect(() => materializePearlSelection(candidates, [
      { id: "pearl-0", importance: 2 }, { id: "pearl-0", importance: 2 },
    ], [])).toThrow("Unknown or duplicate");
  });

  it.each([
    { titleId: "missing", pearlIds: ["pearl-0"] },
    { titleId: "pearl-0", pearlIds: ["missing"] },
    { titleId: "pearl-0", pearlIds: ["pearl-0", "pearl-0"] },
  ])("rejects theme references that cannot preserve the declared sources %j", async theme => {
    const { client } = clientReturning({ selections: [{ id: "pearl-0", importance: 2 }], themes: [theme] });
    expect(await client.runMergeV3([note], "test-model")).toMatchObject({ kind: "skipped", reason: "invalid_evidence" });
  });

  it.each([
    { selections: [{ id: "pearl-0", importance: 2, t: 0 }], themes: [] },
    { selections: [{ id: "pearl-0", importance: 2, insight: "Always heat it." }], themes: [] },
    { selections: [{ id: "pearl-0", importance: 4 }], themes: [] },
    { selections: [{ id: "pearl-0", importance: 2 }], themes: [{ titleId: "pearl-0", pearlIds: ["pearl-0"], body: "Always heat it." }] },
  ])("rejects attempted replacement prose, timestamps, or unbounded ranking", async wire => {
    expect(await clientReturning(wire).client.runMergeV3([note], "test-model"))
      .toMatchObject({ kind: "skipped", reason: "parse_error" });
  });

  it("accepts no notes and no themes without inventing a summary", async () => {
    expect(await clientReturning({ selections: [], themes: [] }).client.runMergeV3([], "test-model"))
      .toEqual({ kind: "ok", data: { pearls: [], themes: [] } });
  });
});

describe("persisted pearl compatibility", () => {
  it("preserves exact pearl provenance through the full native pipeline even when its unit has an earlier anchor", async () => {
    const responses = [
      { domain: "generic", noneFit: false, subject: "" },
      { pearls: [wirePearl], units: [{
        type: "BOUNDARY", label: "Wet surface", summary: wirePearl.insight, body: wirePearl.insight,
        anchors: [{ t: source[0].start, quote: wirePearl.quote }], confidence: 1,
        overlay: {}, threshold: false, members: [], evidence: "transcript", enrichment: false,
      }], edges: [] },
      { selections: [{ id: "pearl-0", importance: 3 }], themes: [{ titleId: "pearl-0", pearlIds: ["pearl-0"] }] },
    ];
    let calls = 0;
    const caller: StructuredLLMCaller = { call: async () => ({ kind: "ok", text: JSON.stringify(responses[calls++]) }) };
    const analysis = await runAnalysisJobV3({ segments: source, model: "test-model", client: new LLMAnalysisClient(caller) });
    expect(calls).toBe(3);
    expect(analysis.units?.[0].anchors[0].t).toBe(3.25);
    expect(analysis.pearls[0]).toMatchObject({
      t: 77.125, insight: wirePearl.insight, importance: 3,
      sourceAnchor: { segmentId: 1, quote: wirePearl.quote },
      unitId: analysis.units?.[0].id,
    });
    expect(analysis.themes).toEqual([{ title: wirePearl.label, body: wirePearl.insight }]);
  });

  it("reads legacy pearls and preserves new provenance through the share schema", () => {
    const legacy = { t: 3, label: "Old label", insight: "Old insight", importance: 2 };
    expect(PearlSchema.parse(legacy)).toEqual(legacy);
    const bundle = ShareBundleSchema.parse({
      version: 1, createdAt: "2026-01-01T00:00:00Z", shareHandle: "tester",
      source: { type: "local", filename: "synthetic.mp4" }, title: "Synthetic example", notes: "",
      bubbles: [], pearls: [note], concepts: [], themes: [],
    });
    expect(bundle.pearls[0].sourceAnchor).toEqual(note.sourceAnchor);
    expect(bundle.pearls[0].t).toBe(note.t);
  });
});
