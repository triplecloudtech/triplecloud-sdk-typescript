// The AI SDK adapter against a stub delivery service and a fake language model: the model and
// settings a call is served, buckets, tool modes, guards, the ticket the caller keeps, and spans.

import { generateText, isStepCount, streamText, tool, type StepResult, type ToolSet } from "ai";
import { afterEach, expect, test } from "vitest";
import { z } from "zod";

import { TripleCloudAiSdk, type AiSdkAdapterOptions } from "../../src/ai-sdk/index.js";
import {
  AgentParameters,
  GuardTrippedError,
  RateLimitedError,
  type Runtime,
} from "../../src/sdk/index.js";
import { attributes } from "../../src/sdk/telemetry/index.js";
import { CONFIG, DEFAULT_PROMPT, FAKE_MODEL, Services, documentOf } from "../agents.js";
import { Spans } from "../sdk/support.js";
import { FakeModel, ProviderError, toolCall } from "./fake.js";

const PARAMETERS = AgentParameters.withSystemPrompt(DEFAULT_PROMPT);
const MODEL = "default";
const SESSION_STUDY = `{"parameters": {}, "studies": [
  {"name": "prompt", "unit": "session", "layer": "prompt", "salt": "tone-v1",
   "fallback": {"exclude": true},
   "arms": [{"name": "concise", "slots": [0, 10000],
             "parameters": {"system_prompt": "Be brief."}}]}
]}`;

const services = new Services();
const toolRuns: string[] = [];

afterEach(async () => {
  toolRuns.length = 0;
  await services.stop();
});

async function startRuntime(parameters: string): Promise<Runtime> {
  return (await services.startRuntime(documentOf(parameters))).runtime;
}

function adapter(
  runtime: Runtime,
  fake: FakeModel,
  options: Partial<AiSdkAdapterOptions> = {},
): TripleCloudAiSdk {
  return new TripleCloudAiSdk({
    runtime,
    config: CONFIG,
    parameters: PARAMETERS,
    model: fake.model,
    modelName: MODEL,
    ...options,
  });
}

function namedTool(name: string) {
  return tool({
    description: `The ${name} tool.`,
    inputSchema: z.object({}),
    execute: () => {
      toolRuns.push(name);
      return Promise.resolve(`${name} ran`);
    },
  });
}

/** What one run left: its steps, and the session ticket to keep. */
interface Answer {
  readonly steps: readonly StepResult<ToolSet>[];
  readonly ticket: string | undefined;
}

/** One run of the agent: a `generateText` of up to five steps with `tools`. */
async function ask(
  agent: TripleCloudAiSdk,
  {
    text = "Hi",
    tools = {},
    ticket,
  }: { text?: string; tools?: ToolSet; ticket?: string | undefined } = {},
): Promise<Answer> {
  using run = agent.startRun({ sessionId: "session-1", ticket });
  const output = await generateText({
    model: run.model,
    instructions: "The agent's own prompt.",
    prompt: text,
    tools: run.wrapTools(tools),
    stopWhen: isStepCount(5),
    maxRetries: 0,
  });
  return { steps: output.steps, ticket: run.ticket };
}

test("a call is served its settings and goes to the model its parameters and pool choose", async () => {
  const runtime = await startRuntime(
    `{"model": "strong", "temperature": 0.3, "max_tokens": 64, "tools": ["search"],
      "tc.endpoints": {"strong": [{"id": "strong-eu"}]}}`,
  );
  const [own, strong, strongEu] = [new FakeModel(), new FakeModel(), new FakeModel()];
  const agent = adapter(runtime, own, {
    models: { strong: strong.model, "strong-eu": strongEu.model },
  });

  await ask(agent, { tools: { lookup: namedTool("lookup"), search: namedTool("search") } });

  expect([own, strong, strongEu].map((fake) => fake.requests.length)).toEqual([0, 0, 1]);
  const [request] = strongEu.requests;
  expect(request?.systemPrompt).toBe(DEFAULT_PROMPT);
  expect(request?.settings).toEqual({ temperature: 0.3, maxOutputTokens: 64 });
  expect(request?.tools).toEqual(["search"]);
});

test("a model the adapter was not given stops the run", async () => {
  const runtime = await startRuntime('{"model": "strong"}');
  const fake = new FakeModel();

  await expect(ask(adapter(runtime, fake))).rejects.toThrow(/strong/);
  expect(fake.requests).toEqual([]);
  expect(runtime.openTraceCount).toBe(0);
});

test("a bucket without room refuses the call", async () => {
  const runtime = await startRuntime(
    '{"tc.rate_limits": {"default": {"batch": {"requests_per_minute": 1}}}}',
  );
  const fake = new FakeModel();
  const agent = adapter(runtime, fake, { priority: "batch" });

  await ask(agent);
  await expect(ask(agent)).rejects.toThrow(RateLimitedError);

  expect(fake.requests).toHaveLength(1);
});

test("a call settles its bucket from the usage it reports", async () => {
  // Each answer reports 1,100 tokens; a short prompt estimates far fewer.
  const runtime = await startRuntime(
    '{"tc.rate_limits": {"default": {"default": {"tokens_per_minute": 1500}}}}',
  );
  const fake = new FakeModel();
  const agent = adapter(runtime, fake);

  await ask(agent);
  await ask(agent);
  // The second call's usage left the bucket in debt: the third is refused.
  await expect(ask(agent)).rejects.toThrow(RateLimitedError);

  expect(fake.requests).toHaveLength(2);
});

test("each tool mode runs, stubs or refuses the call", async () => {
  const runtime = await startRuntime(
    '{"tc.tool_modes": {"lookup": "stub", "refund": "read_only", "search": "read_only"}}',
  );
  const fake = new FakeModel([
    toolCall("call-1", "lookup"),
    toolCall("call-2", "refund"),
    toolCall("call-3", "search"),
    toolCall("call-4", "notes"),
  ]);
  const agent = adapter(runtime, fake, {
    readOnlyTools: ["search"],
    recordedOutputs: (name) => (name === "lookup" ? "order 42 shipped" : undefined),
  });

  const { steps } = await ask(agent, {
    text: "Where is my order?",
    tools: Object.fromEntries(
      ["lookup", "refund", "search", "notes"].map((name) => [name, namedTool(name)]),
    ),
  });

  expect(toolRuns.toSorted()).toEqual(["notes", "search"]);
  const results = Object.fromEntries(
    steps.flatMap((step) =>
      step.content.flatMap((part) =>
        part.type === "tool-result" || part.type === "tool-error" ? [[part.toolName, part]] : [],
      ),
    ),
  );
  expect(results.lookup).toMatchObject({ type: "tool-result", output: "order 42 shipped" });
  expect(results.refund).toMatchObject({ type: "tool-error" });
  const refund = results.refund;
  expect(refund?.type === "tool-error" ? String(refund.error) : "").toContain(
    "refund is not read-only",
  );
  expect(results.search).toMatchObject({ type: "tool-result", output: "search ran" });
});

test("a stubbed tool without a recorded output is refused", async () => {
  const runtime = await startRuntime('{"tc.tool_modes": {"lookup": "stub"}}');
  const agent = adapter(runtime, new FakeModel([toolCall("call-1", "lookup")]));

  const { steps } = await ask(agent, { tools: { lookup: namedTool("lookup") } });

  expect(toolRuns).toEqual([]);
  const errors = steps.flatMap((step) => step.content.filter((part) => part.type === "tool-error"));
  expect(errors).toHaveLength(1);
  expect(String(errors[0]?.error)).toContain("no recorded output");
});

test("a tripped guard stops the run at its next call and is stamped on its span", async () => {
  const runtime = await startRuntime('{"tc.guards": {"max_steps": 1}}');
  const spans = new Spans();
  const fake = new FakeModel([toolCall("call-1", "notes")]);
  const agent = adapter(runtime, fake, { tracerProvider: spans.provider });

  await expect(
    ask(agent, { text: "Take notes", tools: { notes: namedTool("notes") } }),
  ).rejects.toThrow(GuardTrippedError);

  expect([fake.requests.length, toolRuns]).toEqual([1, ["notes"]]);
  const calls = spans.exporter.getFinishedSpans().filter((span) => span.name === "chat");
  expect(calls.map((call) => call.attributes[attributes.GUARD_TRIPPED])).toEqual([
    undefined,
    "max_steps",
  ]);
  expect(spans.finished(`invoke_agent ${CONFIG}`)).toBeDefined();
  expect(runtime.openTraceCount).toBe(0);
});

test("the caller keeps the ticket and gives it back at the session's next run", async () => {
  const { runtime } = await services.startRuntime(SESSION_STUDY);
  const agent = adapter(runtime, new FakeModel());

  const first = await ask(agent);
  const second = await ask(agent, { ticket: first.ticket });

  expect(first.ticket).toEqual(expect.any(String));
  expect(second.ticket).toBe(first.ticket);
  expect(runtime.openTraceCount).toBe(0);
});

test("a run in the caller's span is its trace", async () => {
  const runtime = await startRuntime("{}");
  const spans = new Spans();
  const agent = adapter(runtime, new FakeModel(), { tracerProvider: spans.provider });

  await spans.runInSpanAsync("handle request", () => ask(agent));

  const caller = spans.finished("handle request");
  const call = spans.finished("chat");
  expect(call.parentSpanContext?.spanId).toBe(caller.spanContext().spanId);
  expect(
    spans.exporter.getFinishedSpans().filter((span) => span.name.startsWith("invoke_agent")),
  ).toEqual([]);
  expect(spans.stamps("chat")[attributes.CONFIG_NAME]).toBe(CONFIG);
});

test("a failed call ends its span failed", async () => {
  const runtime = await startRuntime("{}");
  const spans = new Spans();
  const agent = adapter(runtime, new FakeModel([], new ProviderError(503)), {
    tracerProvider: spans.provider,
  });

  await expect(ask(agent)).rejects.toThrow(ProviderError);

  expect(runtime.openTraceCount).toBe(0);
  expect(spans.finished("chat").status.code).toBe(2);
  expect(spans.finished(`invoke_agent ${CONFIG}`)).toBeDefined();
});

test("a client error other than 429 leaves its endpoint in the pool", async () => {
  const runtime = await startRuntime('{"tc.endpoints": {"default": [{"id": "a"}, {"id": "b"}]}}');
  const agent = adapter(runtime, new FakeModel(), {
    models: { a: new FakeModel([], new ProviderError(400)).model, b: new FakeModel().model },
  });

  let refusals = 0;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try {
      await ask(agent);
    } catch (error) {
      if (!(error instanceof ProviderError)) {
        throw error;
      }
      refusals += 1;
    }
  }

  // Half the calls go to `a`: an ejected `a` would take none after the first.
  expect(refusals).toBeGreaterThan(1);
});

test("a streamed call settles its usage when its stream ends", async () => {
  const runtime = await startRuntime(
    `{"tc.prices": {"${FAKE_MODEL}": {"input_usd_per_million": 2.0, "output_usd_per_million": 8.0}}}`,
  );
  const spans = new Spans();
  const agent = adapter(runtime, new FakeModel(), { tracerProvider: spans.provider });

  const run = agent.startRun();
  const result = streamText({ model: run.model, prompt: "Hi" });
  const text = await result.text;
  run.end();

  expect(text).toBe("Happy to help.");
  expect(spans.stamps("chat")[attributes.COST_USD]).toBeCloseTo(0.002 + 0.0008);
  expect(runtime.openTraceCount).toBe(0);
});
