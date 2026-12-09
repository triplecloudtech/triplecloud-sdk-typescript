// Runs `test-vectors/runtime/units.json`: the canonical trace id, the call sequence a trace scope
// gives its calls through to the arm of a study that hashes each call, and the hashed unit of an
// exposure.

import { expect, test } from "vitest";
import { z } from "zod";

import {
  InvalidTraceIdError,
  MalformedTraceIdError,
  Parameter,
  Runtime,
  TraceId,
  TraceIdError,
  TraceIdentity,
} from "../../src/sdk/index.js";
import { computeExposureContextId } from "../../src/sdk/telemetry/index.js";
import {
  CaseError,
  loadVectorFile,
  readArray,
  readFields,
  readNumber,
  readString,
  runCases,
} from "../vectors.js";
import { StubDelivery, TestSigner, WORKSPACE_ID, full, keyListBody, payload } from "./support.js";

const UNITS = readFields(loadVectorFile("runtime/units.json"), [
  "workspace_id",
  "config",
  "document",
  "trace_id_bytes_cases",
  "trace_id_hex_cases",
  "call_cases",
  "exposure_cases",
]);
/** The temperature each arm of the document's study serves. */
const TEMPERATURE_BY_ARM: Readonly<Record<string, number>> = { hot: 1.5, cold: 0.1 };

function readBytes(raw: unknown): Uint8Array {
  return Uint8Array.from(readArray(raw).map(readNumber));
}

/** Compare the trace id `read` gives, or the error it throws, with `expected`. */
function checkTraceId(read: () => TraceId, expected: unknown): void {
  let actual: unknown;
  try {
    actual = { unit_id: read().toString() };
  } catch (error) {
    if (error instanceof InvalidTraceIdError) {
      actual = "invalid";
    } else if (error instanceof MalformedTraceIdError) {
      actual = "malformed";
    } else if (error instanceof TraceIdError) {
      throw new CaseError(`an unnamed trace id error: ${error.name}`);
    } else {
      throw error;
    }
  }
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new CaseError(`got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
  }
}

test("trace ids are written as the vectors say", () => {
  runCases("trace_id_bytes_cases", UNITS.trace_id_bytes_cases, (raw) => {
    const testCase = readFields(raw, ["name", "bytes", "expect"]);
    checkTraceId(() => TraceId.fromBytes(readBytes(testCase.bytes)), testCase.expect);
  });
  runCases("trace_id_hex_cases", UNITS.trace_id_hex_cases, (raw) => {
    const testCase = readFields(raw, ["name", "hex", "expect"]);
    checkTraceId(() => TraceId.fromHex(readString(testCase.hex)), testCase.expect);
  });
});

test("calls of a trace hash the unit ids the vectors say", async () => {
  expect(UNITS.workspace_id).toBe(WORKSPACE_ID);
  const config = readString(UNITS.config);
  const signer = new TestSigner("k1", 1);
  const service = await StubDelivery.start(keyListBody(signer));
  try {
    service.script(full(signer.sign(payload(1, JSON.stringify(UNITS.document))), "e1"));
    const runtime = new Runtime(await service.startDelivery());
    const temperature = new Parameter("temperature", z.number(), 0);

    runCases("call_cases", UNITS.call_cases, (raw) => {
      const testCase = readFields(raw, ["name", "trace_id_bytes", "calls"]);
      const traceId = TraceId.fromBytes(readBytes(testCase.trace_id_bytes));
      using scope = runtime.joinTrace(new TraceIdentity({ traceId }));
      for (const rawCall of readArray(testCase.calls)) {
        // The slot is for ports that expose it; this runtime exposes the arm it leads to.
        const expected = readFields(rawCall, ["call_sequence", "unit_id", "slot", "arm"]);
        const arm = readString(expected.arm);
        const call = scope.beginCall(config);
        const served = call.served;
        const actual = {
          callSequence: call.callSequence,
          unitId: `${traceId.toString()}/${String(call.callSequence)}`,
          arm: served?.kind === "evaluated" ? served.studies[0]?.arm?.name : undefined,
          temperature: call.read(temperature).value,
        };
        const wanted = {
          callSequence: readNumber(expected.call_sequence),
          unitId: readString(expected.unit_id),
          arm,
          temperature: TEMPERATURE_BY_ARM[arm],
        };
        if (JSON.stringify(actual) !== JSON.stringify(wanted)) {
          throw new CaseError(
            `call ${String(wanted.callSequence)}: got ${JSON.stringify(actual)}, expected ${JSON.stringify(wanted)}`,
          );
        }
      }
    });
  } finally {
    await service.stop();
  }
});

test("exposures hash their unit as the vectors say", () => {
  runCases("exposure_cases", UNITS.exposure_cases, (raw) => {
    const testCase = readFields(raw, ["name", "workspace_id", "unit", "unit_id", "context_id"]);
    const actual = computeExposureContextId(
      readString(testCase.workspace_id),
      readString(testCase.unit),
      readString(testCase.unit_id),
    );
    if (actual !== testCase.context_id) {
      throw new CaseError(`got ${actual}`);
    }
  });
});
