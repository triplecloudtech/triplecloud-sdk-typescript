// The LangChain.js middleware against a stub delivery service and a fake chat model: the model
// and settings a call is served, buckets, tool modes, guards, the ticket in the state, and spans.

import { ToolMessage, type BaseMessage } from "@langchain/core/messages";
import { tool } from "@langchain/core/tools";
import { MemorySaver } from "@langchain/langgraph";
import { createAgent } from "langchain";
import { afterEach, expect, test } from "vitest";
import { z } from "zod";

import {
  TICKET_STATE_KEY,
  createTripleCloudMiddleware,
  type LangChainAdapterOptions,
} from "../../src/langchain/index.js";
import {
  AgentParameters,
  GuardTrippedError,
  RateLimitedError,
  type Runtime,
} from "../../src/sdk/index.js";
import { attributes } from "../../src/sdk/telemetry/index.js";
import { CONFIG, DEFAULT_PROMPT, Services, documentOf } from "../agents.js";
import { Spans } from "../sdk/support.js";
import { FakeChat, ProviderError, toolCall } from "./fake.js";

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

function middleware(runtime: Runtime, options: Partial<LangChainAdapterOptions> = {}) {
  return createTripleCloudMiddleware({
    runtime,
    config: CONFIG,
    parameters: PARAMETERS,
    modelName: MODEL,
    ...options,
  });
}

function namedTool(name: string) {
  return tool(
    () => {
      toolRuns.push(name);
      return `${name} ran`;
    },
    { name, description: `The ${name} tool.`, schema: z.object({}) },
  );
}

/** An agent as the tests invoke it. */
interface Agent {
  invoke(
    input: { messages: { role: string; content: string }[] },
    config?: { configurable: { thread_id: string } },
  ): Promise<unknown>;
}

/** The agent's state after one invocation. */
interface AgentResult {
  readonly messages: readonly BaseMessage[];
  readonly [TICKET_STATE_KEY]?: string;
}

/** One invocation of `agent`, in `thread` when given. */
async function ask(agent: Agent, text = "Hi", thread?: string): Promise<AgentResult> {
  const config = thread === undefined ? undefined : { configurable: { thread_id: thread } };
  return (await agent.invoke(
    { messages: [{ role: "user", content: text }] },
    config,
  )) as AgentResult;
}

/** The SDK error under LangChain's `MiddlewareError`. */
function causeOf(error: unknown): unknown {
  return error instanceof Error && error.cause !== undefined ? error.cause : error;
}

async function failureOf(invocation: Promise<unknown>): Promise<unknown> {
  try {
    await invocation;
  } catch (error) {
    return error;
  }
  throw new Error("expected the invocation to fail");
}

test("a call is served its settings and goes to the model its parameters and pool choose", async () => {
  const runtime = await startRuntime(
    `{"model": "strong", "temperature": 0.3, "max_tokens": 64, "tools": ["search"],
      "tc.endpoints": {"strong": [{"id": "strong-eu"}]}}`,
  );
  const [own, strong, strongEu] = [new FakeChat(), new FakeChat(), new FakeChat()];
  const agent = createAgent({
    model: own,
    tools: [namedTool("lookup"), namedTool("search")],
    systemPrompt: "The agent's own prompt.",
    middleware: [middleware(runtime, { models: { strong, "strong-eu": strongEu } })],
  });

  await ask(agent);

  expect([own, strong, strongEu].map((fake) => fake.requests.length)).toEqual([0, 0, 1]);
  const [request] = strongEu.requests;
  expect(request?.systemPrompt).toBe(DEFAULT_PROMPT);
  expect(request?.settings).toEqual({ temperature: 0.3, maxTokens: 64 });
  expect(request?.tools).toEqual(["search"]);
});

test("the served settings go through applySettings when it is given", async () => {
  const runtime = await startRuntime('{"temperature": 0.3}');
  const [own, configured] = [new FakeChat(), new FakeChat()];
  const settingsSeen: unknown[] = [];
  const agent = createAgent({
    model: own,
    middleware: [
      middleware(runtime, {
        applySettings: (_model, settings) => {
          settingsSeen.push(settings);
          return configured;
        },
      }),
    ],
  });

  await ask(agent);

  expect(settingsSeen).toEqual([{ temperature: 0.3, maxTokens: undefined }]);
  expect([own.requests.length, configured.requests.length]).toEqual([0, 1]);
  expect(configured.requests[0]?.settings).toEqual({
    temperature: undefined,
    maxTokens: undefined,
  });
});

test("a model the middleware was not given stops the run", async () => {
  const runtime = await startRuntime('{"model": "strong"}');
  const fake = new FakeChat();
  const agent = createAgent({ model: fake, middleware: [middleware(runtime)] });

  const error = await failureOf(ask(agent));

  expect(String(error)).toContain("strong");
  expect(fake.requests).toEqual([]);
  expect(runtime.openTraceCount).toBe(0);
});

test("a bucket without room refuses the call", async () => {
  const runtime = await startRuntime(
    '{"tc.rate_limits": {"default": {"batch": {"requests_per_minute": 1}}}}',
  );
  const fake = new FakeChat();
  const agent = createAgent({
    model: fake,
    middleware: [middleware(runtime, { priority: "batch" })],
  });

  await ask(agent);
  expect(causeOf(await failureOf(ask(agent)))).toBeInstanceOf(RateLimitedError);

  expect(fake.requests).toHaveLength(1);
});

test("a call settles its bucket from the usage it reports", async () => {
  // Each answer reports 1,100 tokens; a short prompt estimates far fewer.
  const runtime = await startRuntime(
    '{"tc.rate_limits": {"default": {"default": {"tokens_per_minute": 1500}}}}',
  );
  const fake = new FakeChat();
  const agent = createAgent({ model: fake, middleware: [middleware(runtime)] });

  await ask(agent);
  await ask(agent);
  // The second call's usage left the bucket in debt: the third is refused.
  expect(causeOf(await failureOf(ask(agent)))).toBeInstanceOf(RateLimitedError);

  expect(fake.requests).toHaveLength(2);
});

test("each tool mode runs, stubs or refuses the call", async () => {
  const runtime = await startRuntime(
    '{"tc.tool_modes": {"lookup": "stub", "refund": "read_only", "search": "read_only"}}',
  );
  const fake = new FakeChat([
    toolCall("call-1", "lookup"),
    toolCall("call-2", "refund"),
    toolCall("call-3", "search"),
    toolCall("call-4", "notes"),
  ]);
  const agent = createAgent({
    model: fake,
    tools: ["lookup", "refund", "search", "notes"].map(namedTool),
    middleware: [
      middleware(runtime, {
        readOnlyTools: ["search"],
        recordedOutputs: (name) => (name === "lookup" ? "order 42 shipped" : undefined),
      }),
    ],
  });

  const { messages } = await ask(agent, "Where is my order?");

  expect(toolRuns.toSorted()).toEqual(["notes", "search"]);
  const results = new Map(
    messages.flatMap((message) =>
      message instanceof ToolMessage ? [[message.name ?? "", message] as const] : [],
    ),
  );
  expect(results.get("lookup")?.content).toBe("order 42 shipped");
  expect(results.get("refund")?.status).toBe("error");
  expect(results.get("refund")?.text).toContain("refund is not read-only");
  expect(results.get("search")?.content).toBe("search ran");
});

test("a stubbed tool without a recorded output is refused", async () => {
  const runtime = await startRuntime('{"tc.tool_modes": {"lookup": "stub"}}');
  const agent = createAgent({
    model: new FakeChat([toolCall("call-1", "lookup")]),
    tools: [namedTool("lookup")],
    middleware: [middleware(runtime)],
  });

  const { messages } = await ask(agent);

  expect(toolRuns).toEqual([]);
  const results = messages.filter((message) => message instanceof ToolMessage);
  expect(results).toHaveLength(1);
  expect(results[0]?.status).toBe("error");
  expect(results[0]?.text).toContain("no recorded output");
});

test("a tripped guard stops the run at its next call and is stamped on its span", async () => {
  const runtime = await startRuntime('{"tc.guards": {"max_steps": 1}}');
  const spans = new Spans();
  const fake = new FakeChat([toolCall("call-1", "notes")]);
  const agent = createAgent({
    model: fake,
    tools: [namedTool("notes")],
    middleware: [middleware(runtime, { tracerProvider: spans.provider })],
  });

  const error = causeOf(await failureOf(ask(agent, "Take notes")));

  expect(error).toBeInstanceOf(GuardTrippedError);
  expect(String(error)).toContain("max_steps");
  expect([fake.requests.length, toolRuns]).toEqual([1, ["notes"]]);
  const calls = spans.exporter.getFinishedSpans().filter((span) => span.name === "chat");
  expect(calls.map((call) => call.attributes[attributes.GUARD_TRIPPED])).toEqual([
    undefined,
    "max_steps",
  ]);
  expect(spans.finished(`invoke_agent ${CONFIG}`)).toBeDefined();
  expect(runtime.openTraceCount).toBe(0);
});

test("the ticket is kept in the thread's state", async () => {
  const { runtime } = await services.startRuntime(SESSION_STUDY);
  const agent = createAgent({
    model: new FakeChat(),
    middleware: [middleware(runtime)],
    checkpointer: new MemorySaver(),
  });

  const first = (await ask(agent, "Hi", "session-1"))[TICKET_STATE_KEY];
  const second = (await ask(agent, "Again", "session-1"))[TICKET_STATE_KEY];

  expect(first).toEqual(expect.any(String));
  expect(second).toBe(first);
  expect(runtime.openTraceCount).toBe(0);
});

test("a caller names the session and its ticket", async () => {
  const { runtime } = await services.startRuntime(SESSION_STUDY);
  const issued: string[] = [];
  const agent = createAgent({
    model: new FakeChat(),
    middleware: [
      middleware(runtime, { sessionOf: () => ({ sessionId: "session-1", ticket: issued[0] }) }),
    ],
  });

  const ticket = (await ask(agent))[TICKET_STATE_KEY];
  expect(ticket).toEqual(expect.any(String));
  issued.push(ticket ?? "");

  expect((await ask(agent))[TICKET_STATE_KEY]).toBe(issued[0]);
  expect(runtime.openTraceCount).toBe(0);
});

test("a run in the caller's span is its trace", async () => {
  const runtime = await startRuntime("{}");
  const spans = new Spans();
  const agent = createAgent({
    model: new FakeChat(),
    middleware: [middleware(runtime, { tracerProvider: spans.provider })],
  });

  await spans.runInSpanAsync("handle request", () => ask(agent));

  const caller = spans.finished("handle request");
  const call = spans.finished("chat");
  expect(call.parentSpanContext?.spanId).toBe(caller.spanContext().spanId);
  expect(
    spans.exporter.getFinishedSpans().filter((span) => span.name.startsWith("invoke_agent")),
  ).toEqual([]);
  expect(spans.stamps("chat")[attributes.CONFIG_NAME]).toBe(CONFIG);
});

test("a failed call ends its run", async () => {
  const runtime = await startRuntime("{}");
  const spans = new Spans();
  const agent = createAgent({
    model: new FakeChat([], new ProviderError(503)),
    middleware: [middleware(runtime, { tracerProvider: spans.provider })],
  });

  expect(await failureOf(ask(agent))).toBeInstanceOf(ProviderError);

  expect(runtime.openTraceCount).toBe(0);
  expect(spans.finished("chat").status.code).toBe(2);
  expect(spans.finished(`invoke_agent ${CONFIG}`)).toBeDefined();
});

test("a client error other than 429 leaves its endpoint in the pool", async () => {
  const runtime = await startRuntime('{"tc.endpoints": {"default": [{"id": "a"}, {"id": "b"}]}}');
  const agent = createAgent({
    model: new FakeChat(),
    middleware: [
      middleware(runtime, {
        models: { a: new FakeChat([], new ProviderError(400)), b: new FakeChat() },
      }),
    ],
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
