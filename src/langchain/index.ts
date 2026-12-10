/**
 * The TripleCloud SDK adapter for LangChain.js agents (`createAgent` of `langchain`), with the
 * session ticket kept in the LangGraph checkpointer's state.
 *
 * Add `createTripleCloudMiddleware(...)` to the agent's middleware. An invocation of the agent is
 * one run, one trace. Each model call of the run, through `wrapModelCall`, is served its system
 * prompt, temperature, max tokens and tools by the config, and goes to the model `tc.endpoints`
 * chooses, after taking from the bucket of `tc.rate_limits` and passing the run guards; its usage
 * is priced and settled. A tool call, through `wrapToolCall`, is decided by its mode. The session
 * ticket each call leaves is written to the state key `triplecloud_ticket`, which the checkpointer
 * keeps with the thread, so the next invocation of the thread, on any replica sharing the
 * checkpointer, starts from it.
 *
 * An error the middleware raises, a tripped guard or an exhausted bucket among them, reaches the
 * caller as LangChain's `MiddlewareError`, with the SDK's error as its `cause`.
 *
 * Targets `langchain` 1.6.11, `@langchain/core` 1.5.3 and `@langchain/langgraph` 1.7.7.
 *
 * @module
 */

import { randomUUID } from "node:crypto";

import {
  SystemMessage,
  ToolMessage,
  type AIMessage,
  type UsageMetadata,
} from "@langchain/core/messages";
import { Command } from "@langchain/langgraph";
import { context as otelContext } from "@opentelemetry/api";
import { createMiddleware, type ModelRequest, type Runtime as AgentRuntime } from "langchain";
import { z } from "zod";

import {
  AgentRun,
  ToolRefusedError,
  UnregisteredModelError,
  countRequestBytes,
  estimateTokens,
  readHttpStatus,
  type AdapterOptions,
  type ModelCall,
  type RunSession,
} from "../sdk/agents.js";
import type { Usage } from "../sdk/guards.js";

/** The state key of the session ticket. */
export const TICKET_STATE_KEY = "triplecloud_ticket";
/** The state key of the invocation's run, by an id of the middleware's. */
export const RUN_STATE_KEY = "triplecloud_run";
/** The name of the middleware in the agent. */
export const MIDDLEWARE_NAME = "TripleCloudMiddleware";

/** A chat model as the agent's model requests hold it. */
export type AgentModel = ModelRequest["model"];

/** The settings a model call is served, apart from its prompt and tools. */
export interface ModelCallSettings {
  readonly temperature?: number | undefined;
  readonly maxTokens?: number | undefined;
}

/** How the middleware runs the agent: `AdapterOptions`, its models, and who a run serves. */
export interface LangChainAdapterOptions extends AdapterOptions {
  /** The logical model of the agent's own model, of a call the `model` parameter does not name. */
  readonly modelName: string;
  /**
   * The other models a call may go to, by the endpoint ids of `tc.endpoints` and the logical
   * models the `model` parameter names.
   */
  readonly models?: Readonly<Record<string, AgentModel>> | undefined;
  /**
   * The model a call is sent with its served `settings`. By default the settings go to the model
   * as its call options `temperature` and `maxTokens`; a chat model that takes them only at
   * construction needs this.
   */
  readonly applySettings?:
    ((model: AgentModel, settings: ModelCallSettings) => AgentModel) | undefined;
  /**
   * Who an invocation serves. By default its session is the thread, and its ticket the one in the
   * state.
   */
  readonly sessionOf?: ((runtime: AgentRuntime) => RunSession) | undefined;
}

const STATE_SCHEMA = z.object({
  [TICKET_STATE_KEY]: z.string().optional(),
  [RUN_STATE_KEY]: z.string().optional(),
});

/** The middleware `createTripleCloudMiddleware` makes, for an agent's `middleware`. */
export type TripleCloudMiddleware = ReturnType<typeof createMiddleware<typeof STATE_SCHEMA>>;

/** The name of a tool as the model request holds it, or `undefined` for one without a name. */
function readToolName(tool: unknown): string | undefined {
  if (typeof tool !== "object" || tool === null || !("name" in tool)) {
    return undefined;
  }
  return typeof tool.name === "string" ? tool.name : undefined;
}

/** The usage of `message`, priced as the model its metadata names, else `model`. */
function readUsage(message: AIMessage, model: string): Usage | undefined {
  // The message class's default structure types its usage as `never`: read it as core declares it.
  const reported = (message as unknown as { readonly usage_metadata?: UsageMetadata })
    .usage_metadata;
  if (reported === undefined) {
    return undefined;
  }
  const input = reported.input_tokens;
  const cached = Math.min(reported.input_token_details?.cache_read ?? 0, input);
  const metadata = message.response_metadata;
  const providerModel: unknown = metadata.model_name ?? metadata.model;
  return {
    providerModel: typeof providerModel === "string" ? providerModel : model,
    inputTokens: input - cached,
    outputTokens: reported.output_tokens,
    cachedInputTokens: cached,
  };
}

/** The value of a string state key, or `undefined`. */
function readStateString(state: unknown, key: string): string | undefined {
  if (typeof state !== "object" || state === null) {
    return undefined;
  }
  const value: unknown = (state as Record<string, unknown>)[key];
  return typeof value === "string" ? value : undefined;
}

/**
 * The middleware of one agent, the config named `options.config`. One middleware serves every
 * invocation of the agent.
 */
export function createTripleCloudMiddleware(
  options: LangChainAdapterOptions,
): TripleCloudMiddleware {
  const runById = new Map<string, AgentRun>();

  function openRun(runId: string | undefined, request: ModelRequest): AgentRun {
    const open = runId === undefined ? undefined : runById.get(runId);
    if (open !== undefined) {
      return open;
    }
    const session = options.sessionOf?.(request.runtime) ?? {
      sessionId: request.runtime.configurable?.thread_id,
    };
    const run = new AgentRun(options, {
      ...session,
      ticket: session.ticket ?? readStateString(request.state, TICKET_STATE_KEY),
    });
    if (runId !== undefined) {
      runById.set(runId, run);
    }
    return run;
  }

  function endRun(runId: string | undefined): void {
    if (runId === undefined) {
      return;
    }
    runById.get(runId)?.end();
    runById.delete(runId);
  }

  /** `request` as the call is served: its system prompt, settings, tools and model. */
  function serve(call: ModelCall, request: ModelRequest): ModelRequest {
    const settings: ModelCallSettings = {
      temperature: call.temperature,
      maxTokens: call.maxTokens,
    };
    const allowed = call.tools;
    const tools =
      allowed === undefined
        ? request.tools
        : request.tools.filter((tool) => allowed.includes(readToolName(tool) ?? ""));
    const systemPrompt = call.systemPrompt;
    const requestBytes = countRequestBytes([
      systemPrompt,
      ...request.messages.map((message) => message.text),
    ]);
    const chosen = call.chooseModel(
      options.modelName,
      estimateTokens(requestBytes, settings.maxTokens),
    );
    let model = request.model;
    if (chosen !== options.modelName) {
      const registered = options.models?.[chosen];
      if (registered === undefined) {
        throw new UnregisteredModelError(chosen);
      }
      model = registered;
    }
    let modelSettings = request.modelSettings;
    if (options.applySettings !== undefined) {
      model = options.applySettings(model, settings);
    } else {
      modelSettings = { ...modelSettings };
      if (settings.temperature !== undefined) {
        modelSettings.temperature = settings.temperature;
      }
      if (settings.maxTokens !== undefined) {
        modelSettings.maxTokens = settings.maxTokens;
      }
    }
    const served: ModelRequest = {
      ...request,
      model,
      systemMessage: new SystemMessage(systemPrompt),
      tools,
    };
    if (modelSettings !== undefined) {
      served.modelSettings = modelSettings;
    }
    return served;
  }

  return createMiddleware({
    name: MIDDLEWARE_NAME,
    stateSchema: STATE_SCHEMA,

    /** Give the invocation its run id; its run opens at its first model call. */
    beforeAgent: () => ({ [RUN_STATE_KEY]: randomUUID() }),

    /** End the invocation's run. */
    afterAgent: (state) => {
      endRun(state[RUN_STATE_KEY]);
      return undefined;
    },

    /**
     * Serve the model call what the config gives it and send it to its model. A call that throws
     * ends the run: an invocation that goes on after it opens another run, another trace.
     */
    wrapModelCall: async (request, handler) => {
      const runId = readStateString(request.state, RUN_STATE_KEY);
      const run = openRun(runId, request);
      let call: ModelCall | undefined;
      try {
        call = run.beginModelCall();
        const served = serve(call, request);
        const callContext = call.context;
        let response: AIMessage;
        try {
          response = await otelContext.with(callContext, () => handler(served));
        } catch (error) {
          call.fail(readHttpStatus(error), error);
          throw error;
        }
        call.succeed(readUsage(response, call.chosenModel ?? options.modelName));
        if (runId === undefined) {
          run.end();
        }
        const ticket = run.ticket;
        if (ticket === undefined || ticket === readStateString(request.state, TICKET_STATE_KEY)) {
          return response;
        }
        return new Command({ update: { [TICKET_STATE_KEY]: ticket } });
      } catch (error) {
        call?.fail(undefined, error);
        endRun(runId);
        run.end();
        throw error;
      }
    },

    /** Run the tool call, answer it with its recorded output, or refuse it, by its mode. */
    wrapToolCall: async (request, handler) => {
      const runId = readStateString(request.state, RUN_STATE_KEY);
      const run = runId === undefined ? undefined : runById.get(runId);
      if (run === undefined) {
        return handler(request);
      }
      const { toolCall } = request;
      const toolCallId = toolCall.id ?? "";
      let recorded: string | undefined;
      try {
        recorded = run.decideTool(toolCall.name, JSON.stringify(toolCall.args));
      } catch (error) {
        if (!(error instanceof ToolRefusedError)) {
          throw error;
        }
        return new ToolMessage({
          content: error.message,
          tool_call_id: toolCallId,
          name: toolCall.name,
          status: "error",
        });
      }
      if (recorded === undefined) {
        return handler(request);
      }
      return new ToolMessage({ content: recorded, tool_call_id: toolCallId, name: toolCall.name });
    },
  });
}
