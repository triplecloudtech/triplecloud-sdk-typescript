/**
 * The TripleCloud SDK adapter for the Vercel AI SDK (`ai`): a language model that serves each
 * model call of a run what the config gives it, and tools decided by their modes.
 *
 * Start a run per invocation of the agent with `TripleCloudAiSdk.startRun`, give its `model` and
 * `wrapTools(tools)` to `generateText`, `streamText` or a `ToolLoopAgent`, and end the run when the
 * invocation ends. The run is one trace. Each model call of the run, each step of the AI SDK's
 * loop, is served its system prompt, temperature, max output tokens and tools by the config, and
 * goes to the model `tc.endpoints` chooses, after taking from the bucket of `tc.rate_limits` and
 * passing the run guards; its usage is priced and settled. A retry of the AI SDK is a model call
 * of its own. A tool call is decided by its mode.
 *
 * The AI SDK keeps no session state of its own: the caller stores the run's `ticket` with its
 * conversation, and gives it back as the session's ticket at the session's next run, on any
 * replica.
 *
 * Targets `ai` 7.1.3 (language model specification `v4`).
 *
 * @module
 */

import type {
  LanguageModelV4,
  LanguageModelV4CallOptions,
  LanguageModelV4GenerateResult,
  LanguageModelV4Prompt,
  LanguageModelV4StreamPart,
  LanguageModelV4StreamResult,
  LanguageModelV4Usage,
} from "@ai-sdk/provider";
import { context as otelContext, type Context } from "@opentelemetry/api";
import type { ToolExecutionOptions, ToolSet } from "ai";

import {
  AgentRun,
  UnregisteredModelError,
  countRequestBytes,
  estimateTokens,
  readHttpStatus,
  type AdapterOptions,
  type ModelCall,
  type RunSession,
} from "../sdk/agents.js";
import type { Usage } from "../sdk/guards.js";

/** How the adapter runs the agent: `AdapterOptions`, and the models its calls may go to. */
export interface AiSdkAdapterOptions extends AdapterOptions {
  /** The agent's own model, where a call goes that the config sends to `modelName`. */
  readonly model: LanguageModelV4;
  /** The logical model of `model`, of a call the `model` parameter does not name. */
  readonly modelName: string;
  /**
   * The other models a call may go to, by the endpoint ids of `tc.endpoints` and the logical
   * models the `model` parameter names.
   */
  readonly models?: Readonly<Record<string, LanguageModelV4>> | undefined;
}

/** The adapter of one agent, the config named `options.config`. One instance serves every run. */
export class TripleCloudAiSdk {
  readonly #options: AiSdkAdapterOptions;

  constructor(options: AiSdkAdapterOptions) {
    this.#options = options;
  }

  /**
   * Open a run for `session` under `parent`, the active context by default; see `AgentRun` for
   * the trace it joins.
   */
  startRun(session: RunSession = {}, parent?: Context): AiSdkRun {
    return new AiSdkRun(this.#options, new AgentRun(this.#options, session, parent));
  }
}

/** The usage of a call as the provider reported it, priced as `providerModel`. */
function readUsage(reported: LanguageModelV4Usage, providerModel: string): Usage | undefined {
  const { inputTokens, outputTokens } = reported;
  if (inputTokens.total === undefined && outputTokens.total === undefined) {
    return undefined;
  }
  const input = inputTokens.total ?? 0;
  const cached = Math.min(inputTokens.cacheRead ?? 0, input);
  return {
    providerModel,
    inputTokens: input - cached,
    outputTokens: outputTokens.total ?? 0,
    cachedInputTokens: cached,
  };
}

/** The text of `prompt` a request sends, for its token estimate. */
function* readPromptTexts(prompt: LanguageModelV4Prompt): Generator<string> {
  for (const message of prompt) {
    if (message.role === "system") {
      yield message.content;
      continue;
    }
    for (const part of message.content) {
      if (part.type === "text") {
        yield part.text;
      }
    }
  }
}

/** A model call served, and the model it goes to. */
interface ServedCall {
  readonly target: LanguageModelV4;
  readonly params: LanguageModelV4CallOptions;
}

/**
 * One run of the agent: the model and tools to give the AI SDK, and the session ticket they
 * leave. End it with `end`, or `using`, when the invocation ends.
 */
export class AiSdkRun implements Disposable {
  readonly #options: AiSdkAdapterOptions;
  readonly #run: AgentRun;
  /** The model to give the AI SDK: each of its calls is a model call of the run. */
  readonly model: LanguageModelV4;

  constructor(options: AiSdkAdapterOptions, run: AgentRun) {
    this.#options = options;
    this.#run = run;
    const own = options.model;
    this.model = {
      specificationVersion: "v4",
      provider: own.provider,
      modelId: own.modelId,
      supportedUrls: own.supportedUrls,
      doGenerate: (params) => this.#generate(params),
      doStream: (params) => this.#stream(params),
    };
  }

  /**
   * The session ticket after the run's last call, to store with the conversation; `undefined`
   * until the session holds one.
   */
  get ticket(): string | undefined {
    return this.#run.ticket;
  }

  /**
   * `tools`, each with an `execute` decided by its mode: run, answered with its recorded output,
   * or refused with `ToolRefusedError`, which the AI SDK hands the model as the tool's error. A
   * tool without `execute` is left as it is.
   */
  wrapTools<TOOLS extends ToolSet>(tools: TOOLS): TOOLS {
    const wrapped: Record<string, TOOLS[keyof TOOLS]> = {};
    for (const [name, tool] of Object.entries(tools) as [string, TOOLS[keyof TOOLS]][]) {
      const execute = tool.execute;
      wrapped[name] =
        execute === undefined
          ? tool
          : {
              ...tool,
              execute: (input: unknown, options: ToolExecutionOptions<never>): unknown => {
                const recorded = this.#run.decideTool(name, JSON.stringify(input));
                return recorded ?? execute(input, options);
              },
            };
    }
    return wrapped as unknown as TOOLS;
  }

  /** End the run. */
  end(): void {
    this.#run.end();
  }

  /** `end`, for `using`. */
  [Symbol.dispose](): void {
    this.end();
  }

  async #generate(params: LanguageModelV4CallOptions): Promise<LanguageModelV4GenerateResult> {
    const call = this.#run.beginModelCall();
    try {
      const served = this.#serve(call, params);
      const result = await otelContext.with(call.context, () =>
        served.target.doGenerate(served.params),
      );
      call.succeed(readUsage(result.usage, result.response?.modelId ?? served.target.modelId));
      return result;
    } catch (error) {
      call.fail(readHttpStatus(error), error);
      throw error;
    }
  }

  async #stream(params: LanguageModelV4CallOptions): Promise<LanguageModelV4StreamResult> {
    const call = this.#run.beginModelCall();
    let result: LanguageModelV4StreamResult;
    let providerModel: string;
    try {
      const served = this.#serve(call, params);
      providerModel = served.target.modelId;
      result = await otelContext.with(call.context, () => served.target.doStream(served.params));
    } catch (error) {
      call.fail(readHttpStatus(error), error);
      throw error;
    }
    let usage: LanguageModelV4Usage | undefined;
    let failure: { readonly error: unknown } | undefined;
    const settle = new TransformStream<LanguageModelV4StreamPart, LanguageModelV4StreamPart>({
      transform(part, controller) {
        if (part.type === "response-metadata") {
          providerModel = part.modelId ?? providerModel;
        } else if (part.type === "finish") {
          usage = part.usage;
        } else if (part.type === "error") {
          failure ??= { error: part.error };
        }
        controller.enqueue(part);
      },
      flush() {
        if (failure !== undefined) {
          call.fail(readHttpStatus(failure.error), failure.error);
        } else {
          call.succeed(usage === undefined ? undefined : readUsage(usage, providerModel));
        }
      },
      cancel(reason) {
        call.fail(undefined, reason);
      },
    });
    return { ...result, stream: result.stream.pipeThrough(settle) };
  }

  /** `params` as the call is served: its system prompt, settings, tools, and the model it goes to. */
  #serve(call: ModelCall, params: LanguageModelV4CallOptions): ServedCall {
    const systemPrompt = call.systemPrompt;
    const prompt: LanguageModelV4Prompt = [
      { role: "system", content: systemPrompt },
      ...params.prompt.filter((message) => message.role !== "system"),
    ];
    const temperature = call.temperature ?? params.temperature;
    const maxOutputTokens = call.maxTokens ?? params.maxOutputTokens;
    const allowed = call.tools;
    const tools =
      allowed === undefined
        ? params.tools
        : params.tools?.filter((tool) => allowed.includes(tool.name));
    const chosen = call.chooseModel(
      this.#options.modelName,
      estimateTokens(countRequestBytes(readPromptTexts(prompt)), maxOutputTokens),
    );
    const target =
      chosen === this.#options.modelName ? this.#options.model : this.#options.models?.[chosen];
    if (target === undefined) {
      throw new UnregisteredModelError(chosen);
    }
    const served: LanguageModelV4CallOptions = { ...params, prompt };
    if (temperature !== undefined) {
      served.temperature = temperature;
    }
    if (maxOutputTokens !== undefined) {
      served.maxOutputTokens = maxOutputTokens;
    }
    if (tools !== undefined) {
      served.tools = tools;
    }
    return { target, params: served };
  }
}
