// Runs `test-vectors/verify/vectors.json` and `test-vectors/delta/vectors.json`, which the
// control plane's signer and delta builder made.

import { fromBinary, toBinary } from "@bufbuild/protobuf";
import { test } from "vitest";

import {
  BundleDeltaError,
  BundleVerificationError,
  BundleDeltaSchema,
  CopyOutsideBaseError,
  EmptyEditError,
  ExpiredBundleError,
  InvalidSignatureError,
  KeyNoLongerValidError,
  MalformedEnvelopeError,
  OtherWorkspaceError,
  SdkTooOldError,
  SignedBundleSchema,
  SigningKeyList,
  UnknownKeyError,
  applyBundleDelta,
  parseRfc3339,
  verifyBundle,
} from "../../src/sdk/index.js";
import {
  CaseError,
  loadVectorFile,
  readFields,
  readNumber,
  readString,
  runCases,
} from "../vectors.js";

const VERIFY = loadVectorFile("verify/vectors.json");
const DELTA = loadVectorFile("delta/vectors.json");

function nameVerificationError(error: BundleVerificationError): string {
  const outcomeByError = [
    [UnknownKeyError, "unknown_key"],
    [KeyNoLongerValidError, "key_no_longer_valid"],
    [MalformedEnvelopeError, "malformed_envelope"],
    [InvalidSignatureError, "invalid_signature"],
    [ExpiredBundleError, "expired"],
    [OtherWorkspaceError, "other_workspace"],
    [SdkTooOldError, "sdk_too_old"],
  ] as const;
  const outcome = outcomeByError.find(([type]) => error instanceof type)?.[1];
  if (outcome === undefined) {
    throw new CaseError(`an unnamed verification error: ${error.name}`);
  }
  return outcome;
}

function nameDeltaError(error: BundleDeltaError): string {
  if (error instanceof CopyOutsideBaseError) {
    return "copy_outside_base";
  }
  if (error instanceof EmptyEditError) {
    return "empty_edit";
  }
  throw new CaseError(`an unnamed delta error: ${error.name}`);
}

test("verify vectors pass", () => {
  const keys = SigningKeyList.fromJson(JSON.stringify({ items: VERIFY.keys }));

  function checkCase(raw: unknown): void {
    const fields = readFields(raw, ["name", "now", "bundle", "expected"], ["serial"]);
    const envelope = fromBinary(
      SignedBundleSchema,
      Buffer.from(readString(fields.bundle), "base64"),
    );
    let actual: string;
    try {
      const verified = verifyBundle(
        envelope,
        readString(VERIFY.workspace_id),
        keys,
        parseRfc3339(readString(fields.now)),
        readNumber(VERIFY.sdk_feature_level),
      );
      actual = `accepted ${verified.serial}`;
    } catch (error) {
      if (!(error instanceof BundleVerificationError)) {
        throw error;
      }
      actual = nameVerificationError(error);
    }
    const expected =
      fields.serial === undefined || fields.serial === null
        ? readString(fields.expected)
        : `${readString(fields.expected)} ${readNumber(fields.serial)}`;
    if (actual !== expected) {
      throw new CaseError(`expected ${expected}, got ${actual}`);
    }
  }

  runCases("verify cases", VERIFY.cases, checkCase);
});

test("delta vectors pass", () => {
  const base = Buffer.from(readString(DELTA.base_payload), "base64");

  function checkCase(raw: unknown): void {
    const fields = readFields(raw, ["name", "delta", "expected"], ["bundle"]);
    const delta = fromBinary(BundleDeltaSchema, Buffer.from(readString(fields.delta), "base64"));
    let actual: string;
    try {
      const bundle = applyBundleDelta(base, delta);
      actual = `applied ${Buffer.from(toBinary(SignedBundleSchema, bundle)).toString("base64")}`;
    } catch (error) {
      if (!(error instanceof BundleDeltaError)) {
        throw error;
      }
      actual = nameDeltaError(error);
    }
    const expected =
      fields.bundle === undefined || fields.bundle === null
        ? readString(fields.expected)
        : `${readString(fields.expected)} ${readString(fields.bundle)}`;
    if (actual !== expected) {
      throw new CaseError(`expected ${expected}, got ${actual}`);
    }
  }

  runCases("delta cases", DELTA.cases, checkCase);
});
