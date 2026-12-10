/**
 * What every agent framework adapter shares: the parameters it applies to each model call, who a
 * run serves, and one run of an agent against the runtime with its model calls and tool calls.
 *
 * A run is one trace. Each model call of the run begins a call of the trace's scope in a `chat`
 * span, active while the call reads its parameters, chooses its model and reports its usage; the
 * span is a child of the caller's active span, or of an `invoke_agent` span the run opens when
 * there is none. A tool call is decided by its mode.
 *
 * @module
 */

import { randomBytes } from "node:crypto";

import {
  SpanKind,
  SpanStatusCode,
  context as otelContext,
  isSpanContextValid,
  trace,
  type Context,
  type Span,
  type Tracer,
  type TracerProvider,
} from "@opentelemetry/api";
import { z } from "zod";

import { countTotalTokens, type Usage } from "./guards.js";
import type { CapacityGrant } from "./limits.js";
import { Parameter, type ParameterSet } from "./parameters.js";
import type { QuotaReport } from "./pool.js";
import type { Runtime } from "./runtime.js";
import { TraceId, TraceIdentity, type CallDecision, type TraceScope } from "./trace.js";

/** The priority class of the calls of an adapter that names none. */
export const DEFAULT_PRIORITY = "default";
/**
 * Bytes of a request per token, for the estimate a call takes from its bucket before the provider
 * counts it.
 */
export const BYTES_PER_ESTIMATED_TOKEN = 4;
/** The name of the tracer of the adapters' spans. */
export const INSTRUMENTATION_SCOPE = "@triplecloud/sdk";

const utf8 = new TextEncoder();

/** The parameters of `AgentParameters`, each by its field. */
export interface AgentParametersFields {
  readonly systemPrompt: Parameter<string>;
  readonly temperature: Parameter<number | null>;
  readonly maxTokens: Parameter<number | null>;
  readonly tools: Parameter<string[] | null>;
  readonly model: Parameter<string | null>;
}

/**
 * The parameters an adapter applies to each model call of the agent. Declare them in the agent's
 * `ParameterSet` with `declareInto`, so the control plane knows them.
 *
 * The system prompt replaces the agent's own; each other parameter leaves the agent's own setting
 * in place while it serves its default, `null`, the JSON a document gives for no value.
 */
export class AgentParameters {
  /**
   * `system_prompt`: the system prompt of every call of the run. A session-unit study keeps one
   * session on one prompt.
   */
  readonly systemPrompt: Parameter<string>;
  /** `temperature`, call-scoped. */
  readonly temperature: Parameter<number | null>;
  /** `max_tokens`: the most output tokens of one call, call-scoped. */
  readonly maxTokens: Parameter<number | null>;
  /** `tools`: the names of the tools a call offers the model, out of the agent's tools. */
  readonly tools: Parameter<string[] | null>;
  /**
   * `model`: the logical model of a call, the name of a model the adapter was given unless
   * `tc.endpoints` gives it a pool. Call-scoped.
   */
  readonly model: Parameter<string | null>;

  constructor(fields: AgentParametersFields) {
    this.systemPrompt = fields.systemPrompt;
    this.temperature = fields.temperature;
    this.maxTokens = fields.maxTokens;
    this.tools = fields.tools;
    this.model = fields.model;
  }

  /** The parameters, with `systemPrompt` the prompt the agent's code gives as the default. */
  static withSystemPrompt(systemPrompt: string): AgentParameters {
    return new AgentParameters({
      systemPrompt: new Parameter("system_prompt", z.string(), systemPrompt, { isPrompt: true }),
      temperature: new Parameter("temperature", z.number().nullable(), null, {
        isCallScoped: true,
      }),
      maxTokens: new Parameter("max_tokens", z.int().nullable(), null, { isCallScoped: true }),
      tools: new Parameter("tools", z.array(z.string()).nullable(), null),
      model: new Parameter("model", z.string().nullable(), null, { isCallScoped: true }),
    });
  }

  /**
   * Declare every parameter in `parameterSet`.
   *
   * @throws DeclarationError `parameterSet` already declares one of their names.
   */
  declareInto(parameterSet: ParameterSet): void {
    parameterSet
      .declare(this.systemPrompt)
      .declare(this.temperature)
      .declare(this.maxTokens)
      .declare(this.tools)
      .declare(this.model);
  }
}

/**
 * Who a run serves: the session it belongs to and its end user, as the caller knows them, and the
 * session ticket stored after the session's last run. The ids are used exactly as given.
 */
export interface RunSession {
  readonly sessionId?: string | undefined;
  readonly endUserId?: string | undefined;
  readonly endUserOrgId?: string | undefined;
  readonly ticket?: string | undefined;
}

/**
 * The output recorded for a call of a tool in `stub` mode, from the tool's name and its
 * arguments' JSON text; `undefined` when there is none, and the call is refused. M7 replays feed
 * them.
 */
export type RecordedOutputs = (tool: string, argumentsJson: string) => string | undefined;

/** How an adapter runs the agent whose config is `config`. */
export interface AdapterOptions {
  readonly runtime: Runtime;
  readonly config: string;
  readonly parameters: AgentParameters;
  /** The priority class of `tc.rate_limits` the agent's calls take from; `DEFAULT_PRIORITY`. */
  readonly priority?: string | undefined;
  /** The tools that run in `read_only` mode; the agent's other tools are refused in it. */
  readonly readOnlyTools?: Iterable<string> | undefined;
  readonly recordedOutputs?: RecordedOutputs | undefined;
  /** The provider of the adapter's spans; the global one when `undefined`. */
  readonly tracerProvider?: TracerProvider | undefined;
}

/** A tool call its mode refuses. The adapter answers the model with this error. */
export class ToolRefusedError extends Error {
  override readonly name: string = "ToolRefusedError";
}

/**
 * A model call whose chosen model, an endpoint or a logical model, is not one the adapter was
 * given. The run stops.
 */
export class UnregisteredModelError extends Error {
  override readonly name: string = "UnregisteredModelError";
  /** The model chosen. */
  readonly model: string;

  constructor(model: string) {
    super(`model ${JSON.stringify(model)} is not one the adapter was given`);
    this.model = model;
  }
}

/**
 * The tokens a request is expected to use: its `requestBytes` at `BYTES_PER_ESTIMATED_TOKEN`, and
 * the output it allows. Settled from the usage reported.
 */
export function estimateTokens(requestBytes: number, maxOutputTokens?: number): number {
  return Math.floor(requestBytes / BYTES_PER_ESTIMATED_TOKEN) + (maxOutputTokens ?? 0);
}

/** The UTF-8 length of `texts` together, for `estimateTokens`. */
export function countRequestBytes(texts: Iterable<string>): number {
  let bytes = 0;
  for (const text of texts) {
    bytes += utf8.encode(text).length;
  }
  return bytes;
}

/**
 * The HTTP status a failed model call answered: the integer `status` or `statusCode` the provider
 * clients' HTTP errors carry; `undefined` for any other failure.
 */
export function readHttpStatus(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) {
    return undefined;
  }
  for (const key of ["status", "statusCode"]) {
    const status: unknown = (error as Record<string, unknown>)[key];
    if (typeof status === "number" && Number.isInteger(status)) {
      return status;
    }
  }
  return undefined;
}

/** A trace id at random, never the all-zero id OpenTelemetry reads as invalid. */
function drawTraceId(): TraceId {
  const drawn = new Uint8Array(randomBytes(16));
  drawn[15] = (drawn[15] ?? 0) | 1;
  return TraceId.fromBytes(drawn);
}

/** End `span` as failed by `error`. */
function endSpanFailed(span: Span, error: unknown): void {
  if (error instanceof Error) {
    span.recordException(error);
  }
  span.setStatus(
    error instanceof Error
      ? { code: SpanStatusCode.ERROR, message: error.message }
      : { code: SpanStatusCode.ERROR },
  );
  span.end();
}

/**
 * One run of an agent: its trace scope, and the context its model call spans are children of.
 * End it with `end` when the run ends: that ends the span the run opened and lets go of its trace.
 */
export class AgentRun implements Disposable {
  readonly #options: AdapterOptions;
  readonly #readOnlyTools: ReadonlySet<string>;
  readonly #tracer: Tracer;
  readonly #context: Context;
  readonly #scope: TraceScope;
  #ownedSpan: Span | undefined;
  #lastCall: CallDecision | undefined;
  #hasEnded = false;

  /**
   * Open the run's trace for `session` under `parent`, the active context by default.
   *
   * The run's trace is the one of `parent`'s span; without one, the run opens an `invoke_agent`
   * span of its own, which `end` ends. The session ticket is `session`'s, or the one `parent`'s
   * Baggage carries.
   */
  constructor(options: AdapterOptions, session: RunSession = {}, parent?: Context) {
    this.#options = options;
    this.#readOnlyTools = new Set(options.readOnlyTools ?? []);
    this.#tracer = (options.tracerProvider ?? trace.getTracerProvider()).getTracer(
      INSTRUMENTATION_SCOPE,
    );
    const parentContext = parent ?? otelContext.active();
    const parentSpan = trace.getSpan(parentContext);
    if (parentSpan !== undefined && isSpanContextValid(parentSpan.spanContext())) {
      this.#context = parentContext;
    } else {
      this.#ownedSpan = this.#tracer.startSpan(`invoke_agent ${options.config}`, {}, parentContext);
      this.#context = trace.setSpan(parentContext, this.#ownedSpan);
    }
    const spanContext = trace.getSpanContext(this.#context);
    // Without a tracer provider the run's span has no trace id: the scope gets one at random.
    const traceId =
      spanContext !== undefined && isSpanContextValid(spanContext)
        ? TraceId.fromHex(spanContext.traceId)
        : drawTraceId();
    const identity = new TraceIdentity({
      traceId,
      sessionId: session.sessionId,
      endUserId: session.endUserId,
      endUserOrgId: session.endUserOrgId,
      ticket: session.ticket,
    }).withTicketFromBaggage(parentContext);
    this.#scope = options.runtime.joinTrace(identity);
  }

  /** How the adapter runs the agent. */
  get options(): AdapterOptions {
    return this.#options;
  }

  /**
   * The session ticket after the run's last call, for the adapter to store; `undefined` until the
   * session holds one.
   */
  get ticket(): string | undefined {
    return this.#scope.ticket;
  }

  /**
   * Begin a model call of the run in a `chat` span. The call ends, and its span with it, at its
   * `succeed` or `fail`; the adapter calls one of them whatever happens.
   *
   * @throws CallRefusedError the call may not begin; the run stops. Its span is ended failed.
   */
  beginModelCall(): ModelCall {
    const span = this.#tracer.startSpan("chat", { kind: SpanKind.CLIENT }, this.#context);
    const callContext = trace.setSpan(this.#context, span);
    let decision: CallDecision;
    try {
      decision = otelContext.with(callContext, () => {
        const begun = this.#scope.beginCall(this.#options.config);
        begun.stampSpan();
        return begun;
      });
    } catch (error) {
      endSpanFailed(span, error);
      throw error;
    }
    this.#lastCall = decision;
    return new ModelCall(this.#options, decision, span, callContext);
  }

  /**
   * What to do with a call of `tool` with `argumentsJson`, by the tool's mode for the run's last
   * model call: `undefined` to run it, or the output recorded for it to answer with instead. A tool
   * called before any model call runs.
   *
   * @throws ToolRefusedError the mode refuses the call.
   */
  decideTool(tool: string, argumentsJson: string): string | undefined {
    const decision = this.#lastCall;
    if (decision === undefined) {
      return undefined;
    }
    const verdict = decision.decideTool(tool, { isReadOnly: this.#readOnlyTools.has(tool) });
    switch (verdict) {
      case "run":
        return undefined;
      case "refuse":
        throw new ToolRefusedError(
          `tool ${tool} is not read-only, and the agent's tools are read-only now`,
        );
      case "use_recorded_output":
        break;
    }
    const recorded = this.#options.recordedOutputs?.(tool, argumentsJson);
    if (recorded === undefined) {
      throw new ToolRefusedError(`tool ${tool} is stubbed and has no recorded output`);
    }
    return recorded;
  }

  /** End the run: the `invoke_agent` span it opened, if any, and its hold on the trace. */
  end(): void {
    if (this.#hasEnded) {
      return;
    }
    this.#hasEnded = true;
    this.#ownedSpan?.end();
    this.#ownedSpan = undefined;
    this.#scope.release();
  }

  /** `end`, for `using`. */
  [Symbol.dispose](): void {
    this.end();
  }
}

/**
 * One model call of a run: what it is served, the model it goes to, and how it ended. What it
 * reads and records lands on its `chat` span.
 */
export class ModelCall {
  readonly #options: AdapterOptions;
  readonly #decision: CallDecision;
  readonly #span: Span;
  readonly #context: Context;
  #endpoint: string | undefined;
  #grant: CapacityGrant | undefined;
  #chosenModel: string | undefined;
  #hasEnded = false;

  /** A call begun by `AgentRun.beginModelCall`. */
  constructor(options: AdapterOptions, decision: CallDecision, span: Span, context: Context) {
    this.#options = options;
    this.#decision = decision;
    this.#span = span;
    this.#context = context;
  }

  /** The runtime's decision for the call. */
  get decision(): CallDecision {
    return this.#decision;
  }

  /** The context with the call's span active, to send the call in. */
  get context(): Context {
    return this.#context;
  }

  /** The system prompt the call is served. */
  get systemPrompt(): string {
    return this.#read(this.#options.parameters.systemPrompt);
  }

  /** The temperature the call is served; `undefined` keeps the agent's. */
  get temperature(): number | undefined {
    return this.#read(this.#options.parameters.temperature) ?? undefined;
  }

  /** The most output tokens the call is served; `undefined` keeps the agent's. */
  get maxTokens(): number | undefined {
    return this.#read(this.#options.parameters.maxTokens) ?? undefined;
  }

  /** The names of the tools the call offers the model; `undefined` offers all of them. */
  get tools(): readonly string[] | undefined {
    return this.#read(this.#options.parameters.tools) ?? undefined;
  }

  /**
   * The name of the model the call goes to, after taking `estimatedTokens` from the bucket of its
   * logical model: the `model` parameter, else `defaultModel`. The name is the endpoint
   * `tc.endpoints` chooses for the logical model, or the logical model itself when it has no pool.
   *
   * @throws PoolError the logical model's pool has no endpoint the call may use.
   * @throws RateLimitedError the bucket has no room for the call.
   */
  chooseModel(defaultModel: string, estimatedTokens: number): string {
    return otelContext.with(this.#context, () => {
      const logicalModel = this.#read(this.#options.parameters.model) ?? defaultModel;
      const endpoint = this.#decision.chooseEndpoint(logicalModel);
      this.#grant = this.#decision.takeCapacity(
        logicalModel,
        this.#options.priority ?? DEFAULT_PRIORITY,
        estimatedTokens,
      );
      this.#endpoint = endpoint;
      this.#chosenModel = endpoint ?? logicalModel;
      return this.#chosenModel;
    });
  }

  /** The name `chooseModel` returned; `undefined` before it is called. */
  get chosenModel(): string | undefined {
    return this.#chosenModel;
  }

  /**
   * End the call with an answer: price and settle the `usage` it reported, and report its endpoint
   * answered with `quota`, the provider's rate-limit headers, when it has one. Without `usage` the
   * call settles as estimated and costs nothing. A call already ended stays as it ended.
   */
  succeed(usage?: Usage, quota: QuotaReport = {}): void {
    if (this.#hasEnded) {
      return;
    }
    this.#hasEnded = true;
    otelContext.with(this.#context, () => {
      const decision = this.#decision;
      if (usage !== undefined) {
        decision.recordUsage(usage);
      }
      if (this.#grant !== undefined) {
        const usedTokens =
          usage !== undefined ? countTotalTokens(usage) : this.#grant.estimatedTokens;
        decision.settleCapacity(this.#grant, usedTokens);
      }
      if (this.#endpoint !== undefined) {
        decision.reportEndpoint(this.#endpoint, { kind: "answered", quota });
      }
    });
    this.#span.end();
  }

  /**
   * End the call without an answer: give back what it took from its bucket, report its endpoint
   * failed with the HTTP `status` it answered, `undefined` for no answer, and end its span failed
   * by `error`. A call already ended stays as it ended.
   */
  fail(status?: number, error?: unknown): void {
    if (this.#hasEnded) {
      return;
    }
    this.#hasEnded = true;
    otelContext.with(this.#context, () => {
      if (this.#grant !== undefined) {
        this.#decision.settleCapacity(this.#grant, 0);
      }
      if (this.#endpoint !== undefined) {
        this.#decision.reportEndpoint(this.#endpoint, { kind: "failed", status });
      }
    });
    endSpanFailed(this.#span, error);
  }

  #read<T>(parameter: Parameter<T>): T {
    return otelContext.with(this.#context, () => this.#decision.read(parameter).value);
  }
}
