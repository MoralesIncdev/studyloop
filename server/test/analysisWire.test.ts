import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildLensChunkJsonSchema,
  captureFailedVisibleResponse,
  MAX_FAILED_RESPONSE_CHARS,
  type FailedVisibleResponse,
  type FailedVisibleResponseCaptureInput,
} from "../src/lib/analysisWire.js";

const arrayField = { type: "array", items: { type: "string" } };
const scalarField = { type: "string" };
const overlayProperties = {
  levelOfOrganization: scalarField, mechanismType: scalarField, entities: arrayField,
  sourceType: scalarField, causationType: scalarField, actors: arrayField, perspectiveFlag: scalarField,
  schema: scalarField, notation: scalarField, keyContext: scalarField,
  triggers: arrayField, failureModes: arrayField, drillPairing: scalarField,
  drugClass: scalarField, genericName: scalarField, brandName: scalarField,
  route: scalarField, normalRange: scalarField, nclexCategory: scalarField,
};
const baseSchema = {
  type: "object",
  properties: {
    units: {
      type: "array",
      items: {
        type: "object",
        properties: {
          body: scalarField,
          anchors: { type: "array", items: { type: "object", properties: { quote: scalarField } } },
          overlay: { type: "object", properties: overlayProperties, required: Object.keys(overlayProperties), additionalProperties: false },
        },
        required: ["body", "anchors", "overlay"],
        additionalProperties: false,
      },
    },
    pearls: { type: "array", items: { type: "object" } },
    edges: { type: "array", items: { type: "object" } },
  },
  required: ["units", "pearls", "edges"],
  additionalProperties: false,
};
const physicalKeys = ["triggers", "failureModes", "drillPairing"] as const;
const clinicalKeys = ["drugClass", "genericName", "brandName", "route", "normalRange", "nclexCategory"] as const;
const fields = (keys: readonly string[]) => keys.map((key) => ({ key }));
const overlayOf = (schema: Record<string, unknown>) => (schema as typeof baseSchema).properties.units.items.properties.overlay;

afterEach(() => { vi.restoreAllMocks(); });

describe("per-lens chunk wire schema", () => {
  it.each([
    ["physical", physicalKeys],
    ["clinical", clinicalKeys],
    ["generic", []],
  ] as const)("requests only supported %s overlay fields", (_name, keys) => {
    const result = buildLensChunkJsonSchema(baseSchema, fields(keys));
    const overlay = overlayOf(result);
    expect(Object.keys(overlay.properties)).toEqual(keys);
    expect(overlay.required).toEqual(keys);
    expect(overlay.additionalProperties).toBe(false);
    for (const key of keys) expect(overlay.properties[key]).toEqual(overlayProperties[key]);
    expect((result as typeof baseSchema).properties.pearls).toEqual(baseSchema.properties.pearls);
    expect((result as typeof baseSchema).properties.edges).toEqual(baseSchema.properties.edges);
    expect((result as typeof baseSchema).properties.units.items.properties.anchors).toEqual(baseSchema.properties.units.items.properties.anchors);
    expect((result as typeof baseSchema).properties.units.items.properties.body).toEqual(scalarField);
    expect(JSON.stringify(result)).not.toMatch(/maxItems|maxLength/);
  });

  it("ignores unknown keys and duplicates without changing existing field types", () => {
    const overlay = overlayOf(buildLensChunkJsonSchema(baseSchema, fields(["unknownGeneratedField", "triggers", "triggers", "drillPairing"])));
    expect(Object.keys(overlay.properties)).toEqual(["triggers", "drillPairing"]);
    expect(overlay.required).toEqual(["triggers", "drillPairing"]);
    expect(overlay.properties.triggers).toEqual(arrayField);
    expect(overlay.properties.drillPairing).toEqual(scalarField);
  });

  it("preserves an optional selected field rather than adding a requirement", () => {
    const optionalBase = structuredClone(baseSchema);
    optionalBase.properties.units.items.properties.overlay.required = ["triggers"];
    const overlay = overlayOf(buildLensChunkJsonSchema(optionalBase, fields(physicalKeys)));
    expect(Object.keys(overlay.properties)).toEqual(physicalKeys);
    expect(overlay.required).toEqual(["triggers"]);
  });

  it("does not mutate the base, lens fields, or later requests when a caller edits its result", () => {
    const before = structuredClone(baseSchema);
    const lensFields = Object.freeze(fields(physicalKeys).map((field) => Object.freeze(field)));
    const result = buildLensChunkJsonSchema(baseSchema, lensFields);
    overlayOf(result).properties.triggers.items.type = "number";
    (result as typeof baseSchema).properties.units.items.properties.anchors.items.properties.quote.type = "changed";
    expect(baseSchema).toEqual(before);
    expect(lensFields).toEqual(fields(physicalKeys));
    const next = buildLensChunkJsonSchema(baseSchema, fields(physicalKeys));
    expect(overlayOf(next).properties.triggers).toEqual(arrayField);
    expect((next as typeof baseSchema).properties.units.items.properties.anchors).toEqual(baseSchema.properties.units.items.properties.anchors);
    expect(Object.keys(overlayOf(buildLensChunkJsonSchema(baseSchema, fields(clinicalKeys))).properties)).toEqual(clinicalKeys);
  });

  it("fails explicitly when the base lacks the expected unit overlay object", () => {
    expect(() => buildLensChunkJsonSchema({ type: "object", properties: {} }, [])).toThrow("Invalid chunk schema");
  });
});

const captureInput = (overrides: Partial<FailedVisibleResponseCaptureInput> = {}): FailedVisibleResponseCaptureInput => ({
  stage: "chunk", failureKind: "json_syntax", parserInputText: '  {"visible":"synthetic"\n',
  jsonSchema: { type: "object", properties: { visible: { type: "string" } } },
  ...overrides,
});
const hash = (text: string) => createHash("sha256").update(text).digest("hex");

describe("opt-in failed visible response capture", () => {
  it("is disabled without a sink, including without serializing the schema", async () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(await captureFailedVisibleResponse(captureInput({ jsonSchema: cyclic }))).toBe("disabled");
  });

  it.each(["json_syntax", "schema_validation", "invalid_evidence"] as const)("captures exact parser input for %s with only allowlisted metadata", async (failureKind) => {
    const input = {
      ...captureInput({ failureKind }),
      prompt: "PROMPT_SENTINEL", authorization: "AUTH_SENTINEL", reasoning: "REASONING_SENTINEL", rawError: "ERROR_SENTINEL",
    };
    const before = structuredClone(input);
    const sink = vi.fn<[FailedVisibleResponse], void>();
    expect(await captureFailedVisibleResponse(input, sink)).toBe("captured");
    expect(sink).toHaveBeenCalledTimes(1);
    const event = sink.mock.calls[0][0];
    expect(event).toEqual({
      stage: "chunk", failureKind, parserInputText: input.parserInputText,
      originalChars: input.parserInputText.length, capturedChars: input.parserInputText.length, truncated: false,
      schemaSha256: hash(JSON.stringify(input.jsonSchema)), responseSha256: hash(input.parserInputText),
    });
    expect(Object.isFrozen(event)).toBe(true);
    expect(JSON.stringify(event)).not.toMatch(/PROMPT_SENTINEL|AUTH_SENTINEL|REASONING_SENTINEL|ERROR_SENTINEL/);
    expect(input).toEqual(before);
  });

  it("awaits the sink before resolving", async () => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    let returned = false;
    const capture = captureFailedVisibleResponse(captureInput(), async () => { await pending; }).then((status) => { returned = true; return status; });
    await Promise.resolve();
    expect(returned).toBe(false);
    release();
    expect(await capture).toBe("captured");
  });

  it.each([false, true])("catches a sink failure without logging (async=%s)", async (asyncFailure) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const sink = asyncFailure ? async () => { throw new Error("PRIVATE_SINK_ERROR"); } : () => { throw new Error("PRIVATE_SINK_ERROR"); };
    expect(await captureFailedVisibleResponse(captureInput(), sink)).toBe("failed");
    expect(warn).not.toHaveBeenCalled();
    expect(info).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });

  it("keeps an exact-cap response complete", async () => {
    const text = "a".repeat(MAX_FAILED_RESPONSE_CHARS);
    const sink = vi.fn<[FailedVisibleResponse], void>();
    await captureFailedVisibleResponse(captureInput({ parserInputText: text }), sink);
    expect(sink.mock.calls[0][0]).toMatchObject({ parserInputText: text, originalChars: MAX_FAILED_RESPONSE_CHARS, capturedChars: MAX_FAILED_RESPONSE_CHARS, truncated: false });
  });

  it("bounds a larger response and records that the prefix cannot replay the full response", async () => {
    const text = "a".repeat(MAX_FAILED_RESPONSE_CHARS) + "UNSAVED_SUFFIX";
    const sink = vi.fn<[FailedVisibleResponse], void>();
    await captureFailedVisibleResponse(captureInput({ parserInputText: text }), sink);
    expect(sink.mock.calls[0][0]).toMatchObject({
      parserInputText: "a".repeat(MAX_FAILED_RESPONSE_CHARS), originalChars: text.length,
      capturedChars: MAX_FAILED_RESPONSE_CHARS, truncated: true, responseSha256: hash(text),
    });
  });

  it("does not split a surrogate pair at the capture boundary", async () => {
    const prefix = "a".repeat(MAX_FAILED_RESPONSE_CHARS - 1);
    const text = prefix + "😀tail";
    const sink = vi.fn<[FailedVisibleResponse], void>();
    await captureFailedVisibleResponse(captureInput({ parserInputText: text }), sink);
    expect(sink.mock.calls[0][0]).toMatchObject({ parserInputText: prefix, capturedChars: MAX_FAILED_RESPONSE_CHARS - 1, originalChars: text.length, truncated: true });
  });

  it("retains a whole surrogate pair when it ends exactly at the cap", async () => {
    const prefix = "a".repeat(MAX_FAILED_RESPONSE_CHARS - 2) + "😀";
    const sink = vi.fn<[FailedVisibleResponse], void>();
    await captureFailedVisibleResponse(captureInput({ parserInputText: prefix + "tail" }), sink);
    expect(sink.mock.calls[0][0]).toMatchObject({ parserInputText: prefix, capturedChars: MAX_FAILED_RESPONSE_CHARS, truncated: true });
  });
});
