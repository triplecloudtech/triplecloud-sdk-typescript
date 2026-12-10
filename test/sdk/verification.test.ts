// The verifier beyond the control plane's vectors: the key list, the signing input, and the
// boundaries of each check.

import { createPrivateKey, createPublicKey, sign } from "node:crypto";

import { create, toBinary } from "@bufbuild/protobuf";
import { TimestampSchema, type Timestamp } from "@bufbuild/protobuf/wkt";
import { describe, expect, test } from "vitest";

import {
  BUNDLE_SIGNING_CONTEXT,
  BundlePayloadSchema,
  ExpiredBundleError,
  InvalidSignatureError,
  InvalidSigningKeyError,
  KeyNoLongerValidError,
  MalformedEnvelopeError,
  MalformedSigningKeyListError,
  SdkTooOldError,
  SignedBundleSchema,
  SigningKeyList,
  UnknownSigningAlgorithmError,
  parseRfc3339,
  signingInput,
  verifyBundle,
  type Instant,
  type SignedBundle,
} from "../../src/sdk/index.js";

// PKCS #8 wraps a raw Ed25519 seed behind this fixed prefix.
const PKCS8_ED25519_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const SIGNING_KEY = createPrivateKey({
  key: Buffer.concat([PKCS8_ED25519_PREFIX, Buffer.from(Array.from({ length: 32 }, (_, i) => i))]),
  format: "der",
  type: "pkcs8",
});
const PUBLIC_KEY = Buffer.from(
  createPublicKey(SIGNING_KEY).export({ format: "jwk" }).x ?? "",
  "base64url",
).toString("base64");
const WORKSPACE_ID = "ws";
const SECONDS_PER_DAY = 86_400n;
const NANOS_PER_SECOND = 1_000_000_000n;
const SIGNED_AT_SECONDS = 1_796_083_200n; // 2026-12-01T00:00:00Z
const EXPIRES_AT_SECONDS = SIGNED_AT_SECONDS + 7n * SECONDS_PER_DAY; // 2026-12-08T00:00:00Z
const VALID_UNTIL_SECONDS = SIGNED_AT_SECONDS + 18n * SECONDS_PER_DAY; // 2026-12-19T00:00:00Z

type KeyItem = Record<string, unknown>;

function keyItem(changes: KeyItem = {}): KeyItem {
  return {
    key_id: "k1",
    algorithm: "ed25519",
    public_key: PUBLIC_KEY,
    valid_until: null,
    ...changes,
  };
}

function keyList(...items: KeyItem[]): SigningKeyList {
  return SigningKeyList.fromJson(JSON.stringify({ items }));
}

function timestamp(seconds: bigint, nanos = 0): Timestamp {
  return create(TimestampSchema, { seconds, nanos });
}

function makeEnvelope(
  payload?: Uint8Array,
  expiresAt: Timestamp = timestamp(EXPIRES_AT_SECONDS),
): SignedBundle {
  const bundlePayload =
    payload ??
    toBinary(
      BundlePayloadSchema,
      create(BundlePayloadSchema, { serial: 9n, workspaceId: WORKSPACE_ID, minSdkFeatureLevel: 1 }),
    );
  const signedAt = timestamp(SIGNED_AT_SECONDS);
  return create(SignedBundleSchema, {
    payload: bundlePayload,
    keyId: "k1",
    signedAt,
    expiresAt,
    signature: sign(null, signingInput(bundlePayload, "k1", signedAt, expiresAt), SIGNING_KEY),
  });
}

function verify(envelope: SignedBundle, now: Instant, changes: KeyItem = {}): bigint {
  return verifyBundle(envelope, WORKSPACE_ID, keyList(keyItem(changes)), now, 1).serial;
}

test("a key list reads ids and validity", () => {
  const keys = keyList(
    keyItem(),
    keyItem({ key_id: "k2", valid_until: "2026-12-19T01:00:00.5+01:00", extra: 1 }),
  );

  expect(keys.keys.map((key) => key.id)).toEqual(["k1", "k2"]);
  expect(keys.keys[1]?.validUntilUnixNanos).toBe(
    VALID_UNTIL_SECONDS * NANOS_PER_SECOND + 500_000_000n,
  );
  expect(keys.find("k2")).toBe(keys.keys[1]);
  expect(keys.find("k3")).toBeUndefined();
});

describe("a key list that cannot be read is refused whole", () => {
  const withoutValidUntil = Object.fromEntries(
    Object.entries(keyItem()).filter(([name]) => name !== "valid_until"),
  );
  test.each([
    ["not JSON", "not json", MalformedSigningKeyListError],
    ["no items", "{}", MalformedSigningKeyListError],
    ["items not an array", '{"items": {}}', MalformedSigningKeyListError],
    ["a key that is not an object", JSON.stringify({ items: [1] }), MalformedSigningKeyListError],
    [
      "a key of only an id",
      JSON.stringify({ items: [{ key_id: "k1" }] }),
      MalformedSigningKeyListError,
    ],
    [
      "no valid_until",
      JSON.stringify({ items: [withoutValidUntil] }),
      MalformedSigningKeyListError,
    ],
    [
      "a valid_until of words",
      JSON.stringify({ items: [keyItem({ valid_until: "soon" })] }),
      MalformedSigningKeyListError,
    ],
    [
      "a numeric key id",
      JSON.stringify({ items: [keyItem({ key_id: 1 })] }),
      MalformedSigningKeyListError,
    ],
    // The whole body is read first, so a malformed later key wins over an earlier bad one.
    [
      "a malformed key after an unknown algorithm",
      JSON.stringify({
        items: [keyItem({ algorithm: "rsa" }), keyItem({ valid_until: "2026-13-01T00:00:00Z" })],
      }),
      MalformedSigningKeyListError,
    ],
    [
      "an unknown algorithm",
      JSON.stringify({ items: [keyItem({ algorithm: "rsa" })] }),
      UnknownSigningAlgorithmError,
    ],
    [
      "a short key",
      JSON.stringify({ items: [keyItem({ public_key: PUBLIC_KEY.slice(0, -4) })] }),
      InvalidSigningKeyError,
    ],
    [
      "a key that is not base64",
      JSON.stringify({ items: [keyItem({ public_key: `!${PUBLIC_KEY.slice(1)}` })] }),
      InvalidSigningKeyError,
    ],
    [
      "a key without its padding",
      JSON.stringify({ items: [keyItem({ public_key: PUBLIC_KEY.replace("=", "") })] }),
      InvalidSigningKeyError,
    ],
    // y = 2 is not the y of any point of Ed25519.
    [
      "a key off the curve",
      JSON.stringify({
        items: [
          keyItem({
            public_key: Buffer.concat([Buffer.of(2), Buffer.alloc(31)]).toString("base64"),
          }),
        ],
      }),
      InvalidSigningKeyError,
    ],
  ] as const)("%s", (_, body, errorType) => {
    expect(() => SigningKeyList.fromJson(body)).toThrow(errorType);
  });

  test("bytes that are not UTF-8", () => {
    expect(() => SigningKeyList.fromJson(Uint8Array.of(0xff))).toThrow(
      MalformedSigningKeyListError,
    );
  });
});

describe("an RFC 3339 instant is read to the nanosecond or refused", () => {
  test.each([
    ["1970-01-01T00:00:00Z", 0n],
    ["1970-01-01t00:00:00.000000001z", 1n],
    ["1970-01-01T01:00:00+01:00", 0n],
    ["1969-12-31T23:00:00-01:00", 0n],
    ["2024-02-29T00:00:00Z", 1_709_164_800n * NANOS_PER_SECOND],
    ["0001-01-01T00:00:00Z", -62_135_596_800n * NANOS_PER_SECOND],
    ["9999-12-31T23:59:59.999999999Z", 253_402_300_799n * NANOS_PER_SECOND + 999_999_999n],
  ])("%s", (text, unixNanos) => {
    expect(parseRfc3339(text)).toBe(unixNanos);
  });

  test.each([
    "2026-12-01T00:00:00",
    "2026-12-01 00:00:00Z",
    "2026-12-01T00:00:00.Z",
    "2026-12-01T00:00:00.1234567890Z",
    "0000-01-01T00:00:00Z",
    "2026-00-01T00:00:00Z",
    "2026-13-01T00:00:00Z",
    "2025-02-29T00:00:00Z",
    "2026-04-31T00:00:00Z",
    "2026-12-01T24:00:00Z",
    "2026-12-01T00:60:00Z",
    "2026-12-01T23:59:60Z",
    "2026-12-01T00:00:00+24:00",
  ])("%s is refused", (text) => {
    expect(() => parseRfc3339(text)).toThrow(RangeError);
  });
});

test("the signing input has the documented layout", () => {
  const signed = signingInput(
    new TextEncoder().encode("pay"),
    "ké",
    timestamp(-1n, 5),
    timestamp(2n),
  );

  const fields = Buffer.alloc(24);
  fields.writeBigInt64BE(-1n, 0);
  fields.writeUInt32BE(5, 8);
  fields.writeBigInt64BE(2n, 12);
  fields.writeUInt32BE(0, 20);
  const payloadLength = Buffer.alloc(8);
  payloadLength.writeBigUInt64BE(3n);
  expect(Buffer.from(signed)).toEqual(
    Buffer.concat([
      BUNDLE_SIGNING_CONTEXT,
      Buffer.of(0, 0, 0, 3),
      Buffer.from("ké"),
      fields,
      payloadLength,
      Buffer.from("pay"),
    ]),
  );
});

describe("the signing input refuses nanos outside a second", () => {
  test.each([-1, 1_000_000_000])("%s", (nanos) => {
    expect(() => signingInput(new Uint8Array(), "k", timestamp(0n, nanos), timestamp(0n))).toThrow(
      MalformedEnvelopeError,
    );
  });
});

test("a bundle is accepted until the nanosecond before its expiry", () => {
  const envelope = makeEnvelope(undefined, timestamp(EXPIRES_AT_SECONDS, 1000));
  const expiresAtNanos = EXPIRES_AT_SECONDS * NANOS_PER_SECOND + 1000n;

  expect(verify(envelope, expiresAtNanos - 1n)).toBe(9n);
  expect(() => verify(envelope, expiresAtNanos)).toThrow(ExpiredBundleError);
});

test("a Date is judged at its millisecond", () => {
  const envelope = makeEnvelope();
  const expiresAt = new Date(Number(EXPIRES_AT_SECONDS) * 1000);

  expect(verify(envelope, new Date(expiresAt.getTime() - 1))).toBe(9n);
  expect(() => verify(envelope, expiresAt)).toThrow(ExpiredBundleError);
});

test("a retired key counts until its end and not at it", () => {
  const validUntil = "2026-12-19T00:00:00Z";
  const validUntilNanos = VALID_UNTIL_SECONDS * NANOS_PER_SECOND;

  expect(
    verify(makeEnvelope(), SIGNED_AT_SECONDS * NANOS_PER_SECOND, { valid_until: validUntil }),
  ).toBe(9n);
  expect(() => verify(makeEnvelope(), validUntilNanos - 1n, { valid_until: validUntil })).toThrow(
    ExpiredBundleError,
  );
  expect(() => verify(makeEnvelope(), validUntilNanos, { valid_until: validUntil })).toThrow(
    KeyNoLongerValidError,
  );
});

describe("each failing check raises its own error", () => {
  test.each([
    ["no timestamps", () => create(SignedBundleSchema, { keyId: "k1" }), MalformedEnvelopeError],
    [
      "a payload that is not a bundle",
      () => makeEnvelope(Uint8Array.of(0xff, 0xff)),
      MalformedEnvelopeError,
    ],
    [
      "an expiry past the representable range",
      () => makeEnvelope(undefined, timestamp(253_402_300_800n)),
      MalformedEnvelopeError,
    ],
    [
      "a level above the verifier's",
      () =>
        makeEnvelope(
          toBinary(
            BundlePayloadSchema,
            create(BundlePayloadSchema, { workspaceId: WORKSPACE_ID, minSdkFeatureLevel: 2 }),
          ),
        ),
      SdkTooOldError,
    ],
  ] as const)("%s", (_, makeBundle, errorType) => {
    expect(() => verify(makeBundle(), SIGNED_AT_SECONDS * NANOS_PER_SECOND)).toThrow(errorType);
  });
});

test("a signature of the wrong length does not verify", () => {
  const envelope = makeEnvelope();
  envelope.signature = envelope.signature.subarray(0, -1);

  expect(() => verify(envelope, SIGNED_AT_SECONDS * NANOS_PER_SECOND)).toThrow(
    InvalidSignatureError,
  );
});

test("an invalid date is refused", () => {
  expect(() => verify(makeEnvelope(), new Date(Number.NaN))).toThrow(RangeError);
});
