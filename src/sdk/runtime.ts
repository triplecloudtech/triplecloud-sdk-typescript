/**
 * The runtime of one replica: the delivery of its environment's bundles, the session ticket key,
 * and the trace scopes open in the process.
 */

import { randomBytes } from "node:crypto";

import { TICKET_KEY_MIN_LENGTH_BYTES, TicketKey } from "../evaluator/index.js";
import type { BundleDelivery } from "./delivery/index.js";
import { HourlyCost } from "./guards.js";
import { RateBuckets } from "./limits.js";
import { SDK_PARAMETERS } from "./parameters.js";
import { EndpointHealth, RetryWindow } from "./pool.js";
import { emitEvaluation, type EvaluationLogger, type EvaluationResult } from "./telemetry/index.js";
import { TraceScope, TraceState, type ReplicaState, type TraceIdentity } from "./trace.js";

/** How a runtime runs, past the delivery it is given. */
export interface RuntimeOptions {
  /**
   * Sign and verify session tickets with this key; without one, a key is drawn at random when the
   * runtime starts. Every replica that serves one session MUST share it: a replica with another
   * key rejects the session's ticket and evaluates the session afresh. The control plane never
   * sees the key.
   */
  readonly ticketKey?: Uint8Array | undefined;
  /**
   * Emit evaluation results through this logger of the customer's OpenTelemetry logger provider.
   * Without one, `Runtime.recordEvaluation` records nothing.
   */
  readonly evaluationLogger?: EvaluationLogger | undefined;
}

/** The SDK runtime of one replica; every trace scope shares the held bundle. */
export class Runtime {
  readonly #replica: ReplicaState;
  readonly #traceByKey = new Map<string, TraceState>();

  /**
   * A runtime serving the bundles `delivery` holds.
   *
   * @throws TicketKeyError the ticket key is shorter than `TICKET_KEY_MIN_LENGTH_BYTES`.
   */
  constructor(delivery: BundleDelivery, options: RuntimeOptions = {}) {
    const startedAtNs = process.hrtime.bigint();
    this.#replica = {
      delivery,
      ticketKey: new TicketKey(options.ticketKey ?? randomBytes(TICKET_KEY_MIN_LENGTH_BYTES)),
      evaluationLogger: options.evaluationLogger,
      sdkParameters: SDK_PARAMETERS,
      endpointHealth: new EndpointHealth(),
      retryWindow: new RetryWindow(startedAtNs),
      rateBuckets: new RateBuckets(),
      hourlyCost: new HourlyCost(startedAtNs),
    };
  }

  /** The delivery the runtime serves from. */
  get delivery(): BundleDelivery {
    return this.#replica.delivery;
  }

  /**
   * Emit `evaluation` as a `gen_ai.evaluation.result` log record tied to the active context. Does
   * nothing without `RuntimeOptions.evaluationLogger`. The SDK only emits; M6 reads.
   */
  recordEvaluation(evaluation: EvaluationResult): void {
    const logger = this.#replica.evaluationLogger;
    if (logger !== undefined) {
      emitEvaluation(logger, evaluation);
    }
  }

  /**
   * A scope of the trace `identity` names: of the trace open in this process, or of a new one that
   * pins the bundle held now. The trace ends once every scope of it is released.
   *
   * Only the trace's opener sets its session, end user, org and ticket: a caller that joins an
   * open trace continues the session the trace already has, whatever its `identity` says.
   */
  joinTrace(identity: TraceIdentity): TraceScope {
    const key = identity.traceId.toString();
    let state = this.#traceByKey.get(key);
    if (state === undefined) {
      state = new TraceState(this.#replica, identity);
      this.#traceByKey.set(key, state);
    }
    const joined = state;
    joined.holders += 1;
    return new TraceScope(joined, () => {
      joined.holders -= 1;
      if (joined.holders === 0 && this.#traceByKey.get(key) === joined) {
        this.#traceByKey.delete(key);
      }
    });
  }

  /** How many traces are open in the process. */
  get openTraceCount(): number {
    return this.#traceByKey.size;
  }
}
