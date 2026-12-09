// A fake LangChain.js chat model: it answers each request from a script, or with a short text,
// reports the same usage every time, and keeps the requests it was sent.

import type { BaseChatModelCallOptions } from "@langchain/core/language_models/chat_models";
import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { AIMessage, SystemMessage, type BaseMessage } from "@langchain/core/messages";
import type { ChatResult } from "@langchain/core/outputs";

import { FAKE_MODEL, INPUT_TOKENS, OUTPUT_TOKENS } from "../agents.js";

/** The call options the fake takes: the agent's tools, and the settings a call is served. */
interface FakeCallOptions extends BaseChatModelCallOptions {
  readonly tools?: readonly unknown[];
  readonly temperature?: number;
  readonly maxTokens?: number;
}

/** One request the fake was sent. */
export interface FakeRequest {
  readonly messages: readonly BaseMessage[];
  readonly settings: {
    readonly temperature: number | undefined;
    readonly maxTokens: number | undefined;
  };
  readonly tools: readonly string[];
  readonly systemPrompt: string | undefined;
}

/** An answer calling tool `name` with no arguments. */
export function toolCall(callId: string, name: string): AIMessage {
  return new AIMessage({ content: "", tool_calls: [{ name, args: {}, id: callId }] });
}

/** The name of a tool the agent bound, as the request holds it. */
function readToolName(tool: unknown): string {
  return typeof tool === "object" &&
    tool !== null &&
    "name" in tool &&
    typeof tool.name === "string"
    ? tool.name
    : "";
}

/** The shared record of a fake and every copy LangChain binds of it. */
interface FakeLog {
  readonly script: AIMessage[];
  readonly requests: FakeRequest[];
  readonly error: Error | undefined;
}

/** The fake. Its requests are kept across the copies LangChain binds. */
export class FakeChat extends BaseChatModel<FakeCallOptions> {
  readonly #log: FakeLog;

  /** A fake answering with `script` in order, then with a short text; or failing with `error`. */
  constructor(script: readonly AIMessage[] = [], error?: Error) {
    super({});
    this.#log = { script: [...script], requests: [], error };
  }

  get requests(): readonly FakeRequest[] {
    return this.#log.requests;
  }

  override _llmType(): string {
    return "fake";
  }

  override bindTools(tools: readonly unknown[], kwargs?: Partial<FakeCallOptions>): this {
    return this.withConfig({ ...kwargs, tools }) as unknown as this;
  }

  override _generate(
    messages: BaseMessage[],
    options: this["ParsedCallOptions"],
  ): Promise<ChatResult> {
    const first = messages[0];
    this.#log.requests.push({
      messages,
      settings: { temperature: options.temperature, maxTokens: options.maxTokens },
      tools: (options.tools ?? []).map(readToolName),
      systemPrompt: first instanceof SystemMessage ? first.text : undefined,
    });
    if (this.#log.error !== undefined) {
      return Promise.reject(this.#log.error);
    }
    const scripted = this.#log.script.shift();
    // The message class's default structure types usage as absent: build it as core declares it.
    const message = new AIMessage({
      content: scripted?.content ?? "Happy to help.",
      tool_calls: scripted?.tool_calls ?? [],
      usage_metadata: {
        input_tokens: INPUT_TOKENS,
        output_tokens: OUTPUT_TOKENS,
        total_tokens: INPUT_TOKENS + OUTPUT_TOKENS,
      },
      response_metadata: { model_name: FAKE_MODEL },
    } as unknown as ConstructorParameters<typeof AIMessage>[0]);
    return Promise.resolve({ generations: [{ text: message.text, message }] });
  }
}

/** A provider error answering with HTTP `status`. */
export class ProviderError extends Error {
  override readonly name = "ProviderError";
  readonly status: number;

  constructor(status: number) {
    super(`the provider answered ${String(status)}`);
    this.status = status;
  }
}
