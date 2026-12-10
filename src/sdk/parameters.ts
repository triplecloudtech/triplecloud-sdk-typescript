/**
 * Parameters as code declares them: each once, with its name, type and default, then read on
 * every call from the decision the held bundle makes.
 *
 * A `ParameterSet` holds the declarations of one config and exports the JSON Schema the control
 * plane takes when the customer's CI publishes it: every property carries its `default`, and the
 * markers `x-call-scoped` and `x-prompt` where they are set. The SDK's own parameters, all named
 * under `RESERVED_PREFIX`, are part of every set.
 *
 * A value's type is a zod schema, and an override is read by it from the JSON text the decision
 * holds, without coercion: `"1"` is not a number, `"true"` not a boolean, `null` not an integer.
 * One difference from the Rust reference: JSON in JavaScript keeps no trace of how a number was
 * written, so `1.0` reads as the integer `1`.
 */

import { z } from "zod";

import type { ConfigOutcome } from "../evaluator/index.js";
import { compareCodePoints } from "../evaluator/text.js";

/**
 * The prefix of the SDK's own parameter names; a declaration of the customer's that starts with
 * it is refused.
 */
export const RESERVED_PREFIX = "tc.";
/** The JSON Schema dialect of every exported schema. */
export const SCHEMA_DIALECT = "https://json-schema.org/draft/2020-12/schema";

const CALL_SCOPED_KEY = "x-call-scoped";
const PROMPT_KEY = "x-prompt";
const DEFINITIONS_KEY = "$defs";
const U32_MAX = 2 ** 32 - 1;

/** A JSON object as the schema export reads and writes it. */
export type JsonSchemaObject = Readonly<Record<string, unknown>>;

/** What a call is served for one config: the evaluator's outcome for it. */
export type ServedConfig = ConfigOutcome;

/**
 * Why a call is served a parameter's default, as a span records it.
 *
 * - `no_decision`: the call has no decision: no bundle was ever held.
 * - `not_in_bundle`: the bundle does not list the config.
 * - `invalid_document`: the document served for the config is refused by the evaluator.
 * - `not_overridden`: the decision does not override the parameter.
 * - `override_mismatch`: the override does not read into the declared type: the code changed
 *   since the document was saved.
 */
export type DefaultReason =
  "no_decision" | "not_in_bundle" | "invalid_document" | "not_overridden" | "override_mismatch";

/**
 * Where a served value came from: an override (the document's value, or an assigned arm's), or
 * the declared default for a reason.
 */
export type ValueSource =
  { readonly kind: "override" } | { readonly kind: "default"; readonly reason: DefaultReason };

/** The value a call is served for a parameter, and where it came from. */
export interface ParameterValue<T> {
  readonly value: T;
  readonly source: ValueSource;
}

/** Why a declaration was refused. */
export class DeclarationError extends Error {
  override readonly name: string = "DeclarationError";
}

/** The name is empty. */
export class EmptyNameError extends DeclarationError {
  override readonly name: string = "EmptyNameError";
}

/** The name starts with `RESERVED_PREFIX`, which is the SDK's; the message is the name. */
export class ReservedNameError extends DeclarationError {
  override readonly name: string = "ReservedNameError";
}

/** The set already declares the name; the message is the name. */
export class DuplicateNameError extends DeclarationError {
  override readonly name: string = "DuplicateNameError";
}

/** The default does not serialize to JSON. */
export class UnserializableDefaultError extends DeclarationError {
  override readonly name: string = "UnserializableDefaultError";
  /** The parameter declared. */
  readonly parameter: string;

  constructor(parameter: string, options?: ErrorOptions) {
    super(`the default of parameter ${JSON.stringify(parameter)} does not serialize`, options);
    this.parameter = parameter;
  }
}

/**
 * The value type has no JSON Schema, and the declaration gives none: give one in
 * `ParameterOptions.schema`.
 */
export class UnrepresentableSchemaError extends DeclarationError {
  override readonly name: string = "UnrepresentableSchemaError";
  /** The parameter declared. */
  readonly parameter: string;

  constructor(parameter: string, options?: ErrorOptions) {
    super(`the type of parameter ${JSON.stringify(parameter)} has no JSON Schema`, options);
    this.parameter = parameter;
  }
}

/** The markers of a declaration, past its name, type and default. */
export interface ParameterOptions {
  /** The JSON Schema of the value; generated from the value type when left out. */
  readonly schema?: JsonSchemaObject | undefined;
  /** Whether a study that assigns per call may override the parameter. */
  readonly isCallScoped?: boolean | undefined;
  /**
   * Whether the parameter is a prompt, which the control plane shows and diffs as text; only a
   * string parameter can be one.
   */
  readonly isPrompt?: boolean | undefined;
}

function serveDefault<T>(defaultValue: T, reason: DefaultReason): ParameterValue<T> {
  return { value: defaultValue, source: { kind: "default", reason } };
}

/**
 * One parameter of a config: its flat dotted name, the zod schema its value reads with, and the
 * default served whenever the bundle says nothing usable about it. Immutable.
 */
export class Parameter<T> {
  readonly name: string;
  /** The schema an override is read with. */
  readonly valueType: z.ZodType<T>;
  /** The value served when the bundle says nothing usable. */
  readonly defaultValue: T;
  /** The JSON Schema the declaration gives, if any. */
  readonly schema: JsonSchemaObject | undefined;
  readonly isCallScoped: boolean;
  readonly isPrompt: boolean;

  /**
   * A parameter `name` read with `valueType`, with `defaultValue`. The export adds the `default`
   * and the markers to its schema.
   *
   * @throws TypeError `isPrompt` on a parameter whose type is not a string.
   */
  constructor(
    name: string,
    valueType: z.ZodType<T>,
    defaultValue: T,
    options: ParameterOptions = {},
  ) {
    const isPrompt = options.isPrompt ?? false;
    if (isPrompt && !(valueType instanceof z.ZodString)) {
      throw new TypeError(
        `parameter ${JSON.stringify(name)} is a prompt, so its type must be text`,
      );
    }
    this.name = name;
    this.valueType = valueType;
    this.defaultValue = defaultValue;
    this.schema = options.schema;
    this.isCallScoped = options.isCallScoped ?? false;
    this.isPrompt = isPrompt;
  }

  /**
   * The value a call is served from `served`, what the call was served for this parameter's
   * config: the override when there is one and it reads into the declared type, otherwise the
   * default. `undefined` is a call with no decision, as in safe mode.
   */
  read(served: ServedConfig | undefined): ParameterValue<T> {
    if (served === undefined) {
      return serveDefault(this.defaultValue, "no_decision");
    }
    switch (served.kind) {
      case "not_in_bundle":
        return serveDefault(this.defaultValue, "not_in_bundle");
      case "invalid_document":
        return serveDefault(this.defaultValue, "invalid_document");
      case "evaluated":
        break;
    }
    const raw = served.overrides.get(this.name);
    if (raw === undefined) {
      return serveDefault(this.defaultValue, "not_overridden");
    }
    const parsed = this.valueType.safeParse(JSON.parse(raw));
    if (!parsed.success) {
      return serveDefault(this.defaultValue, "override_mismatch");
    }
    return { value: parsed.data, source: { kind: "override" } };
  }
}

/** A parameter as a set holds it, apart from its type. */
interface Declared {
  readonly valueType: z.ZodType;
  /** The default, as JSON. */
  readonly defaultValue: unknown;
  readonly schema: JsonSchemaObject | undefined;
  readonly isCallScoped: boolean;
  readonly isPrompt: boolean;
}

/** The parameters of one config: the SDK's own, and those the customer's code declares. */
export class ParameterSet {
  readonly #config: string;
  readonly #declaredByName = new Map<string, Declared>();

  /** The set of config `config`, holding the SDK's own parameters. */
  constructor(config: string) {
    this.#config = config;
    for (const parameter of SDK_PARAMETERS.all) {
      this.#insert(parameter);
    }
  }

  /** The config the set belongs to. */
  get config(): string {
    return this.#config;
  }

  /** Whether the set declares `name`. */
  declares(name: string): boolean {
    return this.#declaredByName.has(name);
  }

  /** The declared names, in code point order. */
  get names(): string[] {
    return [...this.#declaredByName.keys()].sort(compareCodePoints);
  }

  /**
   * Declare `parameter`; returns the set, so declarations chain.
   *
   * @throws DeclarationError the name is empty, reserved or already declared, the default does
   *   not serialize, or the type has no JSON Schema and the declaration gives none.
   */
  declare<T>(parameter: Parameter<T>): this {
    if (parameter.name.startsWith(RESERVED_PREFIX)) {
      throw new ReservedNameError(parameter.name);
    }
    this.#insert(parameter);
    return this;
  }

  /** Declare `parameter` without the reserved-prefix rule: the SDK's own declarations. */
  #insert<T>(parameter: Parameter<T>): void {
    const name = parameter.name;
    if (name === "") {
      throw new EmptyNameError();
    }
    if (this.declares(name)) {
      throw new DuplicateNameError(name);
    }
    let defaultText: string | undefined;
    try {
      defaultText = JSON.stringify(parameter.defaultValue);
    } catch (error) {
      throw new UnserializableDefaultError(name, { cause: error });
    }
    // `JSON.stringify` has no text for `undefined`, a function or a symbol.
    if (typeof defaultText !== "string") {
      throw new UnserializableDefaultError(name);
    }
    if (parameter.schema === undefined) {
      try {
        z.toJSONSchema(parameter.valueType, { io: "input" });
      } catch (error) {
        throw new UnrepresentableSchemaError(name, { cause: error });
      }
    }
    this.#declaredByName.set(name, {
      valueType: parameter.valueType,
      defaultValue: JSON.parse(defaultText),
      schema: parameter.schema,
      isCallScoped: parameter.isCallScoped,
      isPrompt: parameter.isPrompt,
    });
  }

  /**
   * The JSON Schema of the set, as the control plane takes it: an object whose `properties` are
   * the parameters, each with its `default` and its markers, and whose `$defs` hold the
   * definitions the generated schemas share.
   */
  exportSchema(): Record<string, unknown> {
    const names = this.names;
    const generatedShape: Record<string, z.ZodType> = {};
    for (const name of names) {
      const declared = this.#declared(name);
      if (declared.schema === undefined) {
        generatedShape[name] = declared.valueType;
      }
    }
    // One document for every generated schema, so the definitions they share are written once.
    const generated = z.toJSONSchema(z.object(generatedShape), {
      target: "draft-2020-12",
      io: "input",
    });
    const generatedProperties = (generated.properties ?? {}) as Record<string, JsonSchemaObject>;
    const properties: Record<string, unknown> = {};
    for (const name of names) {
      const declared = this.#declared(name);
      const schema: Record<string, unknown> = {
        ...(declared.schema ?? generatedProperties[name]),
        default: declared.defaultValue,
      };
      if (declared.isCallScoped) {
        schema[CALL_SCOPED_KEY] = true;
      }
      if (declared.isPrompt) {
        schema[PROMPT_KEY] = true;
      }
      properties[name] = schema;
    }
    const document: Record<string, unknown> = {
      $schema: SCHEMA_DIALECT,
      title: this.#config,
      type: "object",
      properties,
    };
    const definitions = generated[DEFINITIONS_KEY];
    if (definitions !== undefined && Object.keys(definitions).length > 0) {
      document[DEFINITIONS_KEY] = definitions;
    }
    return document;
  }

  #declared(name: string): Declared {
    const declared = this.#declaredByName.get(name);
    if (declared === undefined) {
      throw new RangeError(`parameter ${JSON.stringify(name)} is not declared`);
    }
    return declared;
  }
}

// An optional field: absent and `null` both read as `undefined`, as the Rust reader reads them.
function absentable<T extends z.ZodType>(
  schema: T,
): z.ZodPipe<z.ZodOptional<z.ZodNullable<T>>, z.ZodTransform<z.output<T> | undefined>> {
  return schema.nullish().transform((value): z.output<T> | undefined => value ?? undefined);
}

const u32 = z.int().min(0).max(U32_MAX);
// A u64 of the wire, as far as a JavaScript number holds it exactly.
const u64 = z.int().min(0);

/** The schema of one endpoint of a logical model's pool. */
export const EndpointSchema = z.object({
  /**
   * The id of a client the customer's code registered with the runtime. The bundle never carries
   * a URL or a credential.
   */
  id: z.string(),
  /** The endpoint's share of the pool's calls, against the others' weights. */
  weight: u32.default(1),
  /** The region it serves from; an endpoint without one passes every region filter. */
  region: absentable(z.string()),
  /** Whether the pool may choose it. */
  enabled: z.boolean().default(true),
});
/** One endpoint of a logical model's pool. */
export type Endpoint = z.output<typeof EndpointSchema>;

/** The schema of `tc.retry_budget`. */
export const RetryBudgetSchema = z.object({
  /** Retries allowed per successful call, over the budget's sliding window. */
  ratio: z.number().default(0.2),
  /** Retries per second allowed whatever the ratio, so a quiet replica can still retry. */
  min_retries_per_second: z.number().default(3),
});
/** `tc.retry_budget`: how many retries the replica may send against its successful calls. */
export type RetryBudget = z.output<typeof RetryBudgetSchema>;

/** The schema of the limits of one logical model and priority class. */
export const RateLimitSchema = z.object({
  tokens_per_minute: absentable(u64),
  requests_per_minute: absentable(u64),
});
/** The limits of one logical model and priority class; an absent limit does not limit. */
export type RateLimit = z.output<typeof RateLimitSchema>;

/** The schema of `tc.guards`. */
export const GuardsSchema = z.object({
  /** LLM calls per trace. */
  max_steps: absentable(u32),
  /** Retries of one call. */
  max_retries_per_call: absentable(u32),
  /** Cost of one trace, in US dollars. */
  max_run_cost_usd: absentable(z.number()),
  /** Cost of one agent name on the replica over the last hour, in US dollars. */
  max_hourly_cost_usd: absentable(z.number()),
});
/**
 * `tc.guards`: the run guards of a trace, and the hourly cost of an agent on the replica; an
 * absent guard does not trip.
 */
export type Guards = z.output<typeof GuardsSchema>;

/** The schema of the price of a provider model. */
export const ModelPriceSchema = z.object({
  input_usd_per_million: z.number(),
  output_usd_per_million: z.number(),
  /** Without it, cached input tokens cost as input. */
  cached_input_usd_per_million: absentable(z.number()),
});
/** The price of a provider model, in US dollars per million tokens. */
export type ModelPrice = z.output<typeof ModelPriceSchema>;

/**
 * What the adapter does with a tool call; the runtime only decides, the adapter enforces.
 *
 * - `run`: run the tool.
 * - `use_recorded_output`: do not run the tool: answer with the output the caller recorded.
 * - `refuse`: do not run the tool: answer that it is refused in this mode.
 */
export type ToolDecision = "run" | "use_recorded_output" | "refuse";

/** The schema of a tool mode. */
export const ToolModeSchema = z.enum(["live", "stub", "read_only"]);
/**
 * How a tool runs, by its name in `tc.tool_modes`: `live` as the agent's code runs it, `stub` not
 * run (the caller supplies its recorded output), `read_only` run only if the customer marked it
 * read-only.
 */
export type ToolMode = z.output<typeof ToolModeSchema>;

/**
 * What the adapter does with a tool in `mode`; `isReadOnly` is whether the customer marked the
 * tool read-only.
 */
export function decideTool(mode: ToolMode, isReadOnly: boolean): ToolDecision {
  switch (mode) {
    case "live":
      return "run";
    case "stub":
      return "use_recorded_output";
    case "read_only":
      return isReadOnly ? "run" : "refuse";
  }
}

const EndpointPoolsSchema = z.record(z.string(), z.array(EndpointSchema));
/** `tc.endpoints`: logical model, then the endpoints that serve it. */
export type EndpointPools = z.output<typeof EndpointPoolsSchema>;
const RateLimitsSchema = z.record(z.string(), z.record(z.string(), RateLimitSchema));
/** `tc.rate_limits`: logical model, then priority class, then its limits. */
export type RateLimits = z.output<typeof RateLimitsSchema>;
const PricesSchema = z.record(z.string(), ModelPriceSchema);
/** `tc.prices`: provider model, then its price. */
export type Prices = z.output<typeof PricesSchema>;
const ToolModesSchema = z.record(z.string(), ToolModeSchema);
/** `tc.tool_modes`: tool name, then how it runs. */
export type ToolModes = z.output<typeof ToolModesSchema>;

/**
 * The SDK's own parameters, all under `tc.`, with defaults that change nothing: no pool, no
 * limits, no guards, every tool live. A customer who sets none sees plain calls. Immutable.
 */
export class SdkParameters {
  /** `tc.endpoints`, call-scoped. */
  readonly endpoints = new Parameter(
    "tc.endpoints",
    EndpointPoolsSchema,
    {},
    { isCallScoped: true },
  );
  /**
   * `tc.region`: the regions this replica may use; empty allows every region. The replica's own
   * setting, so not call-scoped.
   */
  readonly region = new Parameter("tc.region", z.array(z.string()), []);
  /** `tc.retry_budget`, call-scoped. */
  readonly retryBudget = new Parameter(
    "tc.retry_budget",
    RetryBudgetSchema,
    RetryBudgetSchema.parse({}),
    { isCallScoped: true },
  );
  /** `tc.rate_limits`, call-scoped. */
  readonly rateLimits = new Parameter(
    "tc.rate_limits",
    RateLimitsSchema,
    {},
    { isCallScoped: true },
  );
  /** `tc.guards`, trace-scoped. */
  readonly guards = new Parameter("tc.guards", GuardsSchema, GuardsSchema.parse({}));
  /** `tc.prices`, call-scoped. */
  readonly prices = new Parameter("tc.prices", PricesSchema, {}, { isCallScoped: true });
  /** `tc.tool_modes`, trace-scoped. */
  readonly toolModes = new Parameter("tc.tool_modes", ToolModesSchema, {});

  /** Every parameter, for a set to declare. */
  get all(): readonly Parameter<unknown>[] {
    return [
      this.endpoints,
      this.region,
      this.retryBudget,
      this.rateLimits,
      this.guards,
      this.prices,
      this.toolModes,
    ] as readonly Parameter<unknown>[];
  }
}

/** The SDK's own parameters, shared: they are immutable. */
export const SDK_PARAMETERS = new SdkParameters();
