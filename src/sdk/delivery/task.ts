/** The loops delivery runs in the background, and the waits they take between rounds. */

import { getRandomValues } from "node:crypto";

import { POLL_JITTER_FRACTION } from "./model.js";

const JITTER_DRAW_MAX = 2 ** 32 - 1;

/** `intervalMs` moved by a random share of at most `POLL_JITTER_FRACTION` either way. */
export function jitter(intervalMs: number): number {
  const [word = 0] = getRandomValues(new Uint32Array(1));
  const draw = word / JITTER_DRAW_MAX;
  return intervalMs * (1 + (2 * draw - 1) * POLL_JITTER_FRACTION);
}

/**
 * Wait `delayMs`, or less when `signal` aborts first; whether it aborted. The timer does not keep
 * the process alive on its own.
 */
export function waitUnlessAborted(delayMs: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) {
    return Promise.resolve(true);
  }
  return new Promise((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve(true);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(false);
    }, delayMs);
    timer.unref();
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * A loop delivery runs until `stop` is called. The loop gets an `AbortSignal` that `stop`
 * aborts, and ends once it sees it.
 */
export class BackgroundTask {
  readonly #controller = new AbortController();
  readonly #done: Promise<void>;
  #isRunning = true;

  /** Start `run` now. */
  constructor(run: (signal: AbortSignal) => Promise<void>) {
    this.#done = run(this.#controller.signal).finally(() => {
      this.#isRunning = false;
    });
    // A failure is reported by `stop`; until then it is not an unhandled rejection.
    this.#done.catch(() => undefined);
  }

  /** Whether the loop still runs. */
  get isRunning(): boolean {
    return this.#isRunning;
  }

  /**
   * Ask the loop to end, and resolve once it has. A request in flight is ended at once where it
   * can be, as the kill stream's connection is; otherwise it is awaited.
   *
   * @throws Error the error the loop failed with, if it failed.
   */
  async stop(): Promise<void> {
    this.#controller.abort();
    await this.#done;
  }

  /** `stop`, for `await using`. */
  async [Symbol.asyncDispose](): Promise<void> {
    await this.stop();
  }
}
