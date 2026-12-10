/**
 * Token buckets: one per logical model and priority class, sized from `tc.rate_limits` until M5
 * leases replace them.
 *
 * A call takes its estimated tokens and one request before it starts and settles the difference
 * from the usage it reports after. A call that cannot take is refused at once; the adapter decides
 * whether to wait. Instants are readings of a monotonic clock in nanoseconds.
 */

import type { RateLimit } from "./parameters.js";

// A bucket counts in this many parts of a token or request, so that a bucket of `n` per minute
// gains exactly `n` parts each nanosecond and refills without rounding.
const PARTS_PER_UNIT = 60_000_000_000n;
const NS_PER_MILLISECOND = 1_000_000n;

/** Which limit of a class refused a call, by its name in `tc.rate_limits`. */
export type LimitKind = "tokens_per_minute" | "requests_per_minute";

/** A call the token bucket of its class refused. Nothing was taken. */
export class RateLimitedError extends Error {
  override readonly name: string = "RateLimitedError";
  /** The logical model of the call. */
  readonly model: string;
  /** The priority class of the call. */
  readonly priority: string;
  /** The limit that refused it. */
  readonly limit: LimitKind;
  /**
   * How long until the bucket holds what the call asked for, if nothing else takes from it, in
   * nanoseconds; `undefined` when the call asks for more than the whole limit, which no wait
   * helps.
   */
  readonly retryAfterNs: bigint | undefined;

  constructor(model: string, priority: string, limit: LimitKind, retryAfterNs: bigint | undefined) {
    super(`${model}/${priority} has no room under its ${limit} for this call`);
    this.model = model;
    this.priority = priority;
    this.limit = limit;
    this.retryAfterNs = retryAfterNs;
  }

  /** `retryAfterNs` in milliseconds, rounded up. */
  get retryAfterMs(): number | undefined {
    if (this.retryAfterNs === undefined) {
      return undefined;
    }
    return Number((this.retryAfterNs + NS_PER_MILLISECOND - 1n) / NS_PER_MILLISECOND);
  }
}

/** What a call took from its bucket, to settle once its usage is known. */
export interface CapacityGrant {
  readonly model: string;
  readonly priority: string;
  /** The tokens the call took before it started. */
  readonly estimatedTokens: bigint;
}

/** The limit that refused a take, and the nanoseconds until it has room (`undefined`: never). */
export interface CapacityRefusal {
  readonly limit: LimitKind;
  readonly waitNs: bigint | undefined;
}

/**
 * One limit of one class. Its level is in parts; below zero when calls used more than they took,
 * so later calls wait out the debt.
 */
class Bucket {
  perMinute: bigint;
  level: bigint;
  refilledAtNs: bigint;

  constructor(perMinute: bigint, nowNs: bigint) {
    this.perMinute = perMinute;
    this.level = perMinute * PARTS_PER_UNIT;
    this.refilledAtNs = nowNs;
  }

  /**
   * Add what the bucket gained since it was last refilled, at its old size, and resize it to
   * `perMinute`: a smaller limit cuts what the bucket holds down to it.
   */
  refill(perMinute: bigint, nowNs: bigint): void {
    const elapsedNs = nowNs - this.refilledAtNs;
    const gained = (elapsedNs > 0n ? elapsedNs : 0n) * this.perMinute;
    const capacity = perMinute * PARTS_PER_UNIT;
    const level = this.level + gained;
    this.perMinute = perMinute;
    this.level = level < capacity ? level : capacity;
    if (nowNs > this.refilledAtNs) {
      this.refilledAtNs = nowNs;
    }
  }

  /**
   * The nanoseconds until the bucket holds `amount`: `0n` when it does now, `undefined` for never.
   */
  waitFor(amount: bigint): bigint | undefined {
    if (amount > this.perMinute) {
      return undefined;
    }
    const missing = amount * PARTS_PER_UNIT - this.level;
    if (missing <= 0n) {
      return 0n;
    }
    // `amount <= perMinute` makes `perMinute` non-zero here; the wait rounds up.
    return (missing + this.perMinute - 1n) / this.perMinute;
  }

  /**
   * Take `amount` units; a negative amount gives them back. What passes the capacity is cut at
   * the next refill, which every read of the level follows.
   */
  take(amount: bigint): void {
    this.level -= amount * PARTS_PER_UNIT;
  }
}

/** The buckets of one class; a limit the bundle does not set has none. */
interface ClassBuckets {
  tokens: Bucket | undefined;
  requests: Bucket | undefined;
}

/** `bucket` brought to `perMinute`: a new limit starts full, a removed one is dropped. */
function resizeBucket(
  bucket: Bucket | undefined,
  perMinute: number | undefined,
  nowNs: bigint,
): Bucket | undefined {
  if (perMinute === undefined) {
    return undefined;
  }
  if (bucket === undefined) {
    return new Bucket(BigInt(perMinute), nowNs);
  }
  bucket.refill(BigInt(perMinute), nowNs);
  return bucket;
}

/**
 * Whether the token wait is shorter than the request wait; `undefined`, never, is the longest,
 * and a tie goes to tokens.
 */
function isShorterWait(
  tokenWaitNs: bigint | undefined,
  requestWaitNs: bigint | undefined,
): boolean {
  if (tokenWaitNs === undefined) {
    return false;
  }
  return requestWaitNs === undefined || tokenWaitNs < requestWaitNs;
}

/** The token buckets of the replica. */
export class RateBuckets {
  readonly #classesByModel = new Map<string, Map<string, ClassBuckets>>();

  /**
   * Take one request and `estimatedTokens` from the class of `model` and `priority`, sized by
   * `limit`, or nothing when it has no room for either; no limit takes nothing and allows.
   *
   * Returns `undefined` when taken; otherwise the limit that refused and its wait, the longer
   * wait when both lack room.
   */
  take(
    model: string,
    priority: string,
    limit: RateLimit | undefined,
    estimatedTokens: bigint,
    nowNs: bigint,
  ): CapacityRefusal | undefined {
    if (
      limit === undefined ||
      (limit.tokens_per_minute === undefined && limit.requests_per_minute === undefined)
    ) {
      this.#classesByModel.get(model)?.delete(priority);
      return undefined;
    }
    let classes = this.#classesByModel.get(model);
    if (classes === undefined) {
      classes = new Map();
      this.#classesByModel.set(model, classes);
    }
    let buckets = classes.get(priority);
    if (buckets === undefined) {
      buckets = { tokens: undefined, requests: undefined };
      classes.set(priority, buckets);
    }
    buckets.tokens = resizeBucket(buckets.tokens, limit.tokens_per_minute, nowNs);
    buckets.requests = resizeBucket(buckets.requests, limit.requests_per_minute, nowNs);
    const tokenWaitNs = buckets.tokens === undefined ? 0n : buckets.tokens.waitFor(estimatedTokens);
    const requestWaitNs = buckets.requests === undefined ? 0n : buckets.requests.waitFor(1n);
    const tokensFit = tokenWaitNs === 0n;
    const requestsFit = requestWaitNs === 0n;
    if (tokensFit && requestsFit) {
      buckets.tokens?.take(estimatedTokens);
      buckets.requests?.take(1n);
      return undefined;
    }
    if (!requestsFit && (tokensFit || isShorterWait(tokenWaitNs, requestWaitNs))) {
      return { limit: "requests_per_minute", waitNs: requestWaitNs };
    }
    return { limit: "tokens_per_minute", waitNs: tokenWaitNs };
  }

  /**
   * Settle `grant` against the `usedTokens` the call reported: what it did not use goes back,
   * what it used past its estimate is taken, into debt if the bucket is short.
   */
  settle(grant: CapacityGrant, usedTokens: bigint, nowNs: bigint): void {
    const bucket = this.#classesByModel.get(grant.model)?.get(grant.priority)?.tokens;
    if (bucket === undefined) {
      return;
    }
    bucket.refill(bucket.perMinute, nowNs);
    bucket.take(usedTokens - grant.estimatedTokens);
  }
}
