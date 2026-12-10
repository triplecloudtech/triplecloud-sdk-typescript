// Parameters as code declares them: the reads a call is served from its decision, the refused
// declarations, and the schema the customer's CI publishes, checked as the control plane checks
// it.

import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, test } from "vitest";
import { z } from "zod";

import { RequestContext, Snapshot } from "../../src/evaluator/index.js";
import {
  DuplicateNameError,
  EmptyNameError,
  Parameter,
  ParameterSet,
  RESERVED_PREFIX,
  ReservedNameError,
  SCHEMA_DIALECT,
  SDK_PARAMETERS,
  UnrepresentableSchemaError,
  UnserializableDefaultError,
  decideTool,
  type DeclarationError,
  type ServedConfig,
  type ToolDecision,
  type ToolMode,
  type ValueSource,
} from "../../src/sdk/index.js";
import { CONFIG, payload } from "./support.js";

const Sampling = z.object({ temperature: z.number(), top_p: z.number() });

/** What a call is served for `support-agent` from a bundle whose document is `document`. */
function served(document: string): ServedConfig {
  const snapshot = Snapshot.fromPayload(payload(3, document));
  const outcome = snapshot.evaluate([CONFIG], new RequestContext()).configs[0]?.outcome;
  if (outcome === undefined) {
    throw new Error("the decision answers no config");
  }
  return outcome;
}

function defaulted(reason: string): ValueSource {
  return { kind: "default", reason } as ValueSource;
}

const TEMPERATURE = new Parameter("temperature", z.number(), 0.2, { isCallScoped: true });
const EVALUATED = served('{"parameters": {"temperature": 0.9, "model": 7}, "studies": []}');

describe("a read serves the override or the default with its reason", () => {
  test.each<[string, ServedConfig | undefined, number, ValueSource]>([
    ["no decision", undefined, 0.2, defaulted("no_decision")],
    ["not in bundle", { kind: "not_in_bundle" }, 0.2, defaulted("not_in_bundle")],
    ["invalid document", served('{"parameters": 1}'), 0.2, defaulted("invalid_document")],
    ["overridden", EVALUATED, 0.9, { kind: "override" }],
  ])("%s", (_, decision, value, source) => {
    expect(TEMPERATURE.read(decision)).toEqual({ value, source });
  });
});

test("a parameter the decision does not override reads its default", () => {
  expect(new Parameter("max_tokens", z.int(), 512).read(EVALUATED)).toEqual({
    value: 512,
    source: defaulted("not_overridden"),
  });
});

describe("an override that does not read into the declared type serves the default", () => {
  test.each<[string, z.ZodType, unknown, string]>([
    // The document says `model` is a number; the code now declares a string.
    ["a number for a string", z.string(), "gpt-5", '{"model": 7}'],
    // Strict reads: a number written as text, a string for a bool, null for an integer.
    ["a number written as text", z.number(), 0.5, '{"model": "0.9"}'],
    ["a string for a boolean", z.boolean(), false, '{"model": "true"}'],
    ["null for an integer", z.int(), 3, '{"model": null}'],
    ["a fraction for an integer", z.int(), 3, '{"model": 1.5}'],
  ])("%s", (_, valueType, defaultValue, override) => {
    const decision = served(`{"parameters": ${override}, "studies": []}`);

    expect(new Parameter("model", valueType, defaultValue).read(decision)).toEqual({
      value: defaultValue,
      source: defaulted("override_mismatch"),
    });
  });
});

test("an integer written with a fraction reads as the integer", () => {
  // JSON in JavaScript keeps no trace of how a number was written; the Rust reader refuses it.
  const read = new Parameter("model", z.int(), 3).read(
    served('{"parameters": {"model": 1.0}, "studies": []}'),
  );

  expect(read).toEqual({ value: 1, source: { kind: "override" } });
});

test("an integer override reads into a number parameter", () => {
  const read = TEMPERATURE.read(served('{"parameters": {"temperature": 1}, "studies": []}'));

  expect(read).toEqual({ value: 1, source: { kind: "override" } });
});

test("a read of a structured parameter takes the whole override", () => {
  const decision = served(
    '{"parameters": {"sampling": {"temperature": 0.7, "top_p": 0.5}}, "studies": []}',
  );
  const sampling = new Parameter("sampling", Sampling, { temperature: 0.2, top_p: 1.0 });

  expect(sampling.read(decision)).toEqual({
    value: { temperature: 0.7, top_p: 0.5 },
    source: { kind: "override" },
  });
});

test("a served config keeps the version and what each study did", () => {
  const decision = served(
    '{"parameters": {"temperature": 0.2}, "studies": [{' +
      '"name": "hot", "unit": "trace", "layer": "calls", "salt": "s",' +
      '"fallback": {"exclude": true},' +
      '"arms": [{"name": "hot", "slots": [0, 10000], "parameters": {"temperature": 1.5}}]' +
      "}]}",
  );

  expect(decision.kind).toBe("evaluated");
  if (decision.kind !== "evaluated") {
    return;
  }
  expect(decision.versionId).toBe("v3");
  expect(decision.isPinned).toBe(false);
  expect(decision.studies).toHaveLength(1);
  // The request names no trace, and the study excludes requests without its unit.
  expect(decision.studies[0]?.study.name).toBe("hot");
  expect(decision.studies[0]?.arm).toBeUndefined();
});

describe("a declaration is refused for an empty, reserved or repeated name", () => {
  test.each<[string, new (...args: never[]) => DeclarationError]>([
    ["", EmptyNameError],
    ["tc.endpoints", ReservedNameError],
    ["tc.mine", ReservedNameError],
    ["temperature", DuplicateNameError],
  ])("%j", (name, error) => {
    const parameterSet = new ParameterSet(CONFIG).declare(TEMPERATURE);

    expect(() => parameterSet.declare(new Parameter(name, z.number(), 1))).toThrow(error);
  });
});

test("only the reserved prefix is reserved", () => {
  const parameterSet = new ParameterSet(CONFIG).declare(
    new Parameter("router.tc.weight", z.number(), 1),
  );

  expect(parameterSet.declares("router.tc.weight")).toBe(true);
});

test("a default that does not serialize is refused", () => {
  const parameterSet = new ParameterSet(CONFIG);

  expect(() => parameterSet.declare(new Parameter("opaque", z.unknown(), 10n))).toThrow(
    UnserializableDefaultError,
  );
  expect(() => parameterSet.declare(new Parameter("nothing", z.unknown(), undefined))).toThrow(
    UnserializableDefaultError,
  );
  expect(parameterSet.declares("opaque")).toBe(false);
});

test("a type without a JSON Schema needs one given", () => {
  const parameterSet = new ParameterSet(CONFIG);
  const custom = z.custom<string>((value) => typeof value === "string");

  expect(() => parameterSet.declare(new Parameter("custom", custom, "a"))).toThrow(
    UnrepresentableSchemaError,
  );
  parameterSet.declare(new Parameter("custom", custom, "a", { schema: { type: "string" } }));
  expect(parameterSet.declares("custom")).toBe(true);
});

test("a prompt must be text", () => {
  expect(() => new Parameter("prompt.system", z.int(), 1, { isPrompt: true })).toThrow(TypeError);
});

test("every set declares the sdk parameters", () => {
  const names = new ParameterSet(CONFIG).names;

  expect(names).toEqual([
    "tc.endpoints",
    "tc.guards",
    "tc.prices",
    "tc.rate_limits",
    "tc.region",
    "tc.retry_budget",
    "tc.tool_modes",
  ]);
  expect(names.every((name) => name.startsWith(RESERVED_PREFIX))).toBe(true);
});

test("the sdk parameters read their shapes from a bundle", () => {
  const decision = served(
    '{"parameters": {"tc.endpoints": {"fast": [{"id": "east", "weight": 3, ' +
      '"region": "us"}, {"id": "west", "region": null}]}, ' +
      '"tc.tool_modes": {"search": "read_only"}, ' +
      '"tc.guards": {"max_steps": 4, "unknown_guard": 1}}, "studies": []}',
  );

  const pools = SDK_PARAMETERS.endpoints.read(decision);
  const modes = SDK_PARAMETERS.toolModes.read(decision);
  const guards = SDK_PARAMETERS.guards.read(decision);

  expect(pools.value).toEqual({
    fast: [
      { id: "east", weight: 3, region: "us", enabled: true },
      { id: "west", weight: 1, region: undefined, enabled: true },
    ],
  });
  expect(modes.value).toEqual({ search: "read_only" });
  // A field the code does not know is skipped, as the Rust SDK's reader skips it.
  expect(guards.value.max_steps).toBe(4);
  expect(guards.value.max_run_cost_usd).toBeUndefined();
});

describe("a tool mode decides what the adapter does", () => {
  test.each<[ToolMode, boolean, ToolDecision]>([
    ["live", false, "run"],
    ["stub", true, "use_recorded_output"],
    ["read_only", true, "run"],
    ["read_only", false, "refuse"],
  ])("%s, read-only %s", (mode, isReadOnly, decision) => {
    expect(decideTool(mode, isReadOnly)).toBe(decision);
  });
});

function exportedSet(): ParameterSet {
  return new ParameterSet(CONFIG)
    .declare(TEMPERATURE)
    .declare(new Parameter("prompt.system", z.string(), "You help.", { isPrompt: true }))
    .declare(new Parameter("sampling", Sampling, { temperature: 0.2, top_p: 1.0 }))
    .declare(new Parameter("tone", z.string(), "short", { schema: { enum: ["short", "long"] } }))
    .declare(new Parameter("mode", z.enum(["fast", "slow"]), "fast"));
}

function compileExported(): ReturnType<Ajv2020["compile"]> {
  const ajv = new Ajv2020({ strict: true });
  ajv.addKeyword("x-call-scoped");
  ajv.addKeyword("x-prompt");
  return ajv.compile(exportedSet().exportSchema());
}

function readProperties(schema: Record<string, unknown>): Record<string, Record<string, unknown>> {
  return schema.properties as Record<string, Record<string, unknown>>;
}

test("an exported schema carries defaults and markers", () => {
  const schema = exportedSet().exportSchema();

  expect(schema.$schema).toBe(SCHEMA_DIALECT);
  expect(schema.title).toBe(CONFIG);
  expect(schema.type).toBe("object");
  const properties = readProperties(schema);
  expect(Object.keys(properties)).toHaveLength(12);
  expect(properties.temperature).toEqual({
    type: "number",
    default: 0.2,
    "x-call-scoped": true,
  });
  expect(properties["prompt.system"]).toEqual({
    type: "string",
    default: "You help.",
    "x-prompt": true,
  });
  expect(properties.tone).toEqual({ enum: ["short", "long"], default: "short" });
  expect(properties.sampling?.default).toEqual({ temperature: 0.2, top_p: 1.0 });
  expect(properties["tc.endpoints"]?.["x-call-scoped"]).toBe(true);
  expect(properties["tc.region"]).not.toHaveProperty("x-call-scoped");
  expect(properties["tc.guards"]).not.toHaveProperty("x-call-scoped");
  // Optional fields with no value are left out of a default, as the Rust SDK writes them.
  expect(properties["tc.guards"]?.default).toEqual({});
});

test("an exported schema passes the publish rules and validates its own defaults", () => {
  const schema = exportedSet().exportSchema();
  const validate = compileExported();

  for (const [name, property] of Object.entries(readProperties(schema))) {
    expect(property, name).toHaveProperty("default");
    expect(validate({ [name]: property.default }), name).toBe(true);
  }
});

describe("an exported schema refuses an override of the wrong shape", () => {
  test.each<[string, unknown, boolean]>([
    ["temperature", "hot", false],
    ["tone", "medium", false],
    ["mode", "medium", false],
    ["sampling", { temperature: 1.0 }, false],
    ["tc.tool_modes", { search: "sometimes" }, false],
    ["tc.tool_modes", { search: "read_only" }, true],
    ["tc.endpoints", { fast: [{ id: "openai-east", weight: 3 }] }, true],
    ["tc.endpoints", { fast: [{ weight: 3 }] }, false],
    ["tc.endpoints", { fast: [{ id: "openai-east", weight: -1 }] }, false],
  ])("%s = %j", (name, value, isValid) => {
    expect(compileExported()({ [name]: value })).toBe(isValid);
  });
});
