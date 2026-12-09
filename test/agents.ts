// What the adapters' tests share: the agent's config, prompts and fake model's usage, the sample
// scenario's document, and replicas started against a stub delivery service.

import type { ReadableSpan } from "@opentelemetry/sdk-trace";
import { expect } from "vitest";

import { Runtime } from "../src/sdk/index.js";
import { EXPOSURE_EVENT, attributes } from "../src/sdk/telemetry/index.js";
import {
  StubDelivery,
  TestSigner,
  eventsNamed,
  full,
  keyListBody,
  payload,
} from "./sdk/support.js";

/** The agent's config: the stub's bundles carry one config of this name. */
export const CONFIG = "support-agent";
export const SIGNER = new TestSigner("k1", 1);
export const TICKET_KEY = new Uint8Array(32).fill(7);
export const SESSION = "session-1";
/** The model the fake reports it is, the key of `tc.prices`. */
export const FAKE_MODEL = "fake-gpt-1";
/** The input tokens of each answer of the fake. */
export const INPUT_TOKENS = 1_000;
/** The output tokens of each answer of the fake. */
export const OUTPUT_TOKENS = 100;

export const DEFAULT_PROMPT = "You are a support agent.";
export const CONCISE_PROMPT = "You are a support agent. Answer in one sentence.";
export const FRIENDLY_PROMPT = "You are a support agent. Answer warmly.";

/** A document of `parameters` and no study. */
export function documentOf(parameters: string): string {
  return `{"parameters": ${parameters}, "studies": []}`;
}

/**
 * The sample's document: arm `concise` of the prompt study owns slots `[0, conciseEnd)` and
 * `friendly` the rest; the temperature study splits calls in half. With the stub's workspace and
 * salt `tone-v1`, `session-1` lands in slot 5677, so it is `friendly` at 5000 and `concise` once
 * the ramp reaches 9000.
 */
export function sampleDocument(conciseEnd: number): string {
  const end = String(conciseEnd);
  return `{
    "parameters": {
      "system_prompt": "${DEFAULT_PROMPT}",
      "tc.prices": {"${FAKE_MODEL}": {"input_usd_per_million": 2.0, "output_usd_per_million": 8.0}}
    },
    "studies": [
      {"name": "prompt", "unit": "session", "layer": "prompt", "salt": "tone-v1",
       "fallback": {"exclude": true},
       "arms": [
         {"name": "concise", "slots": [0, ${end}],
          "parameters": {"system_prompt": "${CONCISE_PROMPT}"}},
         {"name": "friendly", "slots": [${end}, 10000],
          "parameters": {"system_prompt": "${FRIENDLY_PROMPT}"}}
       ]},
      {"name": "temperature", "unit": "llm_request", "layer": "sampling",
       "salt": "temperature-v1", "fallback": {"exclude": true},
       "arms": [
         {"name": "cool", "slots": [0, 5000], "parameters": {"temperature": 0.2}},
         {"name": "warm", "slots": [5000, 10000], "parameters": {"temperature": 0.9}}
       ]}
    ]
  }`;
}

/** A stub service and the runtime of a replica started against it. */
export interface Replica {
  readonly service: StubDelivery;
  readonly runtime: Runtime;
}

/** The stub delivery services a test starts, stopped by `stop`. */
export class Services {
  readonly #services: StubDelivery[] = [];

  /** A stub whose first poll brings bundle `serial` of `document`, and a runtime started on it. */
  async startRuntime(
    document: string,
    { serial = 5, ticketKey }: { serial?: number; ticketKey?: Uint8Array } = {},
  ): Promise<Replica> {
    const service = await StubDelivery.start(keyListBody(SIGNER));
    this.#services.push(service);
    service.script(full(SIGNER.sign(payload(serial, document)), `e${String(serial)}`));
    const runtime = new Runtime(await service.startDelivery(), { ticketKey });
    return { service, runtime };
  }

  async stop(): Promise<void> {
    await Promise.all(this.#services.splice(0).map((service) => service.stop()));
  }
}

/** Make the replica's next poll bring bundle `serial` of `document`, and poll. */
export async function pollIn(replica: Replica, serial: number, document: string): Promise<void> {
  replica.service.script(full(SIGNER.sign(payload(serial, document)), `e${String(serial)}`));
  await replica.runtime.delivery.poll();
  expect(replica.runtime.delivery.held?.serial).toBe(BigInt(serial));
}

/** The flag key, variant and reason of each exposure on `span`. */
export function readExposures(span: ReadableSpan): unknown[][] {
  return eventsNamed(span, EXPOSURE_EVENT).map((exposure) => [
    exposure[attributes.FEATURE_FLAG_KEY],
    exposure[attributes.FEATURE_FLAG_VARIANT],
    exposure[attributes.STUDY_REASON],
  ]);
}

/** The span of `spans` that is the parent of `span`. */
export function findParent(spans: readonly ReadableSpan[], span: ReadableSpan): ReadableSpan {
  const parentId = span.parentSpanContext?.spanId;
  const parent = spans.find((candidate) => candidate.spanContext().spanId === parentId);
  if (parent === undefined) {
    throw new Error(`span ${span.name} has no finished parent`);
  }
  return parent;
}
