/**
 * What the vector runners share: loading a file, encoding its bundles, reading its cases and
 * contexts, comparing JSON values, and collecting failures. The formats are described in
 * `test-vectors/README.md`.
 */

import { readFileSync } from "node:fs";

import { create, toBinary } from "@bufbuild/protobuf";
import { expect } from "vitest";

import { RequestContext } from "../src/evaluator/index.js";
import {
  BundlePayloadSchema,
  ConfigOverridesSchema,
  PinnedOverridesSchema,
} from "../src/gen/triplecloud/agent_config/v1/bundle_pb.js";

/** A JSON object of a vector file, its fields not yet read. */
export type JsonObject = Readonly<Record<string, unknown>>;

/** A case that the runner cannot read, or whose result differs from its expectation. */
export class CaseError extends Error {
  override readonly name = "CaseError";
}

/** The JSON of `test-vectors/<relativePath>`. */
export function loadVectorFile(relativePath: string): JsonObject {
  const url = new URL(`../test-vectors/${relativePath}`, import.meta.url);
  return JSON.parse(readFileSync(url, "utf-8")) as JsonObject;
}

/** The fields of the object `raw`, refusing a missing required field or an unknown one. */
export function readFields(
  raw: unknown,
  required: readonly string[],
  optional: readonly string[] = [],
): JsonObject {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new CaseError(`expected an object, got ${JSON.stringify(raw)}`);
  }
  const known = new Set([...required, ...optional]);
  const unknown = Object.keys(raw).filter((name) => !known.has(name));
  if (unknown.length > 0) {
    throw new CaseError(`unknown fields ${unknown.join(", ")}`);
  }
  const missing = required.filter((name) => !(name in raw));
  if (missing.length > 0) {
    throw new CaseError(`missing fields ${missing.join(", ")}`);
  }
  return raw as JsonObject;
}

/** The object `raw` read as a map from its keys, which are any strings. */
export function readMap(raw: unknown): JsonObject {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new CaseError(`expected an object, got ${JSON.stringify(raw)}`);
  }
  return raw as JsonObject;
}

/** The elements of the array `raw`. */
export function readArray(raw: unknown): readonly unknown[] {
  if (!Array.isArray(raw)) {
    throw new CaseError(`expected an array, got ${JSON.stringify(raw)}`);
  }
  return raw;
}

/** The string `raw`. */
export function readString(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new CaseError(`expected a string, got ${JSON.stringify(raw)}`);
  }
  return raw;
}

/** The number `raw`. */
export function readNumber(raw: unknown): number {
  if (typeof raw !== "number") {
    throw new CaseError(`expected a number, got ${JSON.stringify(raw)}`);
  }
  return raw;
}

/** Checks every case and fails once, listing every failure with the case's name. */
export function runCases(
  section: string,
  rawCases: unknown,
  checkCase: (raw: unknown) => void,
): void {
  const cases = readArray(rawCases);
  expect(cases.length, `no ${section}`).toBeGreaterThan(0);
  const failures: string[] = [];
  for (const [index, raw] of cases.entries()) {
    const name: unknown =
      typeof raw === "object" && raw !== null && "name" in raw ? raw.name : undefined;
    const label = typeof name === "string" ? name : `case #${index}`;
    try {
      checkCase(raw);
    } catch (error) {
      if (!(error instanceof CaseError)) {
        throw error;
      }
      failures.push(`${label}: ${error.message}`);
    }
  }
  expect(failures, `${failures.length} of ${cases.length} ${section} failed`).toEqual([]);
}

/** The one of two exclusive fields `fields` sets, or `undefined` when it sets neither. */
export function exactlyOne(
  fields: JsonObject,
  first: string,
  second: string,
): [string, unknown] | undefined {
  if (first in fields && second in fields) {
    throw new CaseError(`both ${first} and ${second} are set`);
  }
  for (const name of [first, second]) {
    if (name in fields) {
      return [name, fields[name]];
    }
  }
  return undefined;
}

function documentBytes(fields: JsonObject): Uint8Array {
  const source = exactlyOne(fields, "document", "document_text");
  if (source === undefined) {
    throw new CaseError("neither document nor document_text is set");
  }
  const [name, value] = source;
  const text = name === "document_text" ? readString(value) : JSON.stringify(value);
  return new TextEncoder().encode(text);
}

/** The bundle `raw` encoded as a `BundlePayload`, configs and pins in the order listed. */
export function encodeBundle(raw: unknown): Uint8Array {
  const bundle = readFields(
    raw,
    ["serial", "workspace_id", "environment", "configs"],
    ["min_sdk_feature_level"],
  );
  const configs = readArray(bundle.configs).map((rawConfig) => {
    const config = readFields(
      rawConfig,
      ["name", "version_id"],
      ["document", "document_text", "pins"],
    );
    const pins = readArray(config.pins ?? []).map((rawPin) => {
      const pin = readFields(
        rawPin,
        ["end_user_org_id", "version_id"],
        ["document", "document_text"],
      );
      return create(PinnedOverridesSchema, {
        endUserOrgId: readString(pin.end_user_org_id),
        versionId: readString(pin.version_id),
        document: documentBytes(pin),
      });
    });
    return create(ConfigOverridesSchema, {
      name: readString(config.name),
      versionId: readString(config.version_id),
      document: documentBytes(config),
      pins,
    });
  });
  const payload = create(BundlePayloadSchema, {
    serial: BigInt(readNumber(bundle.serial)),
    workspaceId: readString(bundle.workspace_id),
    environment: readString(bundle.environment),
    minSdkFeatureLevel: readNumber(bundle.min_sdk_feature_level ?? 0),
    configs,
  });
  return toBinary(BundlePayloadSchema, payload);
}

/** The payload of the bundle `bundleId` of `bundles`. */
export function bundlePayload(bundles: unknown, bundleId: unknown): Uint8Array {
  const bundleById = readMap(bundles);
  const id = readString(bundleId);
  if (!(id in bundleById)) {
    throw new CaseError(`unknown bundle '${id}'`);
  }
  return encodeBundle(bundleById[id]);
}

/** A request context of the vector format; `null` is refused for every field. */
export function readContext(raw: unknown): RequestContext {
  const fields = readFields(
    raw,
    [],
    ["end_user_id", "end_user_org_id", "session_id", "trace_id", "call_sequence"],
  );
  if (Object.values(fields).some((value) => value === null)) {
    throw new CaseError("a context field is null");
  }
  const readId = (value: unknown): string | undefined =>
    value === undefined ? undefined : readString(value);
  return new RequestContext({
    endUserId: readId(fields.end_user_id),
    endUserOrgId: readId(fields.end_user_org_id),
    sessionId: readId(fields.session_id),
    traceId: readId(fields.trace_id),
    callSequence: fields.call_sequence === undefined ? undefined : readNumber(fields.call_sequence),
  });
}

/**
 * Whether two JSON values are equal, numbers compared as doubles as `test-vectors/README.md`
 * states, so `1` equals `1.0`.
 */
export function jsonValuesMatch(expected: unknown, actual: unknown): boolean {
  if (Array.isArray(expected) || Array.isArray(actual)) {
    return (
      Array.isArray(expected) &&
      Array.isArray(actual) &&
      expected.length === actual.length &&
      expected.every((value, index) => jsonValuesMatch(value, actual[index]))
    );
  }
  if (
    typeof expected === "object" &&
    expected !== null &&
    typeof actual === "object" &&
    actual !== null
  ) {
    const expectedFields = expected as JsonObject;
    const actualFields = actual as JsonObject;
    const expectedKeys = Object.keys(expectedFields).sort();
    const actualKeys = Object.keys(actualFields).sort();
    return (
      expectedKeys.length === actualKeys.length &&
      expectedKeys.every((key, index) => key === actualKeys[index]) &&
      expectedKeys.every((key) => jsonValuesMatch(expectedFields[key], actualFields[key]))
    );
  }
  return expected === actual;
}

/** The problems of `served` against a vector's values and exact texts. */
export function checkParameters(
  field: string,
  expected: unknown,
  textField: string,
  expectedTexts: unknown,
  served: ReadonlyMap<string, string>,
): string[] {
  const problems: string[] = [];
  let actual: Record<string, unknown>;
  try {
    actual = Object.fromEntries(
      [...served].map(([name, text]): [string, unknown] => [name, JSON.parse(text)]),
    );
  } catch (error) {
    throw new CaseError(`a parameter is not JSON: ${String(error)}`);
  }
  if (!jsonValuesMatch(expected, actual)) {
    problems.push(`${field}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
  for (const [name, expectedText] of Object.entries(readMap(expectedTexts ?? {}))) {
    const servedText = served.get(name);
    if (servedText === undefined) {
      problems.push(`${textField} '${name}': parameter is missing`);
    } else if (servedText !== expectedText) {
      problems.push(`${textField} '${name}': expected ${String(expectedText)}, got ${servedText}`);
    }
  }
  return problems;
}

/** Throws one `CaseError` listing `problems`, if there are any. */
export function raiseProblems(problems: readonly string[]): void {
  if (problems.length > 0) {
    throw new CaseError(problems.join("; "));
  }
}
