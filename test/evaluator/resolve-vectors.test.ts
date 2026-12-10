// Runs `test-vectors/resolve.json`: reading payloads into snapshots and resolving configs.

import { test } from "vitest";

import {
  DuplicateConfigError,
  DuplicatePinError,
  FeatureLevelTooHighError,
  Snapshot,
  SnapshotError,
  UndecodablePayloadError,
  type Resolution,
} from "../../src/evaluator/index.js";
import {
  CaseError,
  bundlePayload,
  checkParameters,
  exactlyOne,
  loadVectorFile,
  raiseProblems,
  readFields,
  readString,
  runCases,
  type JsonObject,
} from "../vectors.js";

const VECTORS = loadVectorFile("resolve.json");

function nameError(error: SnapshotError): string {
  if (error instanceof UndecodablePayloadError) {
    return "undecodable";
  }
  if (error instanceof FeatureLevelTooHighError) {
    return "feature_level_too_high";
  }
  if (error instanceof DuplicateConfigError) {
    return "duplicate_config";
  }
  if (error instanceof DuplicatePinError) {
    return "duplicate_pin";
  }
  throw new CaseError(`an unnamed snapshot error: ${error.name}`);
}

function readSnapshot(payload: Uint8Array): Snapshot | SnapshotError {
  try {
    return Snapshot.fromPayload(payload);
  } catch (error) {
    if (error instanceof SnapshotError) {
      return error;
    }
    throw error;
  }
}

function snapshotCasePayload(fields: JsonObject): Uint8Array {
  const source = exactlyOne(fields, "bundle", "payload_hex");
  if (source === undefined) {
    throw new CaseError("neither bundle nor payload_hex is set");
  }
  const [name, value] = source;
  if (name === "bundle") {
    return bundlePayload(VECTORS.bundles, value);
  }
  const hex = readString(value);
  if (!/^(?:[0-9a-fA-F]{2})*$/.test(hex)) {
    throw new CaseError(`'${hex}' is not hexadecimal bytes`);
  }
  return Buffer.from(hex, "hex");
}

function checkSnapshotCase(raw: unknown): void {
  const fields = readFields(raw, ["name", "expect"], ["bundle", "payload_hex"]);
  const outcome = readSnapshot(snapshotCasePayload(fields));
  const expected = readFields(
    fields.expect,
    [],
    ["error", "workspace_id", "environment", "serial"],
  );
  if (outcome instanceof SnapshotError) {
    if (!("error" in expected)) {
      throw new CaseError(`expected a snapshot, got the error ${nameError(outcome)}`);
    }
    if (nameError(outcome) !== expected.error) {
      throw new CaseError(
        `expected the error ${String(expected.error)}, got ${nameError(outcome)}`,
      );
    }
    return;
  }
  if ("error" in expected) {
    throw new CaseError(`expected the error ${String(expected.error)}, got a snapshot`);
  }
  const identity = readFields(expected, ["workspace_id", "environment", "serial"]);
  const actual = [outcome.workspaceId, outcome.environment, outcome.serial];
  const wanted = [identity.workspace_id, identity.environment, BigInt(String(identity.serial))];
  if (actual.some((value, index) => value !== wanted[index])) {
    throw new CaseError(`expected identity ${String(wanted)}, got ${String(actual)}`);
  }
}

function checkResolveCase(raw: unknown): void {
  const fields = readFields(raw, ["name", "bundle", "config", "expect"], ["end_user_org_id"]);
  const snapshot = readSnapshot(bundlePayload(VECTORS.bundles, fields.bundle));
  if (snapshot instanceof SnapshotError) {
    throw new CaseError(`the bundle was refused: ${nameError(snapshot)}`);
  }
  const orgId =
    fields.end_user_org_id === undefined ? undefined : readString(fields.end_user_org_id);
  const resolution = snapshot.resolve(readString(fields.config), orgId);
  const expected = readFields(
    fields.expect,
    ["outcome"],
    ["version_id", "is_pinned", "parameters", "parameter_text"],
  );
  switch (expected.outcome) {
    case "not_in_bundle":
      readFields(expected, ["outcome"]);
      if (resolution.kind !== "not_in_bundle") {
        throw new CaseError(`expected not_in_bundle, got ${resolution.kind}`);
      }
      return;
    case "invalid_document":
      checkInvalid(readFields(expected, ["outcome", "version_id", "is_pinned"]), resolution);
      return;
    case "resolved":
      checkResolved(
        readFields(
          expected,
          ["outcome", "version_id", "is_pinned", "parameters"],
          ["parameter_text"],
        ),
        resolution,
      );
      return;
    default:
      throw new CaseError(`unknown outcome ${String(expected.outcome)}`);
  }
}

function checkInvalid(expected: JsonObject, resolution: Resolution): void {
  if (resolution.kind !== "invalid_document") {
    throw new CaseError(`expected invalid_document, got ${resolution.kind}`);
  }
  if (resolution.versionId !== expected.version_id || resolution.isPinned !== expected.is_pinned) {
    throw new CaseError(
      `expected invalid_document ${JSON.stringify(expected)}, got ${resolution.versionId} ` +
        `${resolution.isPinned}`,
    );
  }
}

function checkResolved(expected: JsonObject, resolution: Resolution): void {
  if (resolution.kind !== "resolved") {
    throw new CaseError(`expected resolved, got ${resolution.kind}`);
  }
  const problems: string[] = [];
  if (resolution.versionId !== expected.version_id) {
    problems.push(`version_id: got '${resolution.versionId}'`);
  }
  if (resolution.isPinned !== expected.is_pinned) {
    problems.push(`is_pinned: got ${resolution.isPinned}`);
  }
  problems.push(
    ...checkParameters(
      "parameters",
      expected.parameters,
      "parameter_text",
      expected.parameter_text,
      resolution.document.parameters,
    ),
  );
  raiseProblems(problems);
}

test("snapshot cases match the vectors", () => {
  runCases("snapshot cases", VECTORS.snapshot_cases, checkSnapshotCase);
});

test("resolve cases match the vectors", () => {
  runCases("resolve cases", VECTORS.resolve_cases, checkResolveCase);
});
