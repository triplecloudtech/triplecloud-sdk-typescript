/**
 * What a runtime holds of its environment's bundles, and the rules by which a candidate bundle, a
 * poll answer or a kill changes it. No I/O: the driver fetches and stores.
 */

import { create, fromBinary, toBinary } from "@bufbuild/protobuf";

import { Snapshot, SnapshotError } from "../../evaluator/index.js";
import {
  SignedBundleSchema,
  type SignedBundle,
} from "../../gen/triplecloud/agent_config/v1/bundle_pb.js";
import {
  KillCommandSchema,
  KillSeverity,
  PollRequestSchema,
  type BundleDelta,
  type KillTarget,
  type PollRequest,
} from "../../gen/triplecloud/agent_config/v1/delivery_pb.js";
import { BundleDeltaError, applyBundleDelta } from "../delta.js";
import {
  BundleVerificationError,
  SigningKeyList,
  UnknownKeyError,
  verifyBundle,
} from "../verification.js";
import {
  APPLIED_KILLS_KEPT,
  type AppliedKill,
  type AppliedKillSeverity,
  type BundleOrigin,
  type DeliveryForm,
  type DeliveryOptions,
  type HeldBundle,
  type KeyFetch,
  type KillStep,
  type PollStep,
  type Refusal,
} from "./model.js";
import type { SseFrame } from "./sse.js";

const U64_MAX = 2n ** 64n - 1n;
const DECIMAL_DIGITS = /^[0-9]+$/;

/** A candidate bundle the acceptance rules refused; carries the refusal. */
export class RefusedError extends Error {
  override readonly name: string = "RefusedError";
  readonly refusal: Refusal;

  constructor(refusal: Refusal, options?: ErrorOptions) {
    super(refusal.kind, options);
    this.refusal = refusal;
  }
}

/**
 * A poll answer resolved against the held bundle and keys, which the state has not taken yet: the
 * step of an answer that offers no bundle to hold or whose full bundle was refused, an accepted
 * bundle, or a refused delta.
 */
export type PollAnswer =
  | PollStep
  | {
      readonly kind: "accepted";
      readonly bundle: HeldBundle;
      readonly etag: string;
      readonly delivery: DeliveryForm;
    }
  | { readonly kind: "refusedDelta"; readonly refusal: Refusal };

/** A key request outcome: a list the service answered with, or the outcome of one without. */
export type KeyAnswer =
  | KeyFetch
  | {
      readonly kind: "list";
      readonly keys: SigningKeyList;
      /** The body the list came in, which the state directory stores as served. */
      readonly body: Uint8Array;
      readonly etag: string | undefined;
    };

/** A kill read off the stream, before its bundle is judged. */
export interface ReceivedKill {
  readonly serial: bigint;
  readonly severity: AppliedKillSeverity;
  readonly target: KillTarget;
  readonly bundle: SignedBundle;
}

/** The serial an event id spells: ASCII digits only, not zero, and within 64 bits. */
export function readEventIdSerial(text: string): bigint | undefined {
  if (!DECIMAL_DIGITS.test(text)) {
    return undefined;
  }
  const serial = BigInt(text);
  return serial > 0n && serial <= U64_MAX ? serial : undefined;
}

/**
 * The kill of a `kill` frame and the bundle it carries; `undefined` when the id is not a serial,
 * or the data is not the canonical base64 of a `KillCommand` with a target and a bundle.
 */
export function readKillFrame(frame: SseFrame): ReceivedKill | undefined {
  const serial = frame.id === undefined ? undefined : readEventIdSerial(frame.id);
  if (serial === undefined) {
    return undefined;
  }
  // Node's decoder skips what it cannot read; canonical base64 only, as the reference decoder
  // reads it, is base64 that encodes back to itself: padded, no stray bits, nothing else.
  const commandBytes = Buffer.from(frame.data, "base64");
  if (commandBytes.toString("base64") !== frame.data) {
    return undefined;
  }
  let command;
  try {
    command = fromBinary(KillCommandSchema, commandBytes);
  } catch {
    return undefined;
  }
  const { target, bundle } = command;
  if (target === undefined || bundle === undefined) {
    return undefined;
  }
  // The wire treats an unspecified severity as critical; a severity this runtime does not know is
  // dropped no less urgently.
  const severity = command.severity === KillSeverity.BEST_EFFORT ? "best_effort" : "critical";
  return { serial, severity, target, bundle };
}

/** What the state directory is to hold, read from the state at one instant. */
export interface FilesToStore {
  /**
   * The body of the last key list; `undefined` when none was taken, or when it lacks the key of
   * the held bundle, which a restart could then not verify.
   */
  readonly signingKeys: Uint8Array | undefined;
  /** The encoded envelope of the held bundle. */
  readonly bundle: Uint8Array | undefined;
}

/**
 * Accept `envelope` by the runtime's rules, in order: it verifies against `keys` at the options'
 * clock and SDK feature level, it is of the options' environment, and the evaluator reads its
 * payload into a snapshot.
 *
 * @throws RefusedError a rule refused it.
 */
function acceptWithKeys(
  envelope: SignedBundle,
  keys: SigningKeyList,
  options: DeliveryOptions,
  origin: BundleOrigin,
): HeldBundle {
  const now = options.now();
  let bundle;
  try {
    bundle = verifyBundle(envelope, options.workspaceId, keys, now, options.sdkFeatureLevel);
  } catch (error) {
    if (error instanceof BundleVerificationError) {
      throw new RefusedError({ kind: "verification", error });
    }
    throw error;
  }
  if (bundle.payload.environment !== options.environment) {
    throw new RefusedError({ kind: "otherEnvironment" });
  }
  let snapshot;
  try {
    snapshot = Snapshot.fromPayload(bundle.payloadBytes);
  } catch (error) {
    if (error instanceof SnapshotError) {
      throw new RefusedError({ kind: "invalidSnapshot", reason: error.message || error.name });
    }
    throw error;
  }
  return { bundle, snapshot, origin, appliedAt: now, serial: bundle.serial };
}

/** Whether `refusal` is one a fresh key list could lift. */
export function needsKeys(refusal: Refusal): boolean {
  return refusal.kind === "verification" && refusal.error instanceof UnknownKeyError;
}

function maxSerial(...serials: (bigint | undefined)[]): bigint | undefined {
  let highest: bigint | undefined;
  for (const serial of serials) {
    if (serial !== undefined && (highest === undefined || serial > highest)) {
      highest = serial;
    }
  }
  return highest;
}

/**
 * The held bundle, the `ETag` the next poll sends, the keys bundles are verified with, and the
 * serials the kill cursor is made of. Every method runs to its end without awaiting, so no other
 * task sees a change half made.
 */
export class DeliveryState {
  held: HeldBundle | undefined;
  lastCriticalKill: bigint | undefined;
  signingKeysEtag: string | undefined;
  #etag: string | undefined;
  #lastAppliedKill: bigint | undefined;
  #lastPolledSerial: bigint | undefined;
  #appliedKills: AppliedKill[] = [];
  #keys = new SigningKeyList();
  // The body of the last `200` key list, which the state directory stores as served.
  #signingKeysBody: Uint8Array | undefined;

  /** The kills applied, oldest first, at most `APPLIED_KILLS_KEPT`. */
  get appliedKills(): readonly AppliedKill[] {
    return [...this.#appliedKills];
  }

  /** Take the outcome of a key request: a list replaces the keys, any other outcome keeps them. */
  takeKeyAnswer(answer: KeyAnswer): KeyFetch {
    if (answer.kind !== "list") {
      return answer;
    }
    this.#keys = answer.keys;
    this.#signingKeysBody = answer.body;
    this.signingKeysEtag = answer.etag;
    return { kind: "fetched" };
  }

  /** Take a poll answer by the poll rules. */
  takePollAnswer(answer: PollAnswer): PollStep {
    if (answer.kind === "accepted") {
      return this.#holdPolled(answer.bundle, answer.etag, answer.delivery);
    }
    if (answer.kind === "refusedDelta") {
      this.#etag = undefined;
      return { kind: "deltaDiscarded", refusal: answer.refusal };
    }
    return answer;
  }

  /**
   * Take what the state directory held at start: a bundle that passes acceptance with the stored
   * keys is held with them; a refused one changes nothing.
   *
   * @throws RefusedError the files do not decode, or the bundle is refused.
   */
  takeStored(bundle: Uint8Array, signingKeys: Uint8Array, options: DeliveryOptions): void {
    let envelope;
    let keys;
    try {
      envelope = fromBinary(SignedBundleSchema, bundle);
      keys = SigningKeyList.fromJson(signingKeys);
    } catch (error) {
      // The decoder throws a plain `Error` for bytes that are not the message.
      throw new RefusedError({ kind: "unreadableDisk" }, { cause: error });
    }
    const held = acceptWithKeys(envelope, keys, options, "disk");
    this.#keys = keys;
    this.#signingKeysBody = signingKeys;
    this.#lastPolledSerial = held.serial;
    this.held = held;
  }

  /** What the state directory is to hold now. */
  filesToStore(): FilesToStore {
    const held = this.held;
    const lacksHeldKey =
      held !== undefined && this.#keys.find(held.bundle.envelope.keyId) === undefined;
    return {
      signingKeys: lacksHeldKey ? undefined : this.#signingKeysBody,
      bundle: held === undefined ? undefined : toBinary(SignedBundleSchema, held.bundle.envelope),
    };
  }

  /** The poll the runtime sends: the held `ETag`, or empty when it has none. */
  pollRequest(options: DeliveryOptions): PollRequest {
    return create(PollRequestSchema, {
      environment: options.environment,
      etag: this.#etag ?? "",
      sdkName: options.sdkName,
      sdkVersion: options.sdkVersion,
      sdkFeatureLevel: options.sdkFeatureLevel,
    });
  }

  /**
   * Accept `envelope` against the held keys, arriving by `origin`. Changes nothing.
   *
   * @throws RefusedError a rule refused it.
   */
  accept(envelope: SignedBundle, options: DeliveryOptions, origin: BundleOrigin): HeldBundle {
    return acceptWithKeys(envelope, this.#keys, options, origin);
  }

  /**
   * The envelope `delta` rebuilds from the held payload, unverified.
   *
   * @throws RefusedError the held serial is not the delta's base, or the delta does not apply.
   */
  rebuildFromDelta(delta: BundleDelta): SignedBundle {
    const held = this.held;
    if (held?.serial !== delta.baseSerial) {
      throw new RefusedError({ kind: "deltaBase", held: held?.serial, base: delta.baseSerial });
    }
    try {
      return applyBundleDelta(held.bundle.payloadBytes, delta);
    } catch (error) {
      if (error instanceof BundleDeltaError) {
        throw new RefusedError({ kind: "delta", error });
      }
      throw error;
    }
  }

  /**
   * Hold a bundle a poll brought, unless it is older than the held one: an equal serial is a
   * re-sign and is taken.
   */
  #holdPolled(bundle: HeldBundle, etag: string, delivery: DeliveryForm): PollStep {
    const held = this.held;
    const serial = bundle.serial;
    if (held !== undefined && serial < held.serial) {
      return { kind: "stale", held: held.serial, offered: serial };
    }
    // A re-sign brings no change, so it leaves the kill cursor where it is (see `killCursor`).
    if (held === undefined || serial > held.serial) {
      this.#lastPolledSerial = serial;
    }
    this.held = bundle;
    this.#etag = etag === "" ? undefined : etag;
    return { kind: "applied", serial, delivery };
  }

  /**
   * The higher of the last applied kill's serial and the serial of the last bundle that a poll
   * brought as a change (above the held serial, or with nothing held) or the state directory gave
   * at start; `undefined` when there is neither. The kill stream's `Last-Event-ID`.
   *
   * Kills that commit together carry the same latest bundle, so the held serial would drop every
   * such kill after the first: the cursor counts kills, not bundles. For the same reason a polled
   * re-sign of the held serial leaves the cursor: after a kill swap clears the `ETag`, the next
   * poll brings that bundle back, and it must not pass the kills that share it.
   */
  get killCursor(): bigint | undefined {
    return maxSerial(this.#lastAppliedKill, this.#lastPolledSerial);
  }

  /**
   * The step of a kill at or below the kill cursor, which is ignored; `undefined` for one above
   * it.
   */
  ignoredKill(serial: bigint): KillStep | undefined {
    const cursor = this.killCursor;
    if (cursor === undefined || serial > cursor) {
      return undefined;
    }
    return { kind: "ignored", serial, cursor };
  }

  /**
   * Take a kill whose bundle passed acceptance. It is ignored at or below the kill cursor, which
   * may have moved since the frame was read, and refused when its bundle is older than the kill.
   * Otherwise it is recorded with its severity at `now`, and its bundle replaces the held one
   * when it is newer, clearing the `ETag` so the next poll asks for the whole bundle.
   */
  takeKill(kill: ReceivedKill, accepted: HeldBundle, now: Date): KillStep {
    const ignored = this.ignoredKill(kill.serial);
    if (ignored !== undefined) {
      return ignored;
    }
    if (accepted.serial < kill.serial) {
      return { kind: "refused", serial: kill.serial, refusal: { kind: "bundleOlderThanKill" } };
    }
    const hasSwapped = this.held === undefined || accepted.serial > this.held.serial;
    if (hasSwapped) {
      this.held = accepted;
      this.#etag = undefined;
    }
    this.#lastAppliedKill = kill.serial;
    if (kill.severity === "critical") {
      this.lastCriticalKill = kill.serial;
    }
    this.#appliedKills.push({
      serial: kill.serial,
      severity: kill.severity,
      target: kill.target,
      hasSwapped,
      appliedAt: now,
    });
    if (this.#appliedKills.length > APPLIED_KILLS_KEPT) {
      this.#appliedKills.shift();
    }
    return { kind: "applied", serial: kill.serial, hasSwapped };
  }
}
