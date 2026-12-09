// The replica's endpoint health and retry window on their own clock: weighted draws, quota,
// regions, ejection and its doubling, retries elsewhere, and the retry budget.

import { describe, expect, test } from "vitest";

import {
  BASE_EJECTION_SECONDS,
  EndpointHealth,
  EndpointSchema,
  MAX_EJECTION_SECONDS,
  NoEndpointAvailableError,
  RETRY_BUDGET_WINDOW_SECONDS,
  RetryWindow,
  readRemainingShare,
  type Endpoint,
  type EndpointOutcome,
  type QuotaReport,
  type RetryBudget,
} from "../../src/sdk/index.js";

const SECOND_NS = 1_000_000_000n;
const MILLISECOND_NS = 1_000_000n;
const START_NS = 1_000n * SECOND_NS;
const BASE_EJECTION_NS = BigInt(BASE_EJECTION_SECONDS) * SECOND_NS;

function endpoint(id: string, weight = 1, region?: string, enabled = true): Endpoint {
  return EndpointSchema.parse({ id, weight, region, enabled });
}

const PAIR = [endpoint("a"), endpoint("b")];

function quota(remaining: bigint, limit: bigint): EndpointOutcome {
  return { kind: "answered", quota: { remainingRequests: remaining, limitRequests: limit } };
}

function failed(status?: number): EndpointOutcome {
  return { kind: "failed", status };
}

interface Tally {
  readonly regions?: readonly string[];
  readonly tried?: readonly string[];
  readonly nowNs?: bigint;
  readonly drawRange?: number;
}

/** The ids chosen for draw pairs `(first, second)` over every value below `drawRange`. */
function tally(
  health: EndpointHealth,
  endpoints: readonly Endpoint[],
  { regions = [], tried = [], nowNs = START_NS, drawRange = 2 }: Tally = {},
): Record<string, number> {
  const counts: Record<string, number> = {};
  for (let first = 0; first < drawRange; first += 1) {
    for (let second = 0; second < drawRange; second += 1) {
      const { id } = health.choose("fast", endpoints, {
        regions,
        tried,
        nowNs,
        draws: [BigInt(first), BigInt(second)],
      });
      counts[id] = (counts[id] ?? 0) + 1;
    }
  }
  return counts;
}

function chosenIds(counts: Record<string, number>): string[] {
  return Object.keys(counts).sort();
}

test("with no reports both draws count and the first wins ties, so weights set the share", () => {
  // Draw values 0..4 cover the total weight once: a holds 0..3 and b holds 3.
  const chosen = tally(new EndpointHealth(), [endpoint("a", 3), endpoint("b", 1)], {
    drawRange: 4,
  });

  // Ties keep the first draw, so the share is the first draw's: 3 of 4 for a.
  expect(chosen).toEqual({ a: 12, b: 4 });
});

test("the draw with more quota left wins", () => {
  const health = new EndpointHealth();
  health.report("a", quota(10n, 100n), START_NS);
  health.report("b", quota(90n, 100n), START_NS);

  // The second draw always differs from the first, so every choice compares a with b.
  expect(tally(health, PAIR)).toEqual({ b: 4 });
});

describe("the remaining share is the smaller known one and whole when none is known", () => {
  test.each<[string, QuotaReport, QuotaReport]>([
    ["no headers", {}, {}],
    [
      "the smaller of the two shares counts",
      { remainingRequests: 50n, limitRequests: 100n, remainingTokens: 10n, limitTokens: 100n },
      { remainingRequests: 1n, limitRequests: 10n },
    ],
    [
      "a zero limit is unknown",
      { remainingTokens: 30n, limitTokens: 0n, remainingRequests: 3n },
      {},
    ],
    [
      "more remaining than the limit is unknown",
      { remainingRequests: 200n, limitRequests: 100n },
      {},
    ],
  ])("%s", (_label, report, expected) => {
    const share = readRemainingShare(report);
    const expectedShare = readRemainingShare(expected);

    expect(share.isLessThan(expectedShare)).toBe(false);
    expect(expectedShare.isLessThan(share)).toBe(false);
  });
});

test("the remaining share is exact at sizes a float would round", () => {
  const limit = 1n << 60n;
  const almost = readRemainingShare({ remainingTokens: limit - 1n, limitTokens: limit });

  expect(
    almost.isLessThan(readRemainingShare({ remainingTokens: limit, limitTokens: limit })),
  ).toBe(true);
});

test("disabled, zero weight and other region endpoints are never chosen", () => {
  const endpoints = [
    endpoint("disabled", 5, undefined, false),
    endpoint("zero", 0),
    endpoint("west", 5, "us-west"),
    endpoint("east", 1, "us-east"),
    endpoint("anywhere", 1),
  ];

  const chosen = tally(new EndpointHealth(), endpoints, { regions: ["us-east"], drawRange: 4 });

  expect(chosenIds(chosen)).toEqual(["anywhere", "east"]);
});

test("a pool with nothing usable is an error", () => {
  const endpoints = [endpoint("west", 1, "us-west"), endpoint("zero", 0)];
  const choice = { regions: ["us-east"], tried: [], nowNs: START_NS, draws: [0n, 0n] as const };

  expect(() => new EndpointHealth().choose("fast", endpoints, choice)).toThrow(
    expect.objectContaining({ model: "fast" }),
  );
  expect(() => new EndpointHealth().choose("fast", [], { ...choice, regions: [] })).toThrow(
    NoEndpointAvailableError,
  );
});

test("an ejected endpoint is passed over until its time runs out and doubles on repeat", () => {
  const health = new EndpointHealth();
  const chosenAt = (nowNs: bigint): string[] => chosenIds(tally(health, PAIR, { nowNs }));

  health.report("a", failed(503), START_NS);
  expect(chosenAt(START_NS)).toEqual(["b"]);
  expect(chosenAt(START_NS + BASE_EJECTION_NS - MILLISECOND_NS)).toEqual(["b"]);
  expect(chosenAt(START_NS + BASE_EJECTION_NS)).toEqual(["a", "b"]);

  // A second failure before any answer ejects for twice as long.
  const againNs = START_NS + BASE_EJECTION_NS;
  health.report("a", failed(429), againNs);
  expect(chosenAt(againNs + BASE_EJECTION_NS)).toEqual(["b"]);
  expect(chosenAt(againNs + 2n * BASE_EJECTION_NS)).toEqual(["a", "b"]);

  // An answer ends the doubling: the next ejection is the base again.
  const recoveredNs = againNs + 2n * BASE_EJECTION_NS;
  health.report("a", quota(1n, 1n), recoveredNs);
  health.report("a", failed(), recoveredNs);
  expect(chosenAt(recoveredNs + BASE_EJECTION_NS)).toEqual(["a", "b"]);
});

test("ejection is capped", () => {
  const health = new EndpointHealth();
  for (let failure = 0; failure < 40; failure += 1) {
    health.report("a", failed(500), START_NS);
  }

  const nowNs = START_NS + BigInt(MAX_EJECTION_SECONDS) * SECOND_NS;
  expect(chosenIds(tally(health, PAIR, { nowNs }))).toEqual(["a", "b"]);
});

test("a client error other than 429 does not eject", () => {
  const health = new EndpointHealth();
  for (const status of [400, 401, 404, 499]) {
    health.report("a", failed(status), START_NS);
  }

  expect(chosenIds(tally(health, PAIR))).toEqual(["a", "b"]);
});

test("the last endpoint is never ejected out of its pool", () => {
  const health = new EndpointHealth();
  health.report("a", failed(500), START_NS);
  health.report("b", failed(500), START_NS);

  expect(chosenIds(tally(health, PAIR))).toEqual(["a", "b"]);
  const alone = health.choose("fast", [endpoint("a")], {
    regions: [],
    tried: [],
    nowNs: START_NS,
    draws: [0n, 0n],
  });
  expect(alone.id).toBe("a");
});

test("a retry goes to an endpoint it has not tried while one remains", () => {
  const health = new EndpointHealth();

  expect(chosenIds(tally(health, PAIR, { tried: ["a"] }))).toEqual(["b"]);
  expect(chosenIds(tally(health, PAIR, { tried: ["a", "b"] }))).toEqual(["a", "b"]);
});

function budget(ratio: number, minRetriesPerSecond: number): RetryBudget {
  return { ratio, min_retries_per_second: minRetriesPerSecond };
}

test("the budget allows its minimum, then its share of successes, and denies a storm", () => {
  const window = new RetryWindow(START_NS);
  // A minimum of 0.1 per second over the window allows one retry with no success at all.
  const allowance = budget(0.5, 0.1);

  expect(window.tryRetry(allowance, START_NS)).toBe(true);
  expect(window.tryRetry(allowance, START_NS)).toBe(false);
  for (let success = 0; success < 4; success += 1) {
    window.recordSuccess(START_NS);
  }
  // 1 (the minimum) + 0.5 * 4 successes = 3 retries in all, 1 of them taken.
  expect(window.tryRetry(allowance, START_NS)).toBe(true);
  expect(window.tryRetry(allowance, START_NS)).toBe(true);
  for (let retry = 0; retry < 100; retry += 1) {
    expect(window.tryRetry(allowance, START_NS)).toBe(false);
  }
});

test("the budget forgets what left the window", () => {
  const window = new RetryWindow(START_NS);
  const allowance = budget(0, 0.1);
  const windowEndNs = START_NS + BigInt(RETRY_BUDGET_WINDOW_SECONDS) * SECOND_NS;
  expect(window.tryRetry(allowance, START_NS)).toBe(true);
  expect(window.tryRetry(allowance, windowEndNs - MILLISECOND_NS)).toBe(false);

  expect(window.tryRetry(allowance, windowEndNs)).toBe(true);
});

test("the budget counts successes across the window", () => {
  const window = new RetryWindow(START_NS);
  const allowance = budget(1, 0);
  window.recordSuccess(START_NS);
  window.recordSuccess(START_NS + 5n * SECOND_NS);

  const laterNs = START_NS + 9n * SECOND_NS;
  expect(window.tryRetry(allowance, laterNs)).toBe(true);
  expect(window.tryRetry(allowance, laterNs)).toBe(true);
  expect(window.tryRetry(allowance, laterNs)).toBe(false);
});
