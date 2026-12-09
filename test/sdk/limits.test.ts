// Token buckets, run guards and tool modes, read from the bundle: a bucket refusing and refilling,
// each guard tripping with what it stamps, the cost of a call, and each tool mode.

import { setTimeout as sleep } from "node:timers/promises";

import { afterEach, expect, test } from "vitest";

import {
  GuardTrippedError,
  RateLimitedError,
  RetryBudgetSpentError,
  RetryGuardTrippedError,
  Runtime,
  TraceId,
  TraceIdentity,
} from "../../src/sdk/index.js";
import { EXPOSURE_EVENT, attributes } from "../../src/sdk/telemetry/index.js";
import {
  CONFIG,
  Spans,
  StubDelivery,
  TestSigner,
  eventsNamed,
  full,
  keyListBody,
  payload,
} from "./support.js";

const SIGNER = new TestSigner("k1", 1);
const PRICED = `
    "tc.prices": {
        "gpt-x": {"input_usd_per_million": 2.0, "output_usd_per_million": 8.0},
        "gpt-y": {
            "input_usd_per_million": 1.0,
            "output_usd_per_million": 1.0,
            "cached_input_usd_per_million": 0.0
        }
    }`;

const services: StubDelivery[] = [];

afterEach(async () => {
  await Promise.all(services.splice(0).map((service) => service.stop()));
});

/** A runtime whose first poll brought a bundle of `document`. */
async function startRuntime(document: string): Promise<Runtime> {
  const service = await StubDelivery.start(keyListBody(SIGNER));
  services.push(service);
  service.script(full(SIGNER.sign(payload(5, document)), "e5"));
  return new Runtime(await service.startDelivery());
}

function documentOf(parameters: string): string {
  return `{"parameters": ${parameters}, "studies": []}`;
}

function identity(seed: number, sessionId?: string): TraceIdentity {
  return new TraceIdentity({
    traceId: TraceId.fromBytes(new Uint8Array(16).fill(seed)),
    sessionId,
  });
}

/** The error `body` throws; fails the test when it returns. */
function thrownBy(body: () => unknown): unknown {
  try {
    body();
  } catch (error) {
    return error;
  }
  throw new Error("expected an error");
}

test("a bucket refuses a call it has no room for and refills", async () => {
  // 600,000 tokens a minute refill 10 a millisecond.
  const runtime = await startRuntime(
    documentOf('{"tc.rate_limits": {"fast": {"interactive": {"tokens_per_minute": 600000}}}}'),
  );
  const call = runtime.joinTrace(identity(1)).beginCall(CONFIG);

  const grant = call.takeCapacity("fast", "interactive", 600_000);
  const refused = thrownBy(() => call.takeCapacity("fast", "interactive", 600_000));
  expect(refused).toBeInstanceOf(RateLimitedError);
  expect(refused).toMatchObject({
    model: "fast",
    priority: "interactive",
    limit: "tokens_per_minute",
  });
  const retryAfterMs = (refused as RateLimitedError).retryAfterMs;
  expect(retryAfterMs).toBeGreaterThan(0);
  expect(retryAfterMs).toBeLessThanOrEqual(60_000);
  const beyondTheLimit = thrownBy(() => call.takeCapacity("fast", "interactive", 600_001));
  expect(beyondTheLimit).toBeInstanceOf(RateLimitedError);
  expect((beyondTheLimit as RateLimitedError).retryAfterMs).toBeUndefined();
  // Another class, and a model without limits, are not this bucket.
  call.settleCapacity(call.takeCapacity("fast", "batch", 600_000), 600_000);
  const unlimited = 2n ** 64n - 1n;
  call.settleCapacity(call.takeCapacity("slow", "interactive", unlimited), unlimited);

  await sleep(20);
  call.settleCapacity(call.takeCapacity("fast", "interactive", 100), 100);

  // The first call used a tenth of its estimate: the rest is back for the next trace's calls.
  call.settleCapacity(grant, 60_000);
  const nextCall = runtime.joinTrace(identity(2)).beginCall(CONFIG);
  nextCall.settleCapacity(nextCall.takeCapacity("fast", "interactive", 500_000), 500_000);
});

test("the steps guard refuses the call past it and stamps it", async () => {
  const runtime = await startRuntime(documentOf('{"tc.guards": {"max_steps": 2}}'));
  const spans = new Spans();
  const scope = runtime.joinTrace(identity(1));

  expect(scope.beginCall(CONFIG).callSequence).toBe(0);
  expect(scope.beginCall(CONFIG).callSequence).toBe(1);

  spans.runInSpan("third", () => {
    expect(() => scope.beginCall(CONFIG)).toThrow(new GuardTrippedError("max_steps"));
  });

  expect(spans.stamps("third")[attributes.GUARD_TRIPPED]).toBe("max_steps");
  // A refused call takes no number: the guard stays tripped, and the trace's steps stay two.
  expect(() => scope.beginCall(CONFIG)).toThrow(GuardTrippedError);
  // A config the bundle does not hold has no guards.
  expect(scope.beginCall("unknown-agent").callSequence).toBe(2);
  expect(runtime.joinTrace(identity(2)).beginCall(CONFIG).callSequence).toBe(0);
});

test("the retries guard refuses a call's retry past it and stamps it", async () => {
  const runtime = await startRuntime(
    documentOf(`{
      "tc.guards": {"max_retries_per_call": 2},
      "tc.retry_budget": {"ratio": 0.0, "min_retries_per_second": 100.0}
    }`),
  );
  const spans = new Spans();
  const scope = runtime.joinTrace(identity(1));
  const call = scope.beginCall(CONFIG);

  spans.runInSpan("call", () => {
    call.tryRetry();
    call.tryRetry();
    const denied = thrownBy(() => {
      call.tryRetry();
    });
    expect(denied).toBeInstanceOf(RetryGuardTrippedError);
    expect(denied).toMatchObject({ guard: "max_retries_per_call" });
  });

  const stamps = spans.stamps("call");
  expect(stamps[attributes.GUARD_TRIPPED]).toBe("max_retries_per_call");
  expect(stamps).not.toHaveProperty([attributes.RETRY_DENIED]);
  // The next call of the trace has retries of its own.
  scope.beginCall(CONFIG).tryRetry();
});

test("a retry the budget denies is not counted against the guard", async () => {
  const runtime = await startRuntime(
    documentOf(`{
      "tc.guards": {"max_retries_per_call": 1},
      "tc.retry_budget": {"ratio": 0.0, "min_retries_per_second": 0.0}
    }`),
  );
  const call = runtime.joinTrace(identity(1)).beginCall(CONFIG);

  for (let attempt = 0; attempt < 3; attempt += 1) {
    expect(() => {
      call.tryRetry();
    }).toThrow(RetryBudgetSpentError);
  }
});

test("the run cost guard trips on the cost the trace reported", async () => {
  const runtime = await startRuntime(
    documentOf(`{"tc.guards": {"max_run_cost_usd": 0.01}, ${PRICED}}`),
  );
  const spans = new Spans();
  const scope = runtime.joinTrace(identity(1));
  const call = scope.beginCall(CONFIG);

  // 1,000 input and 1,000 output tokens of gpt-x: 0.002 + 0.008.
  const cost = spans.runInSpan("call", () =>
    call.recordUsage({ providerModel: "gpt-x", inputTokens: 1_000, outputTokens: 1_000 }),
  );

  expect(cost).toBe(0.01);
  const stamps = spans.stamps("call");
  expect(stamps[attributes.COST_USD]).toBe(0.01);
  expect(stamps).not.toHaveProperty([attributes.PRICE_UNKNOWN]);
  expect(() => scope.beginCall(CONFIG)).toThrow(new GuardTrippedError("max_run_cost_usd"));
  // The guard is the trace's: another trace of the agent begins.
  runtime.joinTrace(identity(2)).beginCall(CONFIG);
});

test("a model without a price costs nothing and says so", async () => {
  const runtime = await startRuntime(
    documentOf(`{"tc.guards": {"max_run_cost_usd": 0.000001}, ${PRICED}}`),
  );
  const spans = new Spans();
  const scope = runtime.joinTrace(identity(1));
  const call = scope.beginCall(CONFIG);

  const costs = spans.runInSpan("call", () => [
    call.recordUsage({ providerModel: "gpt-unknown", inputTokens: 1e6, outputTokens: 1e6 }),
    call.recordUsage({
      providerModel: "gpt-y",
      inputTokens: 0,
      outputTokens: 0,
      cachedInputTokens: 1e6,
    }),
  ]);

  expect(costs).toEqual([undefined, 0]);
  expect(spans.stamps("call")[attributes.PRICE_UNKNOWN]).toBe(true);
  scope.beginCall(CONFIG);
});

test("the hourly cost guard trips for the agent across its traces", async () => {
  const runtime = await startRuntime(
    documentOf(`{"tc.guards": {"max_hourly_cost_usd": 0.02}, ${PRICED}}`),
  );
  const spans = new Spans();
  for (const seed of [1, 2]) {
    const call = runtime.joinTrace(identity(seed)).beginCall(CONFIG);
    call.recordUsage({ providerModel: "gpt-x", inputTokens: 1_000, outputTokens: 1_000 });
  }
  const scope = runtime.joinTrace(identity(3));

  spans.runInSpan("call", () => {
    expect(() => scope.beginCall(CONFIG)).toThrow(new GuardTrippedError("max_hourly_cost_usd"));
  });

  expect(spans.stamps("call")[attributes.GUARD_TRIPPED]).toBe("max_hourly_cost_usd");
  // The cost is the agent's: another agent on the replica begins.
  scope.beginCall("unknown-agent");
});

test("each tool mode decides what the adapter does", async () => {
  const runtime = await startRuntime(
    documentOf('{"tc.tool_modes": {"search": "live", "payments": "stub", "files": "read_only"}}'),
  );
  const scope = runtime.joinTrace(identity(1));
  const call = scope.beginCall(CONFIG);

  expect(call.decideTool("search", { isReadOnly: false })).toBe("run");
  expect(call.decideTool("payments", { isReadOnly: true })).toBe("use_recorded_output");
  expect(call.decideTool("files", { isReadOnly: true })).toBe("run");
  expect(call.decideTool("files", { isReadOnly: false })).toBe("refuse");
  expect(call.decideTool("calendar", { isReadOnly: false })).toBe("run");
  // A config the bundle does not hold runs every tool live.
  const unknown = scope.beginCall("unknown-agent");
  expect(unknown.decideTool("payments", { isReadOnly: false })).toBe("run");
});

test("a study of the guards records its exposure when the call begins", async () => {
  const runtime = await startRuntime(`{
    "parameters": {},
    "studies": [
      {"name": "short-runs", "unit": "session", "layer": "guards", "salt": "guards-v1",
       "fallback": {"exclude": true},
       "arms": [{"name": "one-step", "slots": [0, 10000],
                 "parameters": {"tc.guards": {"max_steps": 1}}}]}
    ]
  }`);
  const spans = new Spans();
  const scope = runtime.joinTrace(identity(1, "session-1"));

  spans.runInSpan("call", () => scope.beginCall(CONFIG));

  const exposures = eventsNamed(spans.finished("call"), EXPOSURE_EVENT);
  expect(exposures.map((exposure) => exposure[attributes.FEATURE_FLAG_KEY])).toEqual([
    "support-agent/short-runs",
  ]);
  expect(() => scope.beginCall(CONFIG)).toThrow(new GuardTrippedError("max_steps"));
});
