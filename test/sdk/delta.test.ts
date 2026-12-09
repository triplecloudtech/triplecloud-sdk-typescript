// Delta application at the edges of the base payload.

import { create } from "@bufbuild/protobuf";
import { describe, expect, test } from "vitest";

import {
  BundleDeltaSchema,
  CopyOutsideBaseError,
  EmptyEditError,
  PayloadEditSchema,
  applyBundleDelta,
  type PayloadEdit,
} from "../../src/sdk/index.js";

const BASE = new TextEncoder().encode("0123456789");
const U64_MAX = 2n ** 64n - 1n;

function copy(offset: bigint, length: bigint): PayloadEdit {
  return create(PayloadEditSchema, { edit: { case: "copy", value: { offset, length } } });
}

function insert(text: string): PayloadEdit {
  return create(PayloadEditSchema, {
    edit: { case: "insert", value: { bytes: new TextEncoder().encode(text) } },
  });
}

function decode(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

test("edits rebuild the payload and carry the envelope fields", () => {
  const delta = create(BundleDeltaSchema, {
    edits: [copy(0n, 2n), insert("ab"), copy(8n, 2n), copy(0n, 0n)],
    keyId: "k",
    signature: new TextEncoder().encode("sig"),
    signedAt: { seconds: 1n },
    expiresAt: { seconds: 2n, nanos: 3 },
  });

  const bundle = applyBundleDelta(BASE, delta);

  expect(decode(bundle.payload)).toBe("01ab89");
  expect([bundle.keyId, decode(bundle.signature)]).toEqual(["k", "sig"]);
  expect([bundle.signedAt?.seconds, bundle.expiresAt?.seconds, bundle.expiresAt?.nanos]).toEqual([
    1n,
    2n,
    3,
  ]);
});

test("missing timestamps stay missing", () => {
  const bundle = applyBundleDelta(BASE, create(BundleDeltaSchema, { edits: [copy(0n, 1n)] }));

  expect(bundle.signedAt).toBeUndefined();
  expect(bundle.expiresAt).toBeUndefined();
});

describe("a copy past the base is refused", () => {
  test.each([
    [9n, 2n],
    [10n, 1n],
    [11n, 0n],
    [U64_MAX, U64_MAX],
  ])("offset %s, length %s", (offset, length) => {
    const delta = create(BundleDeltaSchema, { edits: [copy(offset, length)] });

    expect(() => applyBundleDelta(BASE, delta)).toThrow(CopyOutsideBaseError);
  });
});

test("a copy reaching the last byte is applied", () => {
  const delta = create(BundleDeltaSchema, { edits: [copy(9n, 1n), copy(10n, 0n)] });

  expect(decode(applyBundleDelta(BASE, delta).payload)).toBe("9");
});

test("an edit with neither copy nor insert is refused", () => {
  const delta = create(BundleDeltaSchema, { edits: [create(PayloadEditSchema)] });

  expect(() => applyBundleDelta(BASE, delta)).toThrow(EmptyEditError);
});
