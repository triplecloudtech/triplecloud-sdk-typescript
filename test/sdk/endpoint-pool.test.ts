// A call's endpoint pool and retry budget, read from the bundle: the region filter, a retry sent
// elsewhere after a failure, a model without a pool, and a retry storm the budget denies, with what
// each stamps on the call's span.

import { afterEach, beforeEach, expect, test } from "vitest";

import {
  NoEndpointAvailableError,
  RetryBudgetSpentError,
  Runtime,
  TraceId,
  TraceIdentity,
} from "../../src/sdk/index.js";
import { attributes } from "../../src/sdk/telemetry/index.js";
import { CONFIG, Spans, StubDelivery, TestSigner, full, keyListBody, payload } from "./support.js";

const SIGNER = new TestSigner("k1", 1);
// `fast` has an endpoint per region and one in none; `closed` has none enabled. The replica may
// use `eu` only. The budget allows one retry per window without successes, and none per success.
const DOCUMENT = `{
  "parameters": {
    "tc.endpoints": {
      "fast": [
        {"id": "openai-us", "region": "us"},
        {"id": "openai-eu", "region": "eu", "weight": 3},
        {"id": "azure-any"}
      ],
      "closed": [{"id": "off", "enabled": false}]
    },
    "tc.region": ["eu"],
    "tc.retry_budget": {"ratio": 0.0, "min_retries_per_second": 0.1}
  },
  "studies": []
}`;
const ALLOWED = ["openai-eu", "azure-any"];

let service: StubDelivery;
let runtime: Runtime;

beforeEach(async () => {
  service = await StubDelivery.start(keyListBody(SIGNER));
  service.script(full(SIGNER.sign(payload(5, DOCUMENT)), "e5"));
  runtime = new Runtime(await service.startDelivery());
});

afterEach(async () => {
  await service.stop();
});

function identity(seed: number): TraceIdentity {
  return new TraceIdentity({ traceId: TraceId.fromBytes(new Uint8Array(16).fill(seed)) });
}

test("a call is sent within its region and a retry elsewhere after a failure", () => {
  const spans = new Spans();
  const call = runtime.joinTrace(identity(1)).beginCall(CONFIG);

  const [first, retry] = spans.runInSpan("llm", () => {
    const chosen = call.chooseEndpoint("fast");
    if (chosen === undefined) {
      throw new Error("the pool chose no endpoint");
    }
    call.reportEndpoint(chosen, { kind: "failed", status: 503 });
    return [chosen, call.chooseEndpoint("fast", [chosen])] as const;
  });

  expect(ALLOWED).toContain(first);
  expect(ALLOWED).toContain(retry);
  expect(first).not.toBe(retry);
  expect(spans.stamps("llm")[attributes.ENDPOINT_ID]).toBe(retry);

  // The failed endpoint stays ejected for the next call of another trace; it answers once
  // ejected endpoints are all that is left.
  const nextCall = runtime.joinTrace(identity(2)).beginCall(CONFIG);
  const chosen = Array.from({ length: 20 }, () => nextCall.chooseEndpoint("fast"));
  expect(new Set(chosen)).toEqual(new Set([retry]));
  if (retry === undefined) {
    throw new Error("the pool chose no endpoint to retry");
  }
  nextCall.reportEndpoint(retry, { kind: "failed" });
  const bothEjected = nextCall.chooseEndpoint("fast");
  expect(ALLOWED).toContain(bothEjected);
  if (bothEjected !== undefined) {
    nextCall.reportEndpoint(bothEjected, { kind: "answered", quota: {} });
  }
});

test("a model without a pool uses the caller's client and an empty pool is an error", () => {
  const call = runtime.joinTrace(identity(1)).beginCall(CONFIG);

  expect(call.chooseEndpoint("slow")).toBeUndefined();
  expect(() => call.chooseEndpoint("closed")).toThrow(NoEndpointAvailableError);
  expect(() => call.chooseEndpoint("closed")).toThrow(expect.objectContaining({ model: "closed" }));
});

test("the retry budget denies a storm and stamps the denial", () => {
  const spans = new Spans();
  const call = runtime.joinTrace(identity(1)).beginCall(CONFIG);

  const isRetryAllowed = (): boolean => {
    try {
      call.tryRetry();
    } catch (error) {
      if (error instanceof RetryBudgetSpentError) {
        return false;
      }
      throw error;
    }
    return true;
  };

  const outcomes = spans.runInSpan("storm", () => Array.from({ length: 50 }, isRetryAllowed));

  // The bundle's budget: 0.1 retries per second over the window, and nothing per success.
  expect(outcomes).toEqual([true, ...Array<boolean>(49).fill(false)]);
  expect(spans.stamps("storm")[attributes.RETRY_DENIED]).toBe(true);
  // The budget is the replica's: another trace finds it spent too.
  const otherCall = runtime.joinTrace(identity(2)).beginCall(CONFIG);
  expect(() => {
    otherCall.tryRetry();
  }).toThrow(RetryBudgetSpentError);
});
