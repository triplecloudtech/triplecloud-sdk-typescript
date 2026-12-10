/**
 * The endpoint pool of a logical model, and the retry budget of the replica.
 *
 * A call's pool is `tc.endpoints` for its logical model, filtered by `tc.region`, without disabled
 * endpoints and, while others remain, without ejected ones. The choice is weighted power of two
 * choices on remaining quota. The health it judges by, ejections and the quota the adapter
 * reports, belongs to the replica and outlives calls and bundles.
 *
 * Instants are readings of a monotonic clock in nanoseconds, as `process.hrtime.bigint()` gives.
 */

import type { Endpoint, RetryBudget } from "./parameters.js";

/**
 * How long the first ejection of an endpoint lasts; each ejection that follows before a success
 * doubles it, up to `MAX_EJECTION_SECONDS`.
 */
export const BASE_EJECTION_SECONDS = 5;
/** The longest an endpoint is ejected for. */
export const MAX_EJECTION_SECONDS = 300;
/** The sliding window the retry budget counts successes and retries over. */
export const RETRY_BUDGET_WINDOW_SECONDS = 10;

const NS_PER_SECOND = 1_000_000_000n;
const TOO_MANY_REQUESTS = 429;
const FIRST_SERVER_ERROR = 500;

/**
 * What the provider said of an endpoint's remaining quota, from the rate-limit headers of its last
 * response. A missing pair is unknown and does not count.
 */
export interface QuotaReport {
  /** Requests left in the provider's current window. */
  readonly remainingRequests?: bigint | undefined;
  /** Requests the window allows. */
  readonly limitRequests?: bigint | undefined;
  /** Tokens left in the provider's current window. */
  readonly remainingTokens?: bigint | undefined;
  /** Tokens the window allows. */
  readonly limitTokens?: bigint | undefined;
}

/**
 * A share of quota left, `remaining / limit` with `remaining <= limit` and `limit > 0`, compared
 * exactly.
 */
export class QuotaShare {
  readonly remaining: bigint;
  readonly limit: bigint;

  constructor(remaining: bigint, limit: bigint) {
    this.remaining = remaining;
    this.limit = limit;
  }

  /** Whether this share is smaller than `other`. */
  isLessThan(other: QuotaShare): boolean {
    return this.remaining * other.limit < other.remaining * this.limit;
  }
}

const WHOLE_SHARE = new QuotaShare(1n, 1n);

/**
 * The share of quota `report` leaves: the smaller of the request and token shares that are known;
 * a whole quota when neither is.
 */
export function readRemainingShare(report: QuotaReport): QuotaShare {
  let smallest = WHOLE_SHARE;
  for (const [remaining, limit] of [
    [report.remainingRequests, report.limitRequests],
    [report.remainingTokens, report.limitTokens],
  ] as const) {
    if (remaining === undefined || limit === undefined || limit <= 0n) {
      continue;
    }
    const share = new QuotaShare(remaining < limit ? remaining : limit, limit);
    if (share.isLessThan(smallest)) {
      smallest = share;
    }
  }
  return smallest;
}

/**
 * How a call to an endpoint ended, as the adapter reports it: it answered, with its rate-limit
 * headers read into a report; or it failed with HTTP status `status`, `undefined` for a transport
 * failure.
 */
export type EndpointOutcome =
  | { readonly kind: "answered"; readonly quota: QuotaReport }
  | { readonly kind: "failed"; readonly status?: number | undefined };

/** Whether a failure with `status` ejects the endpoint: a 5xx, a 429, or no answer at all. */
export function isEjectingFailure(status: number | undefined): boolean {
  return status === undefined || status === TOO_MANY_REQUESTS || status >= FIRST_SERVER_ERROR;
}

/** Why no endpoint was chosen. */
export class PoolError extends Error {
  override readonly name: string = "PoolError";
}

/**
 * The logical model has a pool, but none of its endpoints is enabled, allowed by the region
 * filter, and weighted above zero.
 */
export class NoEndpointAvailableError extends PoolError {
  override readonly name: string = "NoEndpointAvailableError";
  /** The logical model. */
  readonly model: string;

  constructor(model: string) {
    super(`no endpoint of logical model ${JSON.stringify(model)} is enabled in an allowed region`);
    this.model = model;
  }
}

interface EndpointState {
  ejectedUntilNs: bigint | undefined;
  /** Ejections since the last answer; the next one lasts twice as long. */
  ejectionCount: number;
  quota: QuotaReport | undefined;
}

/** `endpoints` without those `keep` refuses, unless that leaves none. */
function narrowEndpoints(
  endpoints: readonly Endpoint[],
  keep: (endpoint: Endpoint) => boolean,
): readonly Endpoint[] {
  const kept = endpoints.filter(keep);
  return kept.length > 0 ? kept : endpoints;
}

/**
 * The index of the endpoint `draw` lands on, by weight, among `candidates` without `excluded`.
 */
function drawWeighted(
  candidates: readonly Endpoint[],
  draw: bigint,
  excluded: number | undefined,
): number {
  let total = 0n;
  for (const [index, endpoint] of candidates.entries()) {
    if (index !== excluded) {
      total += BigInt(endpoint.weight);
    }
  }
  const point = draw % total;
  // The first endpoint whose cumulative weight passes the point holds it; an excluded one adds
  // nothing, so it never does.
  let cumulative = 0n;
  for (const [index, endpoint] of candidates.entries()) {
    if (index !== excluded) {
      cumulative += BigInt(endpoint.weight);
      if (cumulative > point) {
        return index;
      }
    }
  }
  return candidates.length - 1;
}

/** What a choice of endpoint is made from, past the pool itself. */
export interface EndpointChoice {
  /** The regions the replica may use; empty allows every region. */
  readonly regions: readonly string[];
  /** The endpoints the call already tried. */
  readonly tried: readonly string[];
  readonly nowNs: bigint;
  /** Two uniform random non-negative integers. */
  readonly draws: readonly [bigint, bigint];
}

/** The health of every endpoint the replica has used. */
export class EndpointHealth {
  readonly #stateByEndpoint = new Map<string, EndpointState>();

  /**
   * Choose among `endpoints`, the pool of `model`, the endpoint for a call: endpoints the call
   * tried already are passed over while others remain.
   *
   * @throws NoEndpointAvailableError no endpoint is enabled, weighted and in an allowed region.
   */
  choose(model: string, endpoints: readonly Endpoint[], choice: EndpointChoice): Endpoint {
    const { regions, tried, nowNs, draws } = choice;
    const usable = endpoints.filter(
      (endpoint) =>
        endpoint.enabled &&
        endpoint.weight > 0 &&
        (regions.length === 0 ||
          endpoint.region === undefined ||
          regions.includes(endpoint.region)),
    );
    // Each narrowing applies only while it leaves an endpoint: ejection never empties a pool,
    // and a retry with nowhere else to go goes back where it was.
    const narrowed = narrowEndpoints(usable, (endpoint) => !this.#isEjected(endpoint.id, nowNs));
    const candidates = narrowEndpoints(narrowed, (endpoint) => !tried.includes(endpoint.id));
    const [only] = candidates;
    if (only === undefined) {
      throw new NoEndpointAvailableError(model);
    }
    if (candidates.length === 1) {
      return only;
    }
    const firstIndex = drawWeighted(candidates, draws[0], undefined);
    const secondIndex = drawWeighted(candidates, draws[1], firstIndex);
    const first = candidates[firstIndex] ?? only;
    const second = candidates[secondIndex] ?? only;
    return this.#remainingShare(first.id).isLessThan(this.#remainingShare(second.id))
      ? second
      : first;
  }

  /**
   * Take `outcome` of a call to `endpointId` at `nowNs`. An answer keeps the quota report and
   * ends the doubling; an ejecting failure ejects the endpoint.
   */
  report(endpointId: string, outcome: EndpointOutcome, nowNs: bigint): void {
    let state = this.#stateByEndpoint.get(endpointId);
    if (state === undefined) {
      state = { ejectedUntilNs: undefined, ejectionCount: 0, quota: undefined };
      this.#stateByEndpoint.set(endpointId, state);
    }
    if (outcome.kind === "answered") {
      state.quota = outcome.quota;
      state.ejectionCount = 0;
      state.ejectedUntilNs = undefined;
    } else if (isEjectingFailure(outcome.status)) {
      const ejectionSeconds = Math.min(
        BASE_EJECTION_SECONDS * 2 ** state.ejectionCount,
        MAX_EJECTION_SECONDS,
      );
      state.ejectedUntilNs = nowNs + BigInt(ejectionSeconds) * NS_PER_SECOND;
      state.ejectionCount += 1;
    }
  }

  #isEjected(endpointId: string, nowNs: bigint): boolean {
    const until = this.#stateByEndpoint.get(endpointId)?.ejectedUntilNs;
    return until !== undefined && nowNs < until;
  }

  #remainingShare(endpointId: string): QuotaShare {
    const quota = this.#stateByEndpoint.get(endpointId)?.quota;
    return quota === undefined ? WHOLE_SHARE : readRemainingShare(quota);
  }
}

interface SecondCounts {
  readonly second: bigint;
  successes: number;
  retries: number;
}

/** The successes and retries of the last `RETRY_BUDGET_WINDOW_SECONDS`, whole seconds at a time. */
export class RetryWindow {
  readonly #startedAtNs: bigint;
  // Oldest first.
  #countsBySecond: SecondCounts[] = [];

  /** Counts seconds from `startedAtNs`. */
  constructor(startedAtNs: bigint) {
    this.#startedAtNs = startedAtNs;
  }

  /** Count a successful call at `nowNs`. */
  recordSuccess(nowNs: bigint): void {
    this.#currentSecond(nowNs).successes += 1;
  }

  /**
   * Take a retry at `nowNs` if `budget` allows one: the window's retries, this one included, stay
   * within its share of the window's successes plus the minimum over the window.
   */
  tryRetry(budget: RetryBudget, nowNs: bigint): boolean {
    const current = this.#currentSecond(nowNs);
    let successes = 0;
    let retries = 0;
    for (const counts of this.#countsBySecond) {
      successes += counts.successes;
      retries += counts.retries;
    }
    const allowance =
      budget.ratio * successes + budget.min_retries_per_second * RETRY_BUDGET_WINDOW_SECONDS;
    if (retries + 1 <= allowance) {
      current.retries += 1;
      return true;
    }
    return false;
  }

  /**
   * The counts of the second `nowNs` falls in, after dropping the seconds the window has left.
   */
  #currentSecond(nowNs: bigint): SecondCounts {
    const elapsedNs = nowNs - this.#startedAtNs;
    const second = (elapsedNs > 0n ? elapsedNs : 0n) / NS_PER_SECOND;
    const oldestKept = second - BigInt(RETRY_BUDGET_WINDOW_SECONDS - 1);
    const firstKept = this.#countsBySecond.findIndex((counts) => counts.second >= oldestKept);
    this.#countsBySecond =
      firstKept < 0
        ? []
        : firstKept > 0
          ? this.#countsBySecond.slice(firstKept)
          : this.#countsBySecond;
    const last = this.#countsBySecond.at(-1);
    if (last !== undefined && last.second >= second) {
      return last;
    }
    const counts = { second, successes: 0, retries: 0 };
    this.#countsBySecond.push(counts);
    return counts;
  }
}
