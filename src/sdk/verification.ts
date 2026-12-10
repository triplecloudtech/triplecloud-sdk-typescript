/**
 * Verifying a signed bundle before a replica holds it: the port of the control plane's reference
 * verifier.
 */

import { createPublicKey, verify, type KeyObject } from "node:crypto";

import { fromBinary } from "@bufbuild/protobuf";
import type { Timestamp } from "@bufbuild/protobuf/wkt";

import {
  BundlePayloadSchema,
  type BundlePayload,
  type SignedBundle,
} from "../gen/triplecloud/agent_config/v1/bundle_pb.js";

/**
 * The first bytes of every signing input. It separates the domain of bundle signatures: a
 * signature made for any other purpose cannot pass as a bundle signature.
 */
export const BUNDLE_SIGNING_CONTEXT: Uint8Array = new TextEncoder().encode(
  "triplecloud.agent_config.v1.SignedBundle\0",
);

const NANOS_PER_SECOND = 1_000_000_000n;
const NANOS_PER_MILLISECOND = 1_000_000n;
const U32_MAX = 2 ** 32 - 1;
// The instants the reference's date type can hold: years -9999 to 9999.
const MIN_SECONDS = -377_705_116_800n;
const MAX_SECONDS = 253_402_300_799n;
const RFC3339 =
  /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(?:([Zz])|([+-])(\d{2}):(\d{2}))$/;
const CANONICAL_BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const ED25519_ALGORITHM = "ed25519";
const ED25519_PUBLIC_KEY_LENGTH_BYTES = 32;
// The field of Ed25519 and its curve constant, for the point check `SigningKeyList` makes.
const FIELD_PRIME = 2n ** 255n - 19n;
const CURVE_D = mod(-121665n * modPow(121666n, FIELD_PRIME - 2n), FIELD_PRIME);

/** Why a key list read off `GET /sdk/v1/signing-keys` is refused. */
export class SigningKeyListError extends Error {
  override readonly name: string = "SigningKeyListError";
}

/** The body is not the route's JSON shape. */
export class MalformedSigningKeyListError extends SigningKeyListError {
  override readonly name: string = "MalformedSigningKeyListError";
}

/** A key is not the base64 of an Ed25519 public key; the message is the key id. */
export class InvalidSigningKeyError extends SigningKeyListError {
  override readonly name: string = "InvalidSigningKeyError";
}

/** A key names an algorithm this verifier does not implement; the message is the key id. */
export class UnknownSigningAlgorithmError extends SigningKeyListError {
  override readonly name: string = "UnknownSigningAlgorithmError";
}

function mod(value: bigint, modulus: bigint): bigint {
  const remainder = value % modulus;
  return remainder < 0n ? remainder + modulus : remainder;
}

function modPow(base: bigint, exponent: bigint): bigint {
  let result = 1n;
  let factor = mod(base, FIELD_PRIME);
  for (let rest = exponent; rest > 0n; rest >>= 1n) {
    if ((rest & 1n) === 1n) {
      result = (result * factor) % FIELD_PRIME;
    }
    factor = (factor * factor) % FIELD_PRIME;
  }
  return result;
}

/**
 * Whether 32 bytes decompress to a point of Ed25519, as the reference's key reader requires:
 * `x² = (y² - 1) / (d·y² + 1)` has a solution modulo the field prime.
 */
function isCurvePoint(key: Uint8Array): boolean {
  const y = BigInt(`0x${Buffer.from(key).reverse().toString("hex")}`) & ((1n << 255n) - 1n);
  const ySquared = (y * y) % FIELD_PRIME;
  const numerator = mod(ySquared - 1n, FIELD_PRIME);
  const denominator = (CURVE_D * ySquared + 1n) % FIELD_PRIME;
  const xSquared = (numerator * modPow(denominator, FIELD_PRIME - 2n)) % FIELD_PRIME;
  return xSquared === 0n || modPow(xSquared, (FIELD_PRIME - 1n) / 2n) === 1n;
}

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

/** Days from 1970-01-01 to a proleptic Gregorian date (Howard Hinnant's `days_from_civil`). */
function daysFromCivil(year: number, month: number, day: number): number {
  const shiftedYear = month <= 2 ? year - 1 : year;
  const era = Math.floor(shiftedYear / 400);
  const yearOfEra = shiftedYear - era * 400;
  const dayOfYear = Math.floor((153 * (month > 2 ? month - 3 : month + 9) + 2) / 5) + day - 1;
  const dayOfEra = yearOfEra * 365 + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100);
  return era * 146_097 + dayOfEra + dayOfYear - 719_468;
}

/**
 * The instant of RFC 3339 text, as nanoseconds since the Unix epoch.
 *
 * @throws RangeError the text is not an RFC 3339 instant of years 1 to 9999, or names a field out
 *   of range, a leap second included.
 */
export function parseRfc3339(text: string): bigint {
  const match = RFC3339.exec(text);
  if (match === null) {
    throw new RangeError(`'${text}' is not an RFC 3339 instant`);
  }
  const [year, month, day, hour, minute, second] = match.slice(1, 7).map(Number) as [
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  const [fraction, , sign, offsetHours, offsetMinutes] = match.slice(7);
  const daysInMonth = [31, isLeapYear(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  const isOutOfRange =
    year < 1 ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > (daysInMonth[month - 1] ?? 0) ||
    hour > 23 ||
    minute > 59 ||
    second > 59 ||
    Number(offsetHours ?? 0) > 23 ||
    Number(offsetMinutes ?? 0) > 59;
  if (isOutOfRange) {
    throw new RangeError(`'${text}' names a field out of range`);
  }
  let offsetSeconds = Number(offsetHours ?? 0) * 3600 + Number(offsetMinutes ?? 0) * 60;
  offsetSeconds = sign === "-" ? -offsetSeconds : offsetSeconds;
  const seconds =
    BigInt(daysFromCivil(year, month, day)) * 86_400n +
    BigInt(hour * 3600 + minute * 60 + second - offsetSeconds);
  return seconds * NANOS_PER_SECOND + BigInt((fraction ?? "").padEnd(9, "0"));
}

/**
 * An instant: a `Date`, or nanoseconds since the Unix epoch where a `Date`'s milliseconds are too
 * coarse.
 */
export type Instant = Date | bigint;

function toUnixNanos(at: Instant): bigint {
  if (typeof at === "bigint") {
    return at;
  }
  const milliseconds = at.getTime();
  if (Number.isNaN(milliseconds)) {
    throw new RangeError("an instant is an invalid date");
  }
  return BigInt(milliseconds) * NANOS_PER_MILLISECOND;
}

function decodeCanonicalBase64(text: string): Buffer | undefined {
  return CANONICAL_BASE64.test(text) ? Buffer.from(text, "base64") : undefined;
}

/** The public half of a workspace signing key and the instant it stops counting. */
export interface PublicSigningKey {
  /** The id a bundle's envelope names. */
  readonly id: string;
  readonly publicKey: KeyObject;
  /** When the key stops being valid; `undefined` for the active key, which never stops. */
  readonly validUntilUnixNanos: bigint | undefined;
}

/** Whether `key` is valid at `at`: it is active, or `at` is before its end. */
export function isKeyValidAt(key: PublicSigningKey, at: Instant): boolean {
  return key.validUntilUnixNanos === undefined || toUnixNanos(at) < key.validUntilUnixNanos;
}

interface KeyBody {
  readonly keyId: string;
  readonly algorithm: string;
  readonly publicKey: string;
  readonly validUntilUnixNanos: bigint | undefined;
}

function readKeyBody(item: unknown): KeyBody {
  if (typeof item !== "object" || item === null) {
    throw new TypeError("a key is not an object");
  }
  const fields = item as Record<string, unknown>;
  const { key_id: keyId, algorithm, public_key: publicKey, valid_until: validUntil } = fields;
  if (typeof keyId !== "string" || typeof algorithm !== "string" || typeof publicKey !== "string") {
    throw new TypeError("a key's id, algorithm and public key are strings");
  }
  if (!("valid_until" in fields) || (validUntil !== null && typeof validUntil !== "string")) {
    throw new TypeError("a key's valid_until is a string or null");
  }
  return {
    keyId,
    algorithm,
    publicKey,
    validUntilUnixNanos: validUntil === null ? undefined : parseRfc3339(validUntil),
  };
}

function buildKey(body: KeyBody): PublicSigningKey {
  if (body.algorithm !== ED25519_ALGORITHM) {
    throw new UnknownSigningAlgorithmError(body.keyId);
  }
  const keyBytes = decodeCanonicalBase64(body.publicKey);
  if (keyBytes?.length !== ED25519_PUBLIC_KEY_LENGTH_BYTES || !isCurvePoint(keyBytes)) {
    throw new InvalidSigningKeyError(body.keyId);
  }
  const publicKey = createPublicKey({
    key: { kty: "OKP", crv: "Ed25519", x: keyBytes.toString("base64url") },
    format: "jwk",
  });
  return { id: body.keyId, publicKey, validUntilUnixNanos: body.validUntilUnixNanos };
}

/** The workspace's public signing keys, as the delivery service lists them. */
export class SigningKeyList {
  /** The keys, in the order the service listed them. */
  readonly keys: readonly PublicSigningKey[];

  constructor(keys: readonly PublicSigningKey[] = []) {
    this.keys = keys;
  }

  /**
   * The list of a `GET /sdk/v1/signing-keys` body.
   *
   * A list with one unreadable key is refused whole, so no key is silently missing from it.
   *
   * @throws SigningKeyListError the body or one of its keys cannot be read.
   */
  static fromJson(body: Uint8Array | string): SigningKeyList {
    let bodies: KeyBody[];
    try {
      const text =
        typeof body === "string" ? body : new TextDecoder("utf-8", { fatal: true }).decode(body);
      const parsed: unknown = JSON.parse(text);
      const items: unknown =
        typeof parsed === "object" && parsed !== null && "items" in parsed
          ? parsed.items
          : undefined;
      if (!Array.isArray(items)) {
        throw new TypeError("the body has no items array");
      }
      // The whole body is read before any key is judged, as the reference reads it.
      bodies = items.map(readKeyBody);
    } catch (error) {
      throw new MalformedSigningKeyListError(String(error), { cause: error });
    }
    return new SigningKeyList(bodies.map(buildKey));
  }

  /** The key the list holds under `keyId`. */
  find(keyId: string): PublicSigningKey | undefined {
    return this.keys.find((key) => key.id === keyId);
  }
}

/** Why a signed bundle is refused. Each check of `verifyBundle` has its own subclass. */
export class BundleVerificationError extends Error {
  override readonly name: string = "BundleVerificationError";
}

/** The envelope names a key the key list does not hold. */
export class UnknownKeyError extends BundleVerificationError {
  override readonly name: string = "UnknownKeyError";
}

/** The key is retired and its grace period is over. */
export class KeyNoLongerValidError extends BundleVerificationError {
  override readonly name: string = "KeyNoLongerValidError";
}

/** A timestamp is missing or not normalized, or the payload is not a bundle. */
export class MalformedEnvelopeError extends BundleVerificationError {
  override readonly name: string = "MalformedEnvelopeError";
}

/** The signature does not match the envelope. */
export class InvalidSignatureError extends BundleVerificationError {
  override readonly name: string = "InvalidSignatureError";
}

/** The bundle is past its expiry. */
export class ExpiredBundleError extends BundleVerificationError {
  override readonly name: string = "ExpiredBundleError";
}

/** The bundle is validly signed but belongs to another workspace. */
export class OtherWorkspaceError extends BundleVerificationError {
  override readonly name: string = "OtherWorkspaceError";
}

/** The bundle needs a higher SDK feature level than the verifier implements. */
export class SdkTooOldError extends BundleVerificationError {
  override readonly name: string = "SdkTooOldError";

  /** The minimum level the bundle states. */
  readonly requiredLevel: number;

  constructor(requiredLevel: number) {
    super(`the bundle needs SDK feature level ${requiredLevel}`);
    this.requiredLevel = requiredLevel;
  }
}

/** A bundle that passed `verifyBundle`: its envelope, exactly as signed, and its payload. */
export class VerifiedBundle {
  /** The envelope as it was signed, for the replica to persist. */
  readonly envelope: SignedBundle;
  /** The decoded payload. */
  readonly payload: BundlePayload;

  constructor(envelope: SignedBundle, payload: BundlePayload) {
    this.envelope = envelope;
    this.payload = payload;
  }

  /** The payload bytes the signature covers, which the evaluator's snapshot reads. */
  get payloadBytes(): Uint8Array {
    return this.envelope.payload;
  }

  /** The bundle's serial. */
  get serial(): bigint {
    return this.payload.serial;
  }

  /** When the signature stops being acceptable, to the millisecond. */
  get expiresAt(): Date {
    const expiresAt = this.envelope.expiresAt;
    const milliseconds =
      expiresAt === undefined
        ? 0n
        : expiresAt.seconds * 1000n + BigInt(expiresAt.nanos) / NANOS_PER_MILLISECOND;
    return new Date(Number(milliseconds));
  }
}

function writeTimestamp(view: DataView, offset: number, at: Timestamp): void {
  if (!(Number.isInteger(at.nanos) && at.nanos >= 0 && BigInt(at.nanos) < NANOS_PER_SECOND)) {
    throw new MalformedEnvelopeError();
  }
  view.setBigInt64(offset, at.seconds);
  view.setUint32(offset + 8, at.nanos);
}

/**
 * The byte string a bundle signature covers, rebuilt from the envelope fields without any
 * protobuf encoder.
 *
 * The layout is `BUNDLE_SIGNING_CONTEXT`, then the byte length of `keyId` as a big-endian u32 and
 * its bytes, then the seconds of `signedAt` as a big-endian i64 and its nanos as a big-endian u32,
 * the same two for `expiresAt`, and the byte length of `payload` as a big-endian u64 and the
 * payload.
 *
 * @throws MalformedEnvelopeError a `nanos` lies outside `0..1_000_000_000`, or `keyId` is longer
 *   than a u32 can count.
 */
export function signingInput(
  payload: Uint8Array,
  keyId: string,
  signedAt: Timestamp,
  expiresAt: Timestamp,
): Uint8Array {
  const keyIdBytes = new TextEncoder().encode(keyId);
  if (keyIdBytes.length > U32_MAX) {
    throw new MalformedEnvelopeError();
  }
  const fields = new DataView(new ArrayBuffer(4 + 12 + 12 + 8));
  fields.setUint32(0, keyIdBytes.length);
  writeTimestamp(fields, 4, signedAt);
  writeTimestamp(fields, 16, expiresAt);
  fields.setBigUint64(28, BigInt(payload.length));
  const fieldBytes = new Uint8Array(fields.buffer);
  return Buffer.concat([
    BUNDLE_SIGNING_CONTEXT,
    fieldBytes.subarray(0, 4),
    keyIdBytes,
    fieldBytes.subarray(4),
    payload,
  ]);
}

/**
 * `envelope` as a verified bundle of `workspaceId` at `now`, judged against `keys`, the public
 * keys of that workspace, by a verifier implementing `sdkFeatureLevel`.
 *
 * The checks run in this order, each with its own error, as the control plane's reference
 * verifier runs them:
 *
 * 1. `keyId` names a key in `keys`: `UnknownKeyError`.
 * 2. That key is valid at `now`: `KeyNoLongerValidError`.
 * 3. Both timestamps are present and normalized: `MalformedEnvelopeError`.
 * 4. The Ed25519 signature over `signingInput` verifies: `InvalidSignatureError`.
 * 5. `now` is before `expiresAt`: `ExpiredBundleError`; an `expiresAt` outside the representable
 *    range is `MalformedEnvelopeError`.
 * 6. The payload decodes as a bundle: `MalformedEnvelopeError`.
 * 7. Its `workspaceId` is `workspaceId`: `OtherWorkspaceError`.
 * 8. Its `minSdkFeatureLevel` is at most `sdkFeatureLevel`: `SdkTooOldError`.
 *
 * Expiry and the level are judged only after the signature, because `expiresAt` and the payload
 * are untrusted until then.
 *
 * @throws BundleVerificationError the subclass of the first check that fails.
 * @throws RangeError `now` is an invalid date.
 */
export function verifyBundle(
  envelope: SignedBundle,
  workspaceId: string,
  keys: SigningKeyList,
  now: Instant,
  sdkFeatureLevel: number,
): VerifiedBundle {
  const key = keys.find(envelope.keyId);
  if (key === undefined) {
    throw new UnknownKeyError();
  }
  if (!isKeyValidAt(key, now)) {
    throw new KeyNoLongerValidError();
  }
  const { signedAt, expiresAt } = envelope;
  if (signedAt === undefined || expiresAt === undefined) {
    throw new MalformedEnvelopeError();
  }
  const signedInput = signingInput(envelope.payload, envelope.keyId, signedAt, expiresAt);
  if (!verify(null, signedInput, key.publicKey, envelope.signature)) {
    throw new InvalidSignatureError();
  }
  if (expiresAt.seconds < MIN_SECONDS || expiresAt.seconds > MAX_SECONDS) {
    throw new MalformedEnvelopeError();
  }
  if (toUnixNanos(now) >= expiresAt.seconds * NANOS_PER_SECOND + BigInt(expiresAt.nanos)) {
    throw new ExpiredBundleError();
  }
  let payload: BundlePayload;
  try {
    payload = fromBinary(BundlePayloadSchema, envelope.payload);
  } catch (error) {
    throw new MalformedEnvelopeError(String(error), { cause: error });
  }
  if (payload.workspaceId !== workspaceId) {
    throw new OtherWorkspaceError();
  }
  if (payload.minSdkFeatureLevel > sdkFeatureLevel) {
    throw new SdkTooOldError(payload.minSdkFeatureLevel);
  }
  return new VerifiedBundle(envelope, payload);
}
