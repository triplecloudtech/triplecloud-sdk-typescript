// What the runtime writes into OpenTelemetry, received by in-memory exporters: exposures and
// defaulted parameters as span events, the stamps of an LLM call span, the ticket that did not fit
// in Baggage, and evaluation results as log records.

import { context, trace, type SpanContext } from "@opentelemetry/api";
import {
  InMemoryLogRecordExporter,
  LoggerProvider,
  SimpleLogRecordProcessor,
} from "@opentelemetry/sdk-logs";
import { afterEach, beforeEach, expect, test } from "vitest";
import { z } from "zod";

import {
  BundleDelivery,
  MAX_BAGGAGE_TICKET_BYTES,
  Parameter,
  Runtime,
  TraceId,
  TraceIdentity,
} from "../../src/sdk/index.js";
import { attributes } from "../../src/sdk/telemetry/index.js";
import {
  ENVIRONMENT,
  EXPIRES_AT,
  NOW,
  SDK_KEY,
  Spans,
  StubDelivery,
  TestSigner,
  WORKSPACE_ID,
  eventsNamed,
  full,
  keyListBody,
  payload,
  readNow,
} from "./support.js";

const CONFIG = "support-agent";
// A session study on `tone` whose one arm takes every slot, a call study on `temperature` whose
// one arm takes every slot, and `model`, which no study overrides.
const DOCUMENT = `{
  "parameters": {"tone": "long", "temperature": 0.2, "model": "base", "max_tokens": "many"},
  "studies": [
    {"name": "tone", "unit": "session", "layer": "writer", "salt": "tone-v1",
     "fallback": {"exclude": true},
     "arms": [{"name": "short", "slots": [0, 10000], "parameters": {"tone": "short"}}]},
    {"name": "per-call", "unit": "llm_request", "layer": "calls", "salt": "calls-v1",
     "fallback": {"exclude": true},
     "arms": [{"name": "hot", "slots": [0, 10000], "parameters": {"temperature": 1.5}}]}
  ]
}`;
// The hex SHA-256 of `<workspace>:<unit>:<id>` for the stub's workspace, the Rust SDK's constants.
const SESSION_4_CONTEXT_ID = "7256bc6c7e70b968b4eb0136b7e7a503bdfbe8ea33fad25a4a88e9b823a33c91";
const FIRST_CALL_CONTEXT_ID = "f60fb93b3f4457322bcf7822c45cb54cffaadfb80ec38c9738251ca3b5c0df73";
const TRACE_ID = TraceId.fromHex("1".repeat(32));
const SIGNER = new TestSigner("k1", 1);
const DAY_MS = 86_400_000;

let service: StubDelivery;

beforeEach(async () => {
  service = await StubDelivery.start(keyListBody(SIGNER));
  service.script(full(SIGNER.sign(payload(5, DOCUMENT)), "e5"));
});

afterEach(async () => {
  await service.stop();
});

async function startRuntime(): Promise<Runtime> {
  return new Runtime(await service.startDelivery());
}

function startSafeModeRuntime(): Promise<BundleDelivery> {
  return BundleDelivery.start({
    baseUrl: "http://127.0.0.1:9",
    sdkKey: SDK_KEY,
    workspaceId: WORKSPACE_ID,
    environment: ENVIRONMENT,
    clock: readNow,
  });
}

test("an arm is exposed once per trace and a per-call arm once per call", async () => {
  const runtime = await startRuntime();
  const spans = new Spans();
  const scope = runtime.joinTrace(new TraceIdentity({ traceId: TRACE_ID, sessionId: "session-4" }));
  const tone = new Parameter("tone", z.string(), "");
  const temperature = new Parameter("temperature", z.number(), 0);
  const model = new Parameter("model", z.string(), "");

  spans.runInSpan("first", () => {
    const call = scope.beginCall(CONFIG);
    call.stampSpan();
    expect(call.read(tone).value).toBe("short");
    expect(call.read(tone).value).toBe("short");
    expect(call.read(temperature).value).toBe(1.5);
    expect(call.read(model).value).toBe("base");
  });
  spans.runInSpan("second", () => {
    const call = scope.beginCall(CONFIG);
    expect(call.read(tone).value).toBe("short");
    expect(call.read(temperature).value).toBe(1.5);
  });

  const exposures = eventsNamed(spans.finished("first"), "feature_flag.evaluation");
  // Tone once, per-call once, model never.
  expect(exposures).toEqual(
    [
      ["support-agent/tone", "short", "session", SESSION_4_CONTEXT_ID],
      ["support-agent/per-call", "hot", "llm_request", FIRST_CALL_CONTEXT_ID],
    ].map(([key, variant, unit, contextId]): unknown =>
      expect.objectContaining({
        [attributes.FEATURE_FLAG_KEY]: key,
        [attributes.FEATURE_FLAG_VARIANT]: variant,
        [attributes.UNIT]: unit,
        [attributes.STUDY_REASON]: "assigned",
        [attributes.FEATURE_FLAG_CONTEXT_ID]: contextId,
        [attributes.FEATURE_FLAG_PROVIDER]: "triplecloud",
        [attributes.FEATURE_FLAG_VERSION]: "v5",
        [attributes.BUNDLE_SERIAL]: 5,
      }),
    ),
  );
  // The raw unit id never leaves the process.
  for (const exposure of exposures) {
    expect(Object.values(exposure).map(String).join("\n")).not.toContain("session-4");
  }
  // The second call is a unit of its own for the per-call study, so it is exposed again; the
  // session study is exposed once per trace.
  const secondExposures = eventsNamed(spans.finished("second"), "feature_flag.evaluation");
  expect(secondExposures).toHaveLength(1);
  expect(secondExposures[0]?.[attributes.FEATURE_FLAG_KEY]).toBe("support-agent/per-call");
  expect(secondExposures[0]?.[attributes.FEATURE_FLAG_CONTEXT_ID]).not.toBe(FIRST_CALL_CONTEXT_ID);
});

test("a call in a baseline arm that overrides nothing is exposed", async () => {
  // `control` holds all slots but the last, so the session lands in it.
  const document = `{
    "parameters": {"tone": "long"},
    "studies": [
      {"name": "tone", "unit": "session", "layer": "writer", "salt": "tone-v1",
       "fallback": {"exclude": true},
       "arms": [
         {"name": "control", "slots": [0, 9999], "parameters": {}},
         {"name": "short", "slots": [9999, 10000], "parameters": {"tone": "short"}}
       ]}
    ]
  }`;
  const stub = await StubDelivery.start(keyListBody(SIGNER));
  stub.script(full(SIGNER.sign(payload(5, document)), "e5"));
  const spans = new Spans();
  try {
    const runtime = new Runtime(await stub.startDelivery());
    const scope = runtime.joinTrace(
      new TraceIdentity({ traceId: TRACE_ID, sessionId: "session-4" }),
    );

    spans.runInSpan("call", () => {
      const call = scope.beginCall(CONFIG);
      const served = call.served;
      expect(served?.kind).toBe("evaluated");
      if (served?.kind === "evaluated") {
        expect(served.studies[0]?.arm?.name).toBe("control");
      }
      expect(call.read(new Parameter("tone", z.string(), "")).value).toBe("long");
      call.read(new Parameter("unrelated", z.int(), 0));
    });
  } finally {
    await stub.stop();
  }

  const exposures = eventsNamed(spans.finished("call"), "feature_flag.evaluation");
  expect(exposures).toHaveLength(1);
  expect(exposures[0]?.[attributes.FEATURE_FLAG_VARIANT]).toBe("control");
  expect(exposures[0]?.[attributes.FEATURE_FLAG_CONTEXT_ID]).toBe(SESSION_4_CONTEXT_ID);
});

test("an arm kept by the session ticket is exposed as from_ticket", async () => {
  const runtime = await startRuntime();
  const spans = new Spans();
  const tone = new Parameter("tone", z.string(), "");
  const first = runtime.joinTrace(new TraceIdentity({ traceId: TRACE_ID, sessionId: "session-4" }));
  first.beginCall(CONFIG);
  const nextTurn = runtime.joinTrace(
    new TraceIdentity({
      traceId: TraceId.fromHex("2".repeat(32)),
      sessionId: "session-4",
      ticket: first.ticket,
    }),
  );

  spans.runInSpan("turn", () => nextTurn.beginCall(CONFIG).read(tone));

  const exposures = eventsNamed(spans.finished("turn"), "feature_flag.evaluation");
  expect(exposures).toHaveLength(1);
  expect(exposures[0]?.[attributes.STUDY_REASON]).toBe("from_ticket");
  expect(exposures[0]?.[attributes.FEATURE_FLAG_CONTEXT_ID]).toBe(SESSION_4_CONTEXT_ID);
});

test("a default served for a reason worth seeing is recorded with it", async () => {
  const runtime = await startRuntime();
  const spans = new Spans();
  const scope = runtime.joinTrace(new TraceIdentity({ traceId: TRACE_ID }));

  spans.runInSpan("call", () => {
    const call = scope.beginCall(CONFIG);
    // The document says "many"; the code declares a number.
    expect(call.read(new Parameter("max_tokens", z.int(), 256)).value).toBe(256);
    expect(call.read(new Parameter("unset", z.int(), 1)).value).toBe(1);
    const other = scope.beginCall("unknown-agent");
    expect(other.read(new Parameter("tone", z.string(), "")).value).toBe("");
  });

  const defaulted = eventsNamed(spans.finished("call"), "tc.parameter.defaulted").map((event) => [
    event[attributes.CONFIG_NAME],
    event[attributes.PARAMETER_NAME],
    event[attributes.PARAMETER_REASON],
  ]);
  expect(defaulted).toEqual([
    [CONFIG, "max_tokens", "override_mismatch"],
    ["unknown-agent", "tone", "not_in_bundle"],
  ]);
});

test("an LLM call span is stamped with what the call was served", async () => {
  const runtime = await startRuntime();
  const spans = new Spans();
  const scope = runtime.joinTrace(new TraceIdentity({ traceId: TRACE_ID }));

  for (const name of ["first", "second"]) {
    spans.runInSpan(name, () => {
      scope.beginCall(CONFIG).stampSpan();
    });
  }

  expect(spans.stamps("second")).toEqual({
    [attributes.CONFIG_NAME]: CONFIG,
    [attributes.CONFIG_VERSION]: "v5",
    [attributes.BUNDLE_SERIAL]: 5,
    [attributes.ROLLOUT_STAGE]: ENVIRONMENT,
    [attributes.LIMIT_STEP]: 2,
    [attributes.KILLED]: false,
    [attributes.BUNDLE_EXPIRED]: false,
    [attributes.SAFE_MODE]: false,
  });
});

test("a call in safe mode is stamped without a bundle", async () => {
  const runtime = new Runtime(await startSafeModeRuntime());
  const spans = new Spans();
  const scope = runtime.joinTrace(new TraceIdentity({ traceId: TRACE_ID }));

  spans.runInSpan("call", () => {
    const decision = scope.beginCall(CONFIG);
    decision.stampSpan();
    decision.read(new Parameter("tone", z.string(), ""));
  });

  const span = spans.finished("call");
  expect(span.attributes).toEqual({
    [attributes.CONFIG_NAME]: CONFIG,
    [attributes.LIMIT_STEP]: 1,
    [attributes.KILLED]: false,
    [attributes.SAFE_MODE]: true,
  });
  // Safe mode is in the stamps and the status; a read records nothing more.
  expect(span.events).toEqual([]);
});

test("a bundle held past its expiry is stamped expired and still served", async () => {
  let now = NOW;
  const runtime = new Runtime(await service.startDelivery({ clock: () => now }));
  const spans = new Spans();
  const scope = runtime.joinTrace(new TraceIdentity({ traceId: TRACE_ID }));
  // A day past every test bundle's expiry.
  now = new Date(EXPIRES_AT.getTime() + DAY_MS);

  const temperature = spans.runInSpan("late", () => {
    const call = scope.beginCall(CONFIG);
    call.stampSpan();
    return call.read(new Parameter("temperature", z.number(), 0)).value;
  });

  expect(temperature).toBe(1.5);
  expect(spans.stamps("late")[attributes.BUNDLE_EXPIRED]).toBe(true);
});

test("a ticket too large for Baggage is recorded on the span", async () => {
  const runtime = await startRuntime();
  const spans = new Spans();
  const scope = runtime.joinTrace(
    new TraceIdentity({ traceId: TRACE_ID, ticket: "t".repeat(MAX_BAGGAGE_TICKET_BYTES + 1) }),
  );

  spans.runInSpan("handoff", () => scope.contextWithTicket(context.active()));
  spans.runInSpan("no-ticket", () =>
    runtime
      .joinTrace(new TraceIdentity({ traceId: TraceId.fromHex("3".repeat(32)) }))
      .contextWithTicket(),
  );

  expect(spans.stamps("handoff")[attributes.TICKET_PROPAGATED]).toBe(false);
  expect(spans.stamps("no-ticket")).not.toHaveProperty([attributes.TICKET_PROPAGATED]);
});

test("an evaluation result is a log record tied to the current span", async () => {
  const logs = new InMemoryLogRecordExporter();
  const loggerProvider = new LoggerProvider({
    processors: [new SimpleLogRecordProcessor({ exporter: logs })],
  });
  const runtime = new Runtime(await service.startDelivery(), {
    evaluationLogger: loggerProvider.getLogger("triplecloud"),
  });
  const spans = new Spans();

  const spanContext = spans.runInSpan("judged", (): SpanContext | undefined => {
    runtime.recordEvaluation({
      name: "helpfulness",
      score: 0.8,
      label: "pass",
      explanation: "answered the question",
    });
    runtime.recordEvaluation({ name: "toxicity" });
    return trace.getActiveSpan()?.spanContext();
  });

  const records = logs.getFinishedLogRecords();
  expect(records).toHaveLength(2);
  expect(records[0]?.eventName).toBe("gen_ai.evaluation.result");
  expect(records[0]?.attributes).toEqual({
    [attributes.EVALUATION_NAME]: "helpfulness",
    [attributes.EVALUATION_SCORE_VALUE]: 0.8,
    [attributes.EVALUATION_SCORE_LABEL]: "pass",
    [attributes.EVALUATION_EXPLANATION]: "answered the question",
  });
  expect(spanContext).toBeDefined();
  expect(records[0]?.spanContext?.traceId).toBe(spanContext?.traceId);
  expect(records[0]?.spanContext?.spanId).toBe(spanContext?.spanId);
  expect(records[1]?.attributes).toEqual({ [attributes.EVALUATION_NAME]: "toxicity" });
});

test("without a span or a logger the decision still applies", async () => {
  const runtime = await startRuntime();
  const scope = runtime.joinTrace(new TraceIdentity({ traceId: TRACE_ID }));

  const call = scope.beginCall(CONFIG);
  call.stampSpan();
  runtime.recordEvaluation({ name: "helpfulness", score: 1 });

  expect(call.read(new Parameter("temperature", z.number(), 0)).value).toBe(1.5);
});
