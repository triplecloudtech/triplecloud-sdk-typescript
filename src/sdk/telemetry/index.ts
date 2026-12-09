/**
 * What the runtime writes into the customer's OpenTelemetry signals.
 *
 * M6 analyses what each call was served from them without evaluating anything again: exposures
 * and stamps on the active span, and evaluation results as log records.
 *
 * Spans are the active span of the OpenTelemetry context: with no span active, every write is a
 * no-op and the decision still applies. Evaluation results go to the logger given in
 * `RuntimeOptions.evaluationLogger`, as the Rust SDK's do.
 */

import { createHash } from "node:crypto";

import { context, trace, type Attributes, type Context } from "@opentelemetry/api";

import * as attributes from "./attributes.js";

export { attributes };

/** The name of an exposure event. */
export const EXPOSURE_EVENT = "feature_flag.evaluation";
/** The provider name every exposure carries. */
export const PROVIDER_NAME = "triplecloud";
/** The name of the event recording a parameter served its default for a reason worth seeing. */
export const DEFAULTED_PARAMETER_EVENT = "tc.parameter.defaulted";
/** The event name of an evaluation result log record. */
export const EVALUATION_RESULT_EVENT = "gen_ai.evaluation.result";

/** Attributes as the runtime writes them. */
export type TelemetryAttributes = Readonly<Attributes>;

/**
 * The id an exposure groups its unit by: the lowercase hex SHA-256 of the UTF-8 text
 * `<workspace id>:<unit type>:<unit id>`. The raw unit id, an end user's id among them, never
 * leaves the process. `test-vectors/runtime/units.json` pins it.
 */
export function computeExposureContextId(
  workspaceId: string,
  unit: string,
  unitId: string,
): string {
  return createHash("sha256").update(`${workspaceId}:${unit}:${unitId}`, "utf8").digest("hex");
}

/** Add an event to the active span, if any. */
export function addSpanEvent(name: string, eventAttributes: TelemetryAttributes): void {
  trace.getActiveSpan()?.addEvent(name, eventAttributes);
}

/** Set attributes on the active span, if any. */
export function setSpanAttributes(spanAttributes: TelemetryAttributes): void {
  trace.getActiveSpan()?.setAttributes(spanAttributes);
}

/** One evaluation of an LLM call's output, as the generative AI semantic conventions record it. */
export interface EvaluationResult {
  /** The evaluation. */
  readonly name: string;
  readonly score?: number | undefined;
  /** The label of the score, such as `pass`. */
  readonly label?: string | undefined;
  /** Why the evaluation scored as it did. */
  readonly explanation?: string | undefined;
}

/** A log record as the runtime emits it: the shape `Logger.emit` of `@opentelemetry/api-logs` takes. */
export interface EvaluationLogRecord {
  readonly eventName: string;
  readonly attributes: TelemetryAttributes;
  readonly context: Context;
}

/**
 * Where evaluation results go: a logger of the customer's OpenTelemetry logger provider, such as
 * `logs.getLogger(...)` of `@opentelemetry/api-logs`.
 */
export interface EvaluationLogger {
  emit(record: EvaluationLogRecord): void;
}

/**
 * Emit `evaluation` through `logger` as a `gen_ai.evaluation.result` log record tied to the active
 * context.
 */
export function emitEvaluation(logger: EvaluationLogger, evaluation: EvaluationResult): void {
  const recordAttributes: Attributes = {
    [attributes.EVALUATION_NAME]: evaluation.name,
  };
  if (evaluation.score !== undefined) {
    recordAttributes[attributes.EVALUATION_SCORE_VALUE] = evaluation.score;
  }
  if (evaluation.label !== undefined) {
    recordAttributes[attributes.EVALUATION_SCORE_LABEL] = evaluation.label;
  }
  if (evaluation.explanation !== undefined) {
    recordAttributes[attributes.EVALUATION_EXPLANATION] = evaluation.explanation;
  }
  logger.emit({
    eventName: EVALUATION_RESULT_EVENT,
    attributes: recordAttributes,
    context: context.active(),
  });
}
