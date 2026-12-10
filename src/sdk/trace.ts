/**
 * Trace scopes: one snapshot per trace, the call sequence, the session ticket and its travel in
 * W3C Baggage.
 *
 * A trace pins the bundle held when its scope opens; every LLM call of the trace is evaluated
 * against it, so a new bundle reaches new traces only. A critical kill is the one exception: a
 * trace in flight takes the bundle held after the kill at its next call, and is killed from then
 * on.
 *
 * Unit ids are canonical here, as M2 hashes them as given: the trace id is the OpenTelemetry trace
 * id as `TraceId` writes it, and the call sequence counts the trace's calls from 0 in the order
 * they begin. `test-vectors/runtime/units.json` pins both.
 */

import { randomBytes } from "node:crypto";

import { context as otelContext, propagation, type Context } from "@opentelemetry/api";

import {
  isStudyParameter,
  RequestContext,
  type StudyDecision,
  type TicketKey,
} from "../evaluator/index.js";
import type { BundleDelivery, HeldBundle } from "./delivery/index.js";
import { computeCostUsd, type Guard, type HourlyCost, type Usage } from "./guards.js";
import { RateLimitedError, type CapacityGrant, type RateBuckets } from "./limits.js";
import {
  decideTool,
  type Guards,
  type Parameter,
  type ParameterValue,
  type SdkParameters,
  type ServedConfig,
  type ToolDecision,
  type ValueSource,
} from "./parameters.js";
import type { EndpointHealth, EndpointOutcome, RetryWindow } from "./pool.js";
import {
  DEFAULTED_PARAMETER_EVENT,
  EXPOSURE_EVENT,
  PROVIDER_NAME,
  addSpanEvent,
  attributes,
  computeExposureContextId,
  setSpanAttributes,
  type EvaluationLogger,
} from "./telemetry/index.js";

/** The W3C Baggage key the session ticket travels under. */
export const TICKET_BAGGAGE_KEY = "tc.v";
/**
 * The longest ticket written to Baggage, in bytes: half of the 8,192 bytes W3C Baggage allows in
 * all, so the customer's own entries keep room.
 */
export const MAX_BAGGAGE_TICKET_BYTES = 4096;

// The room W3C Baggage allows: list members, and bytes of their keys and values together.
const MAX_BAGGAGE_ENTRIES = 64;
const MAX_BAGGAGE_BYTES = 8192;
const TRACE_ID_BYTES = 16;
const TRACE_ID_HEX = /^[0-9a-fA-F]{32}$/;
const MAX_CALL_SEQUENCE = 2 ** 32 - 1;
// A span attribute holds a JavaScript number; a serial past what one holds exactly is written at
// the largest it does.
const MAX_SERIAL_ATTRIBUTE = BigInt(Number.MAX_SAFE_INTEGER);
const DRAW_BYTES = 8;

/** Why a trace id was refused. */
export class TraceIdError extends Error {
  override readonly name: string = "TraceIdError";
}

/** The text is not 32 hexadecimal characters, or the bytes are not 16. */
export class MalformedTraceIdError extends TraceIdError {
  override readonly name: string = "MalformedTraceIdError";
}

/** Every byte is zero: OpenTelemetry's invalid trace id. */
export class InvalidTraceIdError extends TraceIdError {
  override readonly name: string = "InvalidTraceIdError";
}

/**
 * The id of a trace: the 16 bytes of an OpenTelemetry trace id, never all zero. As a unit id it is
 * written, by `toString`, as 32 lowercase hexadecimal characters. Immutable.
 */
export class TraceId {
  readonly #hex: string;

  private constructor(bytes: Uint8Array) {
    if (bytes.length !== TRACE_ID_BYTES) {
      throw new MalformedTraceIdError();
    }
    if (bytes.every((byte) => byte === 0)) {
      throw new InvalidTraceIdError();
    }
    this.#hex = Buffer.from(bytes).toString("hex");
  }

  /**
   * The trace id of `bytes`.
   *
   * @throws TraceIdError not 16 bytes, or all zero.
   */
  static fromBytes(bytes: Uint8Array): TraceId {
    return new TraceId(bytes);
  }

  /**
   * The trace id written as hexadecimal text, in either case, as an OpenTelemetry span context
   * holds it.
   *
   * @throws TraceIdError the text is not 32 hexadecimal characters, or names the all-zero id.
   */
  static fromHex(text: string): TraceId {
    if (!TRACE_ID_HEX.test(text)) {
      throw new MalformedTraceIdError();
    }
    return new TraceId(Buffer.from(text, "hex"));
  }

  /** The 16 bytes. */
  get bytes(): Uint8Array {
    return Buffer.from(this.#hex, "hex");
  }

  /** Whether `other` names the same trace. */
  equals(other: TraceId): boolean {
    return this.#hex === other.#hex;
  }

  /** The canonical unit id: 32 lowercase hexadecimal characters. */
  toString(): string {
    return this.#hex;
  }
}

/** What opens a trace scope; see `TraceIdentity`. */
export interface TraceIdentityFields {
  readonly traceId: TraceId;
  /** The session the trace belongs to. */
  readonly sessionId?: string | undefined;
  /** The end user the trace serves. */
  readonly endUserId?: string | undefined;
  /** The organization of the end user. */
  readonly endUserOrgId?: string | undefined;
  /** The session ticket the caller stored after the session's last call. */
  readonly ticket?: string | undefined;
}

/**
 * What opens a trace scope: the trace, and what the caller knows of the session and end user. The
 * ids are used exactly as given. Immutable.
 */
export class TraceIdentity {
  readonly traceId: TraceId;
  readonly sessionId: string | undefined;
  readonly endUserId: string | undefined;
  readonly endUserOrgId: string | undefined;
  readonly ticket: string | undefined;

  constructor(fields: TraceIdentityFields) {
    this.traceId = fields.traceId;
    this.sessionId = fields.sessionId;
    this.endUserId = fields.endUserId;
    this.endUserOrgId = fields.endUserOrgId;
    this.ticket = fields.ticket;
  }

  /**
   * The identity with the session ticket `context` (the active context by default) carries in
   * Baggage under `TICKET_BAGGAGE_KEY`, unless the caller already set one: a sub-agent continues
   * the arms of the agent that called it.
   */
  withTicketFromBaggage(context: Context = otelContext.active()): TraceIdentity {
    if (this.ticket !== undefined) {
      return this;
    }
    const ticket = propagation.getBaggage(context)?.getEntry(TICKET_BAGGAGE_KEY)?.value;
    if (ticket === undefined) {
      return this;
    }
    return new TraceIdentity({
      traceId: this.traceId,
      sessionId: this.sessionId,
      endUserId: this.endUserId,
      endUserOrgId: this.endUserOrgId,
      ticket,
    });
  }
}

/**
 * Where a ticket written to Baggage went.
 *
 * - `propagated`: the ticket is in the context's Baggage.
 * - `no_ticket`: the session holds no ticket; the context is as it was.
 * - `too_large`: the ticket is longer than `MAX_BAGGAGE_TICKET_BYTES`, or the context's Baggage
 *   has no room left for it; the context is as it was, and a sub-agent starts the session afresh.
 */
export type TicketPropagation = "propagated" | "no_ticket" | "too_large";

/** A context for a sub-agent's calls, and where the ticket went. */
export interface TicketHandoff {
  readonly context: Context;
  readonly propagation: TicketPropagation;
}

/** Why a call was refused before it began. */
export class CallRefusedError extends Error {
  override readonly name: string = "CallRefusedError";
}

/** The trace began every call sequence number there is. */
export class SequenceExhaustedError extends CallRefusedError {
  override readonly name: string = "SequenceExhaustedError";
}

/**
 * A run guard of `tc.guards` tripped: the trace took its steps or spent its cost, or the agent
 * spent its hourly cost.
 */
export class GuardTrippedError extends CallRefusedError {
  override readonly name: string = "GuardTrippedError";
  /** The guard that tripped. */
  readonly guard: Guard;

  constructor(guard: Guard) {
    super(`the ${guard} run guard tripped`);
    this.guard = guard;
  }
}

/** Why a retry was refused. */
export class RetryDeniedError extends Error {
  override readonly name: string = "RetryDeniedError";
}

/** The replica's retry budget is spent: return the error at once. */
export class RetryBudgetSpentError extends RetryDeniedError {
  override readonly name: string = "RetryBudgetSpentError";
}

/** The call took the retries `max_retries_per_call` allows. */
export class RetryGuardTrippedError extends RetryDeniedError {
  override readonly name: string = "RetryGuardTrippedError";
  /** The guard that tripped. */
  readonly guard: Guard;

  constructor(guard: Guard) {
    super(`the ${guard} run guard tripped`);
    this.guard = guard;
  }
}

/**
 * What every trace scope of a runtime shares: the delivery, the ticket key, the SDK's own
 * parameters, and the replica's health, retry, rate and cost bookkeeping.
 */
export interface ReplicaState {
  readonly delivery: BundleDelivery;
  readonly ticketKey: TicketKey;
  readonly evaluationLogger: EvaluationLogger | undefined;
  readonly sdkParameters: SdkParameters;
  readonly endpointHealth: EndpointHealth;
  readonly retryWindow: RetryWindow;
  readonly rateBuckets: RateBuckets;
  readonly hourlyCost: HourlyCost;
}

function readMonotonicNs(): bigint {
  return process.hrtime.bigint();
}

function readVersionId(served: ServedConfig | undefined): string | undefined {
  return served === undefined || served.kind === "not_in_bundle" ? undefined : served.versionId;
}

function readSerialAttribute(held: HeldBundle): number {
  return Number(held.serial < MAX_SERIAL_ATTRIBUTE ? held.serial : MAX_SERIAL_ATTRIBUTE);
}

function countUtf8Bytes(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

/** The value of `record` under its own key `key`, never one it inherits. */
function readOwnEntry<T>(record: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

/** Whether the context's Baggage takes the ticket within the room W3C Baggage allows. */
function hasBaggageRoom(context: Context, ticket: string): boolean {
  const entries = propagation.getBaggage(context)?.getAllEntries() ?? [];
  let contentBytes = 0;
  let previousBytes: number | undefined;
  for (const [key, entry] of entries) {
    const entryBytes = countUtf8Bytes(key) + countUtf8Bytes(entry.value);
    contentBytes += entryBytes;
    if (key === TICKET_BAGGAGE_KEY) {
      previousBytes = entryBytes;
    }
  }
  const ticketBytes = countUtf8Bytes(TICKET_BAGGAGE_KEY) + countUtf8Bytes(ticket);
  if (previousBytes !== undefined) {
    return contentBytes - previousBytes + ticketBytes <= MAX_BAGGAGE_BYTES;
  }
  return entries.length < MAX_BAGGAGE_ENTRIES && contentBytes + ticketBytes <= MAX_BAGGAGE_BYTES;
}

/** What a trace holds between its calls, shared by every scope that joined it. */
export class TraceState {
  readonly replica: ReplicaState;
  readonly identity: TraceIdentity;
  /** The bundle the trace is evaluated against; `undefined` in safe mode. */
  held: HeldBundle | undefined;
  ticket: string | undefined;
  isKilled = false;
  costUsd = 0;
  /** How many scopes hold the trace open. */
  holders = 0;
  /** The runtime's last critical kill as the trace last saw it. */
  #seenCriticalKill: bigint | undefined;
  #nextCallSequence = 0;
  /**
   * The (config, study, call) the trace has recorded an exposure for. The call sequence is set
   * only for a request-unit study, whose every call is a unit of its own.
   */
  readonly #exposed = new Set<string>();

  constructor(replica: ReplicaState, identity: TraceIdentity) {
    this.replica = replica;
    this.identity = identity;
    const delivery = replica.delivery;
    // The kill marker first: a bundle read after it is at least as new as the kill's.
    this.#seenCriticalKill = delivery.lastCriticalKill;
    this.held = delivery.held;
    this.ticket = identity.ticket;
  }

  /** See `TraceScope.beginCall`. */
  beginCall(config: string): CallDecision {
    const guards = this.replica.sdkParameters.guards;
    const callSequence = this.#nextCallSequence;
    if (callSequence >= MAX_CALL_SEQUENCE) {
      throw new SequenceExhaustedError();
    }
    this.#takeCriticalKill();
    let served: ServedConfig | undefined;
    let isTicketRejected = false;
    let issuedTicket: string | undefined;
    if (this.held !== undefined) {
      const decision = this.held.snapshot.evaluate([config], this.requestContext(callSequence), {
        key: this.replica.ticketKey,
        ticket: this.ticket,
      });
      served = decision.configs[0]?.outcome;
      isTicketRejected = decision.isTicketRejected;
      issuedTicket = decision.ticket;
    }
    const call = new CallDecision(this, {
      config,
      callSequence,
      held: this.held,
      served,
      isKilled: this.isKilled,
      isTicketRejected,
    });
    const guardValue = guards.read(served);
    const tripped = this.#findTrippedGuard(call, guardValue.value);
    if (tripped !== undefined) {
      setSpanAttributes({ [attributes.GUARD_TRIPPED]: tripped });
      throw new GuardTrippedError(tripped);
    }
    this.#nextCallSequence = callSequence + 1;
    if (issuedTicket !== undefined) {
      this.ticket = issuedTicket;
    }
    // The exposure of a study that sets the guards, once the call is sure to begin. A defaulted
    // guard is not recorded as defaulted: every call reads it, so the event would only repeat
    // what the call's own reads record.
    call.exposeStudiesOf(guards.name);
    return call;
  }

  /**
   * The first guard of `guards` that refuses `call`: the trace's steps and cost, then the agent's
   * hourly cost.
   */
  #findTrippedGuard(call: CallDecision, guards: Guards): Guard | undefined {
    if (guards.max_steps !== undefined && call.callSequence >= guards.max_steps) {
      return "max_steps";
    }
    if (guards.max_run_cost_usd !== undefined && this.costUsd >= guards.max_run_cost_usd) {
      return "max_run_cost_usd";
    }
    if (guards.max_hourly_cost_usd !== undefined) {
      const hourlyCost = this.replica.hourlyCost.total(call.config, readMonotonicNs());
      if (hourlyCost >= guards.max_hourly_cost_usd) {
        return "max_hourly_cost_usd";
      }
    }
    return undefined;
  }

  /**
   * After a critical kill the trace has not seen, hold the bundle held now and mark the trace
   * killed.
   */
  #takeCriticalKill(): void {
    const delivery = this.replica.delivery;
    const criticalKill = delivery.lastCriticalKill;
    if (criticalKill !== this.#seenCriticalKill) {
      this.#seenCriticalKill = criticalKill;
      this.held = delivery.held;
      this.isKilled = true;
    }
  }

  /**
   * Record the exposure of `study` of `call`'s config unless the trace already has, or, for a
   * request-unit study, unless this call already has. The hashed unit is left out when the call
   * does not know the unit's id: a ticket can keep a unit the call was not given.
   */
  expose(call: CallDecision, study: StudyDecision): void {
    const held = call.bundle;
    if (study.arm === undefined || study.unit === undefined || held === undefined) {
      return;
    }
    const callSequence = study.unit === "llm_request" ? call.callSequence : null;
    const key = JSON.stringify([call.config, study.study.name, callSequence]);
    if (this.#exposed.has(key)) {
      return;
    }
    this.#exposed.add(key);
    const event: Record<string, string | number> = {
      [attributes.FEATURE_FLAG_KEY]: `${call.config}/${study.study.name}`,
      [attributes.FEATURE_FLAG_VARIANT]: study.arm.name,
      [attributes.FEATURE_FLAG_PROVIDER]: PROVIDER_NAME,
      [attributes.UNIT]: study.unit,
      [attributes.BUNDLE_SERIAL]: readSerialAttribute(held),
      [attributes.STUDY_REASON]: study.reason,
    };
    const versionId = readVersionId(call.served);
    if (versionId !== undefined) {
      event[attributes.FEATURE_FLAG_VERSION] = versionId;
    }
    const unitId = this.requestContext(call.callSequence).unitId(study.unit);
    if (unitId !== undefined) {
      event[attributes.FEATURE_FLAG_CONTEXT_ID] = computeExposureContextId(
        held.snapshot.workspaceId,
        study.unit,
        unitId,
      );
    }
    addSpanEvent(EXPOSURE_EVENT, event);
  }

  requestContext(callSequence: number): RequestContext {
    const identity = this.identity;
    return new RequestContext({
      endUserId: identity.endUserId,
      endUserOrgId: identity.endUserOrgId,
      sessionId: identity.sessionId,
      traceId: identity.traceId.toString(),
      callSequence,
    });
  }
}

/**
 * The scope of one trace in this process, as one holder of it sees it. Get one from
 * `Runtime.joinTrace`; every scope of a trace shares its state, and the trace ends in the process
 * once every scope of it is released.
 */
export class TraceScope implements Disposable {
  readonly #state: TraceState;
  readonly #onRelease: () => void;
  #isReleased = false;

  /** Use `Runtime.joinTrace`. */
  constructor(state: TraceState, onRelease: () => void) {
    this.#state = state;
    this.#onRelease = onRelease;
  }

  /** The trace. */
  get traceId(): TraceId {
    return this.#state.identity.traceId;
  }

  /**
   * The session ticket for the caller to store after the call: the one the trace started from
   * until a call issues another. `undefined` until the session holds one.
   */
  get ticket(): string | undefined {
    return this.#state.ticket;
  }

  /** Whether a critical kill reached the trace while it was in flight. */
  get isKilled(): boolean {
    return this.#state.isKilled;
  }

  /** The serial of the bundle the trace is evaluated against; `undefined` in safe mode. */
  get serial(): bigint | undefined {
    return this.#state.held?.serial;
  }

  /**
   * Begin an LLM call of the trace: take its call sequence number and evaluate `config`, the
   * config of the agent making the call, against the trace's bundle. A ticket the call issues
   * replaces the trace's.
   *
   * Calls of one trace begin one at a time, so their numbers follow the order they begin in and
   * each reads the ticket the previous one left. A refused call takes no number and leaves the
   * ticket as it was.
   *
   * @throws CallRefusedError the call may not begin. A tripped guard is stamped on the active span
   *   as `tc.guard.tripped`.
   */
  beginCall(config: string): CallDecision {
    return this.#state.beginCall(config);
  }

  /**
   * `context` (the active context by default) with the session ticket in its Baggage under
   * `TICKET_BAGGAGE_KEY`, for the calls the trace makes to sub-agents. A ticket that does not fit
   * is recorded on the active span as `tc.ticket.propagated = false`.
   */
  contextWithTicket(context: Context = otelContext.active()): TicketHandoff {
    const ticket = this.#state.ticket;
    if (ticket === undefined) {
      return { context, propagation: "no_ticket" };
    }
    if (countUtf8Bytes(ticket) > MAX_BAGGAGE_TICKET_BYTES || !hasBaggageRoom(context, ticket)) {
      setSpanAttributes({ [attributes.TICKET_PROPAGATED]: false });
      return { context, propagation: "too_large" };
    }
    const baggage = propagation.getBaggage(context) ?? propagation.createBaggage();
    return {
      context: propagation.setBaggage(
        context,
        baggage.setEntry(TICKET_BAGGAGE_KEY, { value: ticket }),
      ),
      propagation: "propagated",
    };
  }

  /** Let go of the trace; a second release of the same scope does nothing. */
  release(): void {
    if (!this.#isReleased) {
      this.#isReleased = true;
      this.#onRelease();
    }
  }

  /** `release`, for `using`. */
  [Symbol.dispose](): void {
    this.release();
  }
}

/** What `TraceState.beginCall` decided, field by field. */
interface CallFields {
  readonly config: string;
  readonly callSequence: number;
  readonly held: HeldBundle | undefined;
  readonly served: ServedConfig | undefined;
  readonly isKilled: boolean;
  readonly isTicketRejected: boolean;
}

/**
 * What one LLM call of a trace is served from the config of the agent making it. The retries it
 * counts are the call's own.
 */
export class CallDecision {
  readonly #trace: TraceState;
  /** The config the call was evaluated for. */
  readonly config: string;
  /** The call's place in its trace, from 0. */
  readonly callSequence: number;
  /** The bundle the call was evaluated against; `undefined` in safe mode. */
  readonly bundle: HeldBundle | undefined;
  /** What the call is served for its config; `undefined` in safe mode. */
  readonly served: ServedConfig | undefined;
  /** Whether the call's trace was reached by a critical kill. */
  readonly isKilled: boolean;
  /**
   * Whether the session ticket the call was given was ignored: it was signed with another key, or
   * belongs to another workspace, environment or session.
   */
  readonly isTicketRejected: boolean;
  #retries = 0;

  /** Use `TraceScope.beginCall`. */
  constructor(trace: TraceState, fields: CallFields) {
    this.#trace = trace;
    this.config = fields.config;
    this.callSequence = fields.callSequence;
    this.bundle = fields.held;
    this.served = fields.served;
    this.isKilled = fields.isKilled;
    this.isTicketRejected = fields.isTicketRejected;
  }

  /** Whether the call is served code defaults because no bundle was ever held. */
  get isSafeMode(): boolean {
    return this.bundle === undefined;
  }

  get #replica(): ReplicaState {
    return this.#trace.replica;
  }

  /**
   * The value of `parameter` for this call; in safe mode the default for `no_decision`.
   *
   * Reading a parameter that any arm of a study overrides, from a call in an arm of it, records
   * the exposure of the call's arm on the active span: once per trace, or once per call for a
   * request-unit study. A default served because the bundle does not hold the
   * config, its document is refused, or the override does not read into the declared type is
   * recorded on the active span as a `tc.parameter.defaulted` event with the reason.
   */
  read<T>(parameter: Parameter<T>): ParameterValue<T> {
    const value = parameter.read(this.served);
    this.recordRead(parameter.name, value.source);
    return value;
  }

  /** Record what reading `parameter` served, as `read` describes. */
  recordRead(parameter: string, source: ValueSource): void {
    this.exposeStudiesOf(parameter);
    if (source.kind === "override") {
      return;
    }
    switch (source.reason) {
      case "not_in_bundle":
      case "invalid_document":
      case "override_mismatch":
        addSpanEvent(DEFAULTED_PARAMETER_EVENT, {
          [attributes.CONFIG_NAME]: this.config,
          [attributes.PARAMETER_NAME]: parameter,
          [attributes.PARAMETER_REASON]: source.reason,
        });
        return;
      case "no_decision":
      case "not_overridden":
        return;
    }
  }

  /**
   * Record the exposure of every study the call is in an arm of that `parameter` belongs to,
   * whatever its own arm serves: a baseline arm that overrides nothing is exposed as its study's
   * other arms are, so the study's arms can be compared.
   */
  exposeStudiesOf(parameter: string): void {
    if (this.served?.kind !== "evaluated") {
      return;
    }
    for (const study of this.served.studies) {
      const isInArm = study.reason === "assigned" || study.reason === "from_ticket";
      if (isInArm && isStudyParameter(study, parameter)) {
        this.#trace.expose(this, study);
      }
    }
  }

  /**
   * Stamp the active span, the span of this LLM call, with what the call was served:
   * `tc.config.name`, `tc.config.version`, `tc.bundle.serial`, `tc.rollout.stage`,
   * `tc.limit.step`, `tc.killed`, `tc.bundle.expired`, `tc.safe_mode`, and `tc.ticket.rejected`
   * when the ticket was ignored. Attributes without a value, such as the version in safe mode,
   * are left out.
   */
  stampSpan(): void {
    const stamps: Record<string, string | number | boolean> = {
      [attributes.CONFIG_NAME]: this.config,
      [attributes.LIMIT_STEP]: this.callSequence + 1,
      [attributes.KILLED]: this.isKilled,
      [attributes.SAFE_MODE]: this.isSafeMode,
    };
    const versionId = readVersionId(this.served);
    if (versionId !== undefined) {
      stamps[attributes.CONFIG_VERSION] = versionId;
    }
    const held = this.bundle;
    if (held !== undefined) {
      const now = this.#replica.delivery.options.now();
      stamps[attributes.BUNDLE_SERIAL] = readSerialAttribute(held);
      stamps[attributes.ROLLOUT_STAGE] = held.snapshot.environment;
      stamps[attributes.BUNDLE_EXPIRED] = held.bundle.expiresAt.getTime() <= now.getTime();
    }
    if (this.isTicketRejected) {
      stamps[attributes.TICKET_REJECTED] = true;
    }
    setSpanAttributes(stamps);
  }

  /**
   * The endpoint to send the call for logical model `model` to, from the pool `tc.endpoints`
   * gives it, stamped on the active span as `tc.endpoint.id`. `tried` names the endpoints this
   * call already failed on: a retry goes elsewhere while the pool has elsewhere.
   *
   * `undefined` when `tc.endpoints` has no pool for `model`: the adapter sends the call to the
   * client it would use without the SDK.
   *
   * @throws PoolError the pool has no endpoint the call may use.
   */
  chooseEndpoint(model: string, tried: readonly string[] = []): string | undefined {
    const replica = this.#replica;
    const endpoints = readOwnEntry(this.read(replica.sdkParameters.endpoints).value, model);
    if (endpoints === undefined) {
      return undefined;
    }
    const regions = this.read(replica.sdkParameters.region).value;
    const draws = randomBytes(2 * DRAW_BYTES);
    const chosen = replica.endpointHealth.choose(model, endpoints, {
      regions,
      tried,
      nowNs: readMonotonicNs(),
      draws: [draws.readBigUInt64BE(0), draws.readBigUInt64BE(DRAW_BYTES)],
    });
    setSpanAttributes({ [attributes.ENDPOINT_ID]: chosen.id });
    return chosen.id;
  }

  /**
   * Report how the call to `endpointId` ended. An answer carries the quota the provider's
   * rate-limit headers state and counts as a success for the retry budget; a 5xx, a 429 or no
   * answer ejects the endpoint for a while.
   */
  reportEndpoint(endpointId: string, outcome: EndpointOutcome): void {
    const replica = this.#replica;
    const nowNs = readMonotonicNs();
    replica.endpointHealth.report(endpointId, outcome, nowNs);
    if (outcome.kind === "answered") {
      replica.retryWindow.recordSuccess(nowNs);
    }
  }

  /**
   * Take a retry of this call: one of the retries `tc.guards` allows a call, then one from the
   * replica's retry budget, `tc.retry_budget`.
   *
   * @throws RetryDeniedError the guard trips, stamped `tc.guard.tripped`, or the budget is spent,
   *   stamped `tc.retry.denied = true`; the adapter returns the error at once.
   */
  tryRetry(): void {
    const replica = this.#replica;
    const maxRetries = this.read(replica.sdkParameters.guards).value.max_retries_per_call;
    if (maxRetries !== undefined && this.#retries >= maxRetries) {
      const guard: Guard = "max_retries_per_call";
      setSpanAttributes({ [attributes.GUARD_TRIPPED]: guard });
      throw new RetryGuardTrippedError(guard);
    }
    const budget = this.read(replica.sdkParameters.retryBudget).value;
    // A retry the budget denies is not one the call took.
    if (!replica.retryWindow.tryRetry(budget, readMonotonicNs())) {
      setSpanAttributes({ [attributes.RETRY_DENIED]: true });
      throw new RetryBudgetSpentError();
    }
    this.#retries += 1;
  }

  /**
   * Take `estimatedTokens` and one request from the token bucket of logical model `model` and
   * priority class `priority`, sized by `tc.rate_limits`. A class without limits takes nothing.
   *
   * @throws RateLimitedError the bucket has no room: nothing is taken, and the adapter decides
   *   whether to wait `RateLimitedError.retryAfterMs` or return the error.
   * @throws RangeError `estimatedTokens` is not an integer.
   */
  takeCapacity(model: string, priority: string, estimatedTokens: number | bigint): CapacityGrant {
    const replica = this.#replica;
    const rateLimits = this.read(replica.sdkParameters.rateLimits).value;
    const classes = readOwnEntry(rateLimits, model);
    const limit = classes === undefined ? undefined : readOwnEntry(classes, priority);
    const tokens = BigInt(estimatedTokens);
    const refusal = replica.rateBuckets.take(model, priority, limit, tokens, readMonotonicNs());
    if (refusal !== undefined) {
      throw new RateLimitedError(model, priority, refusal.limit, refusal.waitNs);
    }
    return { model, priority, estimatedTokens: tokens };
  }

  /**
   * Settle `grant` with the tokens the call used, `countTotalTokens(usage)`: what it did not use
   * goes back to the bucket, what it used past its estimate is taken from it.
   *
   * @throws RangeError `usedTokens` is not an integer.
   */
  settleCapacity(grant: CapacityGrant, usedTokens: number | bigint): void {
    this.#replica.rateBuckets.settle(grant, BigInt(usedTokens), readMonotonicNs());
  }

  /**
   * Record the usage the provider reported for the call: price it from `tc.prices`, stamp the
   * active span with `tc.cost.usd`, and count the cost against the trace's and the agent's
   * guards. A model without a price costs nothing and is stamped `tc.price.unknown = true`.
   *
   * Returns the cost, `undefined` when the price is unknown.
   */
  recordUsage(usage: Usage): number | undefined {
    const replica = this.#replica;
    const price = readOwnEntry(this.read(replica.sdkParameters.prices).value, usage.providerModel);
    if (price === undefined) {
      setSpanAttributes({ [attributes.PRICE_UNKNOWN]: true });
      return undefined;
    }
    const costUsd = computeCostUsd(usage, price);
    setSpanAttributes({ [attributes.COST_USD]: costUsd });
    this.#trace.costUsd += costUsd;
    replica.hourlyCost.add(this.config, costUsd, readMonotonicNs());
    return costUsd;
  }

  /**
   * What the adapter does with a call of tool `tool`, by its mode in `tc.tool_modes`; a tool the
   * parameter does not name is live. `isReadOnly` is whether the customer marked the tool
   * read-only.
   */
  decideTool(tool: string, options: { readonly isReadOnly: boolean }): ToolDecision {
    const modes = this.read(this.#replica.sdkParameters.toolModes).value;
    const mode = readOwnEntry(modes, tool);
    return mode === undefined ? "run" : decideTool(mode, options.isReadOnly);
  }
}
