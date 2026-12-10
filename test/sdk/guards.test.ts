// What a call costs, and the hourly cost of each agent on the replica's own clock.

import { expect, test } from "vitest";

import {
  HOURLY_COST_WINDOW_SECONDS,
  HourlyCost,
  computeCostUsd,
  countTotalTokens,
  type ModelPrice,
} from "../../src/sdk/index.js";

const SECOND_NS = 1_000_000_000n;
const WINDOW_NS = BigInt(HOURLY_COST_WINDOW_SECONDS) * SECOND_NS;
const START_NS = 1_000n * SECOND_NS;

function price(inputUsd: number, outputUsd: number, cachedInputUsd?: number): ModelPrice {
  return {
    input_usd_per_million: inputUsd,
    output_usd_per_million: outputUsd,
    cached_input_usd_per_million: cachedInputUsd,
  };
}

test("usage is priced per million tokens with cached input apart", () => {
  const usage = {
    providerModel: "gpt-x",
    inputTokens: 1_000_000,
    outputTokens: 500_000,
    cachedInputTokens: 2_000_000,
  };

  expect(computeCostUsd(usage, price(2, 8, 0.5))).toBe(2 + 1 + 4);
  expect(computeCostUsd(usage, price(2, 8))).toBe(2 + 4 + 4);
  expect(countTotalTokens(usage)).toBe(3_500_000);
});

test("the hourly cost sums an agent's last hour and forgets what left it", () => {
  const hourly = new HourlyCost(START_NS);
  hourly.add("support-agent", 1, START_NS);
  hourly.add("support-agent", 2, START_NS + 30n * SECOND_NS);
  hourly.add("support-agent", 4, START_NS + WINDOW_NS / 2n);
  hourly.add("billing-agent", 8, START_NS);

  expect(hourly.total("support-agent", START_NS + WINDOW_NS / 2n)).toBe(7);
  expect(hourly.total("billing-agent", START_NS)).toBe(8);
  expect(hourly.total("unknown-agent", START_NS)).toBe(0);
  expect(hourly.total("support-agent", START_NS + WINDOW_NS - SECOND_NS)).toBe(7);
  expect(hourly.total("support-agent", START_NS + WINDOW_NS)).toBe(4);

  // The slot of minute 0 is reused at minute 60 and starts from nothing.
  hourly.add("support-agent", 16, START_NS + WINDOW_NS);
  expect(hourly.total("support-agent", START_NS + WINDOW_NS)).toBe(20);
  expect(hourly.total("support-agent", START_NS + 2n * WINDOW_NS)).toBe(0);
});
