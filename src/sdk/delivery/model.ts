/**
 * The values delivery deals in: its options, the bundle it holds, and what each poll, key request
 * and kill frame did.
 */

import { createRequire } from "node:module";

import { IMPLEMENTED_FEATURE_LEVEL, type Snapshot } from "../../evaluator/index.js";
import type { KillTarget } from "../../gen/triplecloud/agent_config/v1/delivery_pb.js";
import type { BundleDeltaError } from "../delta.js";
import type { BundleVerificationError, VerifiedBundle } from "../verification.js";

/** The poll interval until an answer or a bundle names one, the control plane's default. */
export const DEFAULT_POLL_INTERVAL_MS = 30_000;
/**
 * The share of the poll interval by which each wait is moved at random, either way, so replicas
 * started together do not poll together.
 */
export const POLL_JITTER_FRACTION = 0.1;
/** The longest a poll or a key request may take, connection included; never the kill stream's. */
export const REQUEST_TIMEOUT_MS = 10_000;
/** How often the delivery service sends a heartbeat comment on an idle kill stream. */
export const KILL_STREAM_HEARTBEAT_INTERVAL_MS = 15_000;
/**
 * How long a kill stream connection may send nothing, its response head included, before the
 * replica takes it for lost: a multiple of `KILL_STREAM_HEARTBEAT_INTERVAL_MS`, so a late
 * heartbeat does not end a live connection.
 */
export const KILL_STREAM_IDLE_TIMEOUT_MS = KILL_STREAM_HEARTBEAT_INTERVAL_MS * 3;
/**
 * How long the kill stream waits before it connects again after a connection that opened, and
 * before the first retry of one that did not.
 */
export const KILL_STREAM_RECONNECT_DELAY_MS = 500;
/**
 * The longest the kill stream waits between connections that do not open; each failure doubles
 * the wait up to it.
 */
export const KILL_STREAM_MAX_RECONNECT_DELAY_MS = 30_000;
/** How many applied kills the replica remembers; older ones are dropped. */
export const APPLIED_KILLS_KEPT = 256;
/** The `sdk_name` every poll reports. */
export const SDK_NAME = "triplecloud-sdk-typescript";

// The package's own manifest, at the same depth above this file in `src/` and in `dist/`.
const SDK_VERSION = readPackageVersion();

function readPackageVersion(): string {
  const manifest: unknown = createRequire(import.meta.url)("../../../package.json");
  if (typeof manifest === "object" && manifest !== null && "version" in manifest) {
    const { version } = manifest;
    if (typeof version === "string") {
      return version;
    }
  }
  throw new TypeError("the package manifest names no version");
}

/** What a replica is, and where it reaches the delivery service; see `DeliveryOptions`. */
export interface DeliveryOptionsInit {
  /** The delivery service's base URL; trailing slashes are dropped. */
  readonly baseUrl: string;
  readonly sdkKey: string;
  /** The id every accepted bundle must name, as the control plane spells it. */
  readonly workspaceId: string;
  readonly environment: string;
  /** Keep the last good bundle and its keys here, and start from them; none without it. */
  readonly stateDir?: string | undefined;
  /** Judge expiry and key validity at this clock; the wall clock unless a test names another. */
  readonly clock?: (() => Date) | undefined;
  /**
   * Take a kill stream connection that sends nothing for this long for lost. Meant for tests and
   * for networks whose proxies cut idle streams sooner than the default allows.
   */
  readonly killStreamIdleTimeoutMs?: number | undefined;
  /** Wait this long before the next kill stream connection. */
  readonly killStreamReconnectDelayMs?: number | undefined;
  /** The SDK name every poll reports; an adapter names itself here. */
  readonly sdkName?: string | undefined;
  /** The SDK version every poll reports. */
  readonly sdkVersion?: string | undefined;
  readonly sdkFeatureLevel?: number | undefined;
}

/**
 * Where a replica reaches the delivery service, and what it is: a replica of `environment` in
 * `workspaceId`, polling the service at `baseUrl` with the SDK key. Immutable.
 */
export class DeliveryOptions {
  readonly baseUrl: string;
  readonly workspaceId: string;
  readonly environment: string;
  readonly stateDir: string | undefined;
  readonly clock: () => Date;
  readonly killStreamIdleTimeoutMs: number;
  readonly killStreamReconnectDelayMs: number;
  readonly sdkName: string;
  readonly sdkVersion: string;
  readonly sdkFeatureLevel: number;
  // Private, so neither inspection nor serialization of the options shows it.
  readonly #sdkKey: string;

  constructor(init: DeliveryOptionsInit) {
    this.baseUrl = init.baseUrl.replace(/\/+$/, "");
    this.#sdkKey = init.sdkKey;
    this.workspaceId = init.workspaceId;
    this.environment = init.environment;
    this.stateDir = init.stateDir;
    this.clock = init.clock ?? (() => new Date());
    this.killStreamIdleTimeoutMs = init.killStreamIdleTimeoutMs ?? KILL_STREAM_IDLE_TIMEOUT_MS;
    this.killStreamReconnectDelayMs =
      init.killStreamReconnectDelayMs ?? KILL_STREAM_RECONNECT_DELAY_MS;
    this.sdkName = init.sdkName ?? SDK_NAME;
    this.sdkVersion = init.sdkVersion ?? SDK_VERSION;
    this.sdkFeatureLevel = init.sdkFeatureLevel ?? IMPLEMENTED_FEATURE_LEVEL;
  }

  /** The SDK key every request is authorized with. */
  get sdkKey(): string {
    return this.#sdkKey;
  }

  /** The instant the options judge by now. */
  now(): Date {
    return this.clock();
  }
}

/** Where a held bundle came from: a poll answer, the state directory at start, or a kill. */
export type BundleOrigin = "poll" | "disk" | "kill";

/** How a poll delivered a bundle: whole, or as a delta against the held one. */
export type DeliveryForm = "full" | "delta";

/**
 * How urgently a kill drops its item.
 *
 * - `best_effort`: traces that start after the kill no longer see the item; traces in flight keep
 *   it.
 * - `critical`: every trace, in flight or not, drops the item from its next LLM call, and a trace
 *   it interrupts is flagged `tc.killed`. An unspecified or unknown severity is critical.
 */
export type AppliedKillSeverity = "best_effort" | "critical";

/** A bundle the replica holds: verified, read into a snapshot, and never changed once held. */
export interface HeldBundle {
  readonly bundle: VerifiedBundle;
  /** The evaluator's snapshot of the bundle's payload. */
  readonly snapshot: Snapshot;
  readonly origin: BundleOrigin;
  /** When the replica took the bundle. */
  readonly appliedAt: Date;
  readonly serial: bigint;
}

/** A kill the replica applied. */
export interface AppliedKill {
  /** The kill's serial, its event id. */
  readonly serial: bigint;
  readonly severity: AppliedKillSeverity;
  /** The item it drops. */
  readonly target: KillTarget;
  /**
   * Whether the kill's bundle replaced the held one; `false` when the held bundle was already at
   * least as new.
   */
  readonly hasSwapped: boolean;
  readonly appliedAt: Date;
}

/**
 * Why a candidate bundle was not taken. A refused candidate changes nothing held.
 *
 * - `verification`: the verifier refused the bundle.
 * - `otherEnvironment`: the bundle verifies but is of another environment.
 * - `invalidSnapshot`: the bundle verifies but the evaluator cannot read its payload.
 * - `malformed`: the answer is not what the contract carries.
 * - `deltaBase`: a delta whose base is not the held serial.
 * - `delta`: a delta that does not apply to the held payload.
 * - `incompleteDisk`: only one of the state directory's two files is present.
 * - `unreadableDisk`: a file of the state directory cannot be read or does not decode.
 * - `bundleOlderThanKill`: a kill's bundle is older than the kill.
 */
export type Refusal =
  | { readonly kind: "verification"; readonly error: BundleVerificationError }
  | { readonly kind: "otherEnvironment" }
  | { readonly kind: "invalidSnapshot"; readonly reason: string }
  | { readonly kind: "malformed" }
  | {
      readonly kind: "deltaBase";
      /** The serial held, if any. */
      readonly held: bigint | undefined;
      readonly base: bigint;
    }
  | { readonly kind: "delta"; readonly error: BundleDeltaError }
  | { readonly kind: "incompleteDisk" }
  | { readonly kind: "unreadableDisk" }
  | { readonly kind: "bundleOlderThanKill" };

/**
 * What one poll did.
 *
 * - `unreachable`: no answer: a transport error, a timeout or a `5xx`.
 * - `rejected`: an answer other than `200` and `5xx`; `401` means the SDK key is unknown or
 *   revoked.
 * - `notModified`: the held bundle is current.
 * - `noBundle`: the environment has no signed bundle yet.
 * - `sdkTooOld`: the current bundle needs a higher SDK feature level; the held bundle stays.
 * - `applied`: a bundle was accepted and is held.
 * - `stale`: a verified bundle older than the held one; nothing changed.
 * - `refused`: a full bundle was refused, or a `200` does not carry one as the contract says.
 * - `deltaDiscarded`: a delta was refused; the held `ETag` was cleared so the next poll asks for
 *   the whole bundle.
 */
export type PollStep =
  | { readonly kind: "unreachable" }
  | { readonly kind: "rejected"; readonly status: number }
  | { readonly kind: "notModified" }
  | { readonly kind: "noBundle" }
  | { readonly kind: "sdkTooOld"; readonly requiredLevel: number }
  | { readonly kind: "applied"; readonly serial: bigint; readonly delivery: DeliveryForm }
  | { readonly kind: "stale"; readonly held: bigint; readonly offered: bigint }
  | { readonly kind: "refused"; readonly refusal: Refusal }
  | { readonly kind: "deltaDiscarded"; readonly refusal: Refusal };

/**
 * What one signing key request did.
 *
 * - `fetched`: a `200` with a key list, which replaced the held keys.
 * - `notModified`: a `304`: the held keys are current.
 * - `unreachable`: no answer: a transport error, a timeout or a `5xx`.
 * - `rejected`: an answer other than `200`, `304` and `5xx`.
 * - `malformed`: a `200` whose body is not a key list; the held keys stay.
 */
export type KeyFetch =
  | { readonly kind: "fetched" }
  | { readonly kind: "notModified" }
  | { readonly kind: "unreachable" }
  | { readonly kind: "rejected"; readonly status: number }
  | { readonly kind: "malformed" };

/**
 * What one kill stream frame did.
 *
 * - `heartbeat`: a comment, which the service sends on an idle stream.
 * - `resync`: the stream could not say what the replica missed; the replica polled.
 * - `unreadable`: a frame that is not a kill the contract carries; the replica polled.
 * - `ignored`: a kill at or below the kill cursor: a poll or an earlier kill already brought it.
 * - `applied`: a kill that was applied and recorded.
 * - `refused`: a kill whose bundle was refused; nothing was recorded and the replica polled.
 */
export type KillStep =
  | { readonly kind: "heartbeat" }
  | { readonly kind: "resync" }
  | { readonly kind: "unreadable" }
  | {
      readonly kind: "ignored";
      readonly serial: bigint;
      /** The kill cursor it did not exceed. */
      readonly cursor: bigint;
    }
  | {
      readonly kind: "applied";
      readonly serial: bigint;
      /** Whether its bundle replaced the held one. */
      readonly hasSwapped: boolean;
    }
  | { readonly kind: "refused"; readonly serial: bigint; readonly refusal: Refusal };

/** The fields of a `DeliveryStatus`; every one may be left out. */
export interface DeliveryStatusFields {
  /** The serial of the held bundle; `undefined` in safe mode. */
  readonly serial?: bigint | undefined;
  /** Where the held bundle came from. */
  readonly origin?: BundleOrigin | undefined;
  /** When the held bundle was taken. */
  readonly appliedAt?: Date | undefined;
  /** When the held bundle's signature expires. */
  readonly expiresAt?: Date | undefined;
  /** The step of the last poll, `undefined` before the first. */
  readonly lastPoll?: PollStep | undefined;
  /** When the last poll ended. */
  readonly lastPollAt?: Date | undefined;
  /** The interval the poll loop waits, before jitter. */
  readonly pollIntervalMs?: number | undefined;
  /** Why the state directory's bundle was not held at start. */
  readonly diskRefusal?: Refusal | undefined;
  /** The serial a kill must exceed to be applied, and the kill stream's `Last-Event-ID`. */
  readonly killCursor?: bigint | undefined;
  /** The step of the last kill stream frame other than a heartbeat. */
  readonly lastKill?: KillStep | undefined;
  /** The serial of the last critical kill applied. */
  readonly lastCriticalKill?: bigint | undefined;
  /** Whether the kill stream is connected. */
  readonly isKillStreamOpen?: boolean | undefined;
}

/**
 * What a replica can tell its operator about its bundle: what it serves, and how the last poll
 * went. Exposed so a customer can wire it into a health check. Immutable.
 */
export class DeliveryStatus {
  readonly serial: bigint | undefined;
  readonly origin: BundleOrigin | undefined;
  readonly appliedAt: Date | undefined;
  readonly expiresAt: Date | undefined;
  readonly lastPoll: PollStep | undefined;
  readonly lastPollAt: Date | undefined;
  readonly pollIntervalMs: number;
  readonly diskRefusal: Refusal | undefined;
  readonly killCursor: bigint | undefined;
  readonly lastKill: KillStep | undefined;
  readonly lastCriticalKill: bigint | undefined;
  readonly isKillStreamOpen: boolean;

  constructor(fields: DeliveryStatusFields = {}) {
    this.serial = fields.serial;
    this.origin = fields.origin;
    this.appliedAt = fields.appliedAt;
    this.expiresAt = fields.expiresAt;
    this.lastPoll = fields.lastPoll;
    this.lastPollAt = fields.lastPollAt;
    this.pollIntervalMs = fields.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.diskRefusal = fields.diskRefusal;
    this.killCursor = fields.killCursor;
    this.lastKill = fields.lastKill;
    this.lastCriticalKill = fields.lastCriticalKill;
    this.isKillStreamOpen = fields.isKillStreamOpen ?? false;
  }

  /** The status with `changes` made; a key given as `undefined` clears its field. */
  with(changes: DeliveryStatusFields): DeliveryStatus {
    const fields: DeliveryStatusFields = {
      serial: this.serial,
      origin: this.origin,
      appliedAt: this.appliedAt,
      expiresAt: this.expiresAt,
      lastPoll: this.lastPoll,
      lastPollAt: this.lastPollAt,
      pollIntervalMs: this.pollIntervalMs,
      diskRefusal: this.diskRefusal,
      killCursor: this.killCursor,
      lastKill: this.lastKill,
      lastCriticalKill: this.lastCriticalKill,
      isKillStreamOpen: this.isKillStreamOpen,
    };
    return new DeliveryStatus({ ...fields, ...changes });
  }

  /** Whether no bundle was ever held: every parameter serves its code default. */
  get isSafeMode(): boolean {
    return this.serial === undefined;
  }

  /**
   * Whether the held bundle's signature has expired at `at`. An expired bundle is still served,
   * since nothing better is held, but the replica is degraded until a poll succeeds.
   */
  isExpiredAt(at: Date): boolean {
    return this.expiresAt !== undefined && at.getTime() >= this.expiresAt.getTime();
  }
}
