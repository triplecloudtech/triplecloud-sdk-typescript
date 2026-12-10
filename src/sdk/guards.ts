/**
 * Run guards, from `tc.guards`, and the cost they count.
 *
 * The guards are the steps of a trace, the retries of one call, the cost of a trace, and the cost
 * of one agent on the replica over the last hour. A tripped guard refuses the next call, or retry,
 * with an error naming it.
 *
 * Cost comes from the usage a call reports and `tc.prices`; a model with no price costs nothing.
 */

import type { ModelPrice } from "./parameters.js";

/** How far back the hourly cost of an agent reaches. */
export const HOURLY_COST_WINDOW_SECONDS = 3600;
// The hourly cost is kept per minute: a call's cost leaves the window within a minute of the hour
// passing.
const HOURLY_COST_SLOT_NS = 60_000_000_000n;
const HOURLY_COST_SLOTS = HOURLY_COST_WINDOW_SECONDS / 60;
const TOKENS_PER_MILLION = 1_000_000;

/**
 * A run guard of `tc.guards`, by its name there, which is also the value of `tc.guard.tripped`:
 * LLM calls per trace, retries of one call, the cost of one trace, and the cost of one agent on
 * the replica over the last hour.
 */
export type Guard =
  "max_steps" | "max_retries_per_call" | "max_run_cost_usd" | "max_hourly_cost_usd";

/**
 * The token usage a provider reported for one call. `inputTokens` counts the input tokens not read
 * from the provider's cache; those that were are `cachedInputTokens`. `providerModel` is the model
 * the provider names, the key of `tc.prices`.
 */
export interface Usage {
  readonly providerModel: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedInputTokens?: number | undefined;
}

/** Every token of `usage`, cached or not, as its token bucket counts them. */
export function countTotalTokens(usage: Usage): number {
  return usage.inputTokens + (usage.cachedInputTokens ?? 0) + usage.outputTokens;
}

/**
 * The cost of `usage` at `price`, in US dollars. Cached input tokens cost as input when the price
 * sets no price of their own.
 */
export function computeCostUsd(usage: Usage, price: ModelPrice): number {
  const cachedPrice = price.cached_input_usd_per_million ?? price.input_usd_per_million;
  return (
    (usage.inputTokens * price.input_usd_per_million +
      ((usage.cachedInputTokens ?? 0) * cachedPrice +
        usage.outputTokens * price.output_usd_per_million)) /
    TOKENS_PER_MILLION
  );
}

interface CostSlot {
  minute: bigint;
  costUsd: number;
}

/**
 * The cost of each agent on the replica over the last `HOURLY_COST_WINDOW_SECONDS`, kept per
 * minute. Instants are readings of a monotonic clock in nanoseconds.
 */
export class HourlyCost {
  readonly #startedAtNs: bigint;
  // Config name, then one slot per minute of the window. A slot whose minute left the window
  // counts nothing.
  readonly #slotsByConfig = new Map<string, CostSlot[]>();

  /** Counts minutes from `startedAtNs`. */
  constructor(startedAtNs: bigint) {
    this.#startedAtNs = startedAtNs;
  }

  /** Count `costUsd` against `config` at `nowNs`. */
  add(config: string, costUsd: number, nowNs: bigint): void {
    const minute = this.#minuteOf(nowNs);
    let slots = this.#slotsByConfig.get(config);
    if (slots === undefined) {
      slots = Array.from({ length: HOURLY_COST_SLOTS }, () => ({ minute: 0n, costUsd: 0 }));
      this.#slotsByConfig.set(config, slots);
    }
    const slot = slots[Number(minute % BigInt(HOURLY_COST_SLOTS))];
    if (slot === undefined) {
      return;
    }
    slot.costUsd = slot.minute === minute ? slot.costUsd + costUsd : costUsd;
    slot.minute = minute;
  }

  /** The cost of `config` over the window that ends at `nowNs`. */
  total(config: string, nowNs: bigint): number {
    const minute = this.#minuteOf(nowNs);
    const oldestKept = minute - BigInt(HOURLY_COST_SLOTS - 1);
    let total = 0;
    for (const slot of this.#slotsByConfig.get(config) ?? []) {
      if (slot.minute >= oldestKept && slot.minute <= minute) {
        total += slot.costUsd;
      }
    }
    return total;
  }

  #minuteOf(nowNs: bigint): bigint {
    const elapsedNs = nowNs - this.#startedAtNs;
    return (elapsedNs > 0n ? elapsedNs : 0n) / HOURLY_COST_SLOT_NS;
  }
}
