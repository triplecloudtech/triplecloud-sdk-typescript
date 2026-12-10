// The replica's token buckets on their own clock: refusing, refilling, settling and resizing.

import { expect, test } from "vitest";

import { RateBuckets, type CapacityGrant, type RateLimit } from "../../src/sdk/index.js";

const SECOND_NS = 1_000_000_000n;
const MINUTE_NS = 60n * SECOND_NS;
const START_NS = 1_000n * SECOND_NS;
const MAX_U64 = (1n << 64n) - 1n;

function limit(tokensPerMinute?: number, requestsPerMinute?: number): RateLimit {
  return { tokens_per_minute: tokensPerMinute, requests_per_minute: requestsPerMinute };
}

function grant(estimatedTokens: bigint): CapacityGrant {
  return { model: "fast", priority: "interactive", estimatedTokens };
}

function tokensRefused(waitNs: bigint | undefined): unknown {
  return { limit: "tokens_per_minute", waitNs };
}

function requestsRefused(waitNs: bigint | undefined): unknown {
  return { limit: "requests_per_minute", waitNs };
}

test("a bucket refuses when empty and refills with time", () => {
  const buckets = new RateBuckets();
  const tokens = limit(600);

  expect(buckets.take("fast", "interactive", tokens, 500n, START_NS)).toBeUndefined();
  // 100 left; 200 more need 100 more, which 600 per minute refill in 10 seconds.
  expect(buckets.take("fast", "interactive", tokens, 200n, START_NS)).toEqual(
    tokensRefused(10n * SECOND_NS),
  );
  const almostNs = START_NS + 10n * SECOND_NS - 1n;
  expect(buckets.take("fast", "interactive", tokens, 200n, almostNs)).toBeDefined();
  expect(
    buckets.take("fast", "interactive", tokens, 200n, START_NS + 10n * SECOND_NS),
  ).toBeUndefined();
});

test("a full bucket holds no more than its limit", () => {
  const buckets = new RateBuckets();
  const tokens = limit(100);
  const laterNs = START_NS + 10n * MINUTE_NS;

  expect(buckets.take("fast", "interactive", tokens, 100n, laterNs)).toBeUndefined();
  expect(buckets.take("fast", "interactive", tokens, 1n, laterNs)).toBeDefined();
});

test("a call larger than the limit never fits", () => {
  const buckets = new RateBuckets();

  expect(buckets.take("fast", "interactive", limit(100), 101n, START_NS)).toEqual(
    tokensRefused(undefined),
  );
  expect(buckets.take("fast", "batch", limit(undefined, 0), 0n, START_NS)).toEqual(
    requestsRefused(undefined),
  );
});

test("requests are limited apart from tokens and a refusal takes nothing", () => {
  const buckets = new RateBuckets();
  const both = limit(1_000, 2);

  expect(buckets.take("fast", "interactive", both, 1n, START_NS)).toBeUndefined();
  expect(buckets.take("fast", "interactive", both, 1n, START_NS)).toBeUndefined();
  // The request bucket is empty for 30 seconds; the token bucket still holds 998.
  expect(buckets.take("fast", "interactive", both, 998n, START_NS)).toEqual(
    requestsRefused(30n * SECOND_NS),
  );
  expect(
    buckets.take("fast", "interactive", both, 998n, START_NS + 30n * SECOND_NS),
  ).toBeUndefined();
});

test("a call both limits refuse is told the longer wait", () => {
  const buckets = new RateBuckets();
  const both = limit(60, 2);
  expect(buckets.take("fast", "interactive", both, 30n, START_NS)).toBeUndefined();
  expect(buckets.take("fast", "interactive", both, 30n, START_NS)).toBeUndefined();

  // Both buckets are empty; a request refills in 30 seconds, a token in one.
  expect(buckets.take("fast", "interactive", both, 1n, START_NS)).toEqual(
    requestsRefused(MINUTE_NS / 2n),
  );
  expect(buckets.take("fast", "interactive", both, 60n, START_NS)).toEqual(
    tokensRefused(MINUTE_NS),
  );
  expect(buckets.take("fast", "interactive", both, 61n, START_NS)).toEqual(
    tokensRefused(undefined),
  );
});

test("classes are apart and a class without a limit allows everything", () => {
  const buckets = new RateBuckets();
  const tokens = limit(10);

  expect(buckets.take("fast", "interactive", tokens, 10n, START_NS)).toBeUndefined();
  expect(buckets.take("fast", "batch", tokens, 10n, START_NS)).toBeUndefined();
  expect(buckets.take("slow", "interactive", tokens, 10n, START_NS)).toBeUndefined();
  expect(buckets.take("fast", "interactive", undefined, MAX_U64, START_NS)).toBeUndefined();
  expect(buckets.take("fast", "interactive", limit(), MAX_U64, START_NS)).toBeUndefined();
});

test("settling returns what a call did not use and takes what it used past its estimate", () => {
  const buckets = new RateBuckets();
  const tokens = limit(600);

  expect(buckets.take("fast", "interactive", tokens, 600n, START_NS)).toBeUndefined();
  buckets.settle(grant(600n), 100n, START_NS);
  expect(buckets.take("fast", "interactive", tokens, 500n, START_NS)).toBeUndefined();
  expect(buckets.take("fast", "interactive", tokens, 1n, START_NS)).toBeDefined();

  // A call that used 600 more than it took leaves a debt of 600: a minute to wait out.
  buckets.settle(grant(0n), 600n, START_NS);
  expect(buckets.take("fast", "interactive", tokens, 1n, START_NS)).toEqual(
    tokensRefused(MINUTE_NS + 100_000_000n),
  );
});

test("settling never fills past the limit", () => {
  const buckets = new RateBuckets();
  const tokens = limit(100);

  expect(buckets.take("fast", "interactive", tokens, 10n, START_NS)).toBeUndefined();
  buckets.settle(grant(1_000n), 0n, START_NS);
  expect(buckets.take("fast", "interactive", tokens, 100n, START_NS)).toBeUndefined();
  expect(buckets.take("fast", "interactive", tokens, 1n, START_NS)).toBeDefined();
});

test("a smaller limit cuts the bucket and a larger one refills it", () => {
  const buckets = new RateBuckets();

  expect(buckets.take("fast", "interactive", limit(1_000), 0n, START_NS)).toBeUndefined();
  const small = limit(100);
  expect(buckets.take("fast", "interactive", small, 101n, START_NS)).toEqual(
    tokensRefused(undefined),
  );
  expect(buckets.take("fast", "interactive", small, 100n, START_NS)).toBeUndefined();

  // Grown to 6,000 per minute, the empty bucket gains 100 a second.
  expect(buckets.take("fast", "interactive", limit(6_000), 100n, START_NS)).toEqual(
    tokensRefused(SECOND_NS),
  );
});
