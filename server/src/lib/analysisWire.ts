import { createHash } from "node:crypto";

function schemaObject(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("Invalid chunk schema: expected an object");
  }
  return value as Record<string, unknown>;
}

/**
 * Select only the active lens's already-supported overlay fields. The final
 * analysis schema remains unchanged; unknown lens keys retain their existing
 * unsupported status. Clone the whole wire schema so one lens or caller cannot
 * mutate a subsequent request. No content, array, or quote limits are added.
 */
export function buildLensChunkJsonSchema(
  baseSchema: Record<string, unknown>,
  overlayFields: readonly { key: string }[]
): Record<string, unknown> {
  const schema = structuredClone(baseSchema);
  const units = schemaObject(schemaObject(schema.properties).units);
  const unitProperties = schemaObject(schemaObject(units.items).properties);
  const overlay = schemaObject(unitProperties.overlay);
  const properties = schemaObject(overlay.properties);
  const declaredKeys = new Set(overlayFields.map((field) => field.key));
  const selected = Object.entries(properties).filter(([key]) => declaredKeys.has(key));
  const selectedKeys = new Set(selected.map(([key]) => key));
  overlay.properties = Object.fromEntries(selected);
  if (Array.isArray(overlay.required)) {
    overlay.required = overlay.required.filter((key) => typeof key === "string" && selectedKeys.has(key));
  }
  return schema;
}

export type AnalysisResponseStage = "router" | "chunk" | "merge";
export type AnalysisResponseFailureKind = "json_syntax" | "schema_validation" | "invalid_evidence";

/** A character count here, like String.length, means UTF-16 code units. */
export const MAX_FAILED_RESPONSE_CHARS = 64 * 1024;

export interface FailedVisibleResponseCaptureInput {
  stage: AnalysisResponseStage;
  failureKind: AnalysisResponseFailureKind;
  /** Exact visible text handed to the JSON parser, never provider reasoning. */
  parserInputText: string;
  jsonSchema: Record<string, unknown>;
}

export interface FailedVisibleResponse {
  readonly stage: AnalysisResponseStage;
  readonly failureKind: AnalysisResponseFailureKind;
  readonly parserInputText: string;
  readonly originalChars: number;
  readonly capturedChars: number;
  /** A truncated prefix is diagnostic evidence, not a full replayable response. */
  readonly truncated: boolean;
  readonly schemaSha256: string;
  /** Hash of the full parser input, including any suffix omitted from capture. */
  readonly responseSha256: string;
}

export type FailedVisibleResponseSink = (failure: FailedVisibleResponse) => void | Promise<void>;
export type FailedVisibleResponseCaptureStatus = "disabled" | "captured" | "failed";

function boundedPrefix(text: string): string {
  if (text.length <= MAX_FAILED_RESPONSE_CHARS) return text;
  let end = MAX_FAILED_RESPONSE_CHARS;
  const before = text.charCodeAt(end - 1);
  const after = text.charCodeAt(end);
  // Do not introduce a lone surrogate when a valid pair straddles the cap.
  if (before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff) end--;
  return text.slice(0, end);
}

/**
 * Opt-in capture after the response or one of its items failed validation.
 * There is no filesystem, network, or logging behavior here. The caller owns
 * its private sink and must invoke this only for failed validation. Credentials,
 * prompts, reasoning, raw errors, and the schema itself are never forwarded.
 * A sink failure cannot change the analysis result or trigger a provider retry.
 */
export async function captureFailedVisibleResponse(
  input: FailedVisibleResponseCaptureInput,
  sink?: FailedVisibleResponseSink
): Promise<FailedVisibleResponseCaptureStatus> {
  if (!sink) return "disabled";
  try {
    const parserInputText = boundedPrefix(input.parserInputText);
    const event: FailedVisibleResponse = Object.freeze({
      stage: input.stage,
      failureKind: input.failureKind,
      parserInputText,
      originalChars: input.parserInputText.length,
      capturedChars: parserInputText.length,
      truncated: parserInputText.length < input.parserInputText.length,
      schemaSha256: createHash("sha256").update(JSON.stringify(input.jsonSchema)).digest("hex"),
      responseSha256: createHash("sha256").update(input.parserInputText).digest("hex"),
    });
    await sink(event);
    return "captured";
  } catch {
    return "failed";
  }
}
