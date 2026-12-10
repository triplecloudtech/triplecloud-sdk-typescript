// A fake AI SDK language model: it answers each request from a script, or with a short text,
// reports the same usage every time, and keeps the requests it was sent.

import type {
  LanguageModelV4CallOptions,
  LanguageModelV4Content,
  LanguageModelV4GenerateResult,
  LanguageModelV4StreamPart,
  LanguageModelV4Usage,
} from "@ai-sdk/provider";
import { simulateReadableStream } from "ai";
import { MockLanguageModelV4 } from "ai/test";

import { FAKE_MODEL, INPUT_TOKENS, OUTPUT_TOKENS } from "../agents.js";

const USAGE: LanguageModelV4Usage = {
  inputTokens: {
    total: INPUT_TOKENS,
    noCache: INPUT_TOKENS,
    cacheRead: undefined,
    cacheWrite: undefined,
  },
  outputTokens: { total: OUTPUT_TOKENS, text: OUTPUT_TOKENS, reasoning: undefined },
};

/** An answer calling tool `name` with no arguments. */
export function toolCall(callId: string, name: string): LanguageModelV4Content[] {
  return [{ type: "tool-call", toolCallId: callId, toolName: name, input: "{}" }];
}

/** One request the fake was sent. */
export class FakeRequest {
  readonly options: LanguageModelV4CallOptions;

  constructor(options: LanguageModelV4CallOptions) {
    this.options = options;
  }

  get systemPrompt(): string | undefined {
    const first = this.options.prompt[0];
    return first?.role === "system" ? first.content : undefined;
  }

  get settings(): Record<string, number | undefined> {
    return {
      temperature: this.options.temperature,
      maxOutputTokens: this.options.maxOutputTokens,
    };
  }

  get tools(): string[] {
    return (this.options.tools ?? []).map((tool) => tool.name);
  }

  get messageCount(): number {
    return this.options.prompt.length;
  }
}

/** The fake: a mock language model with a script and a record of its requests. */
export class FakeModel {
  readonly requests: FakeRequest[] = [];
  readonly model: MockLanguageModelV4;
  readonly #script: LanguageModelV4Content[][];

  /** A fake answering with `script` in order, then with a short text; or failing with `error`. */
  constructor(script: LanguageModelV4Content[][] = [], error?: Error, modelId = FAKE_MODEL) {
    this.#script = [...script];
    this.model = new MockLanguageModelV4({
      modelId,
      doGenerate: (options) => {
        this.requests.push(new FakeRequest(options));
        if (error !== undefined) {
          return Promise.reject(error);
        }
        return Promise.resolve(this.#answer());
      },
      doStream: (options) => {
        this.requests.push(new FakeRequest(options));
        const text = this.#answer().content.find((part) => part.type === "text")?.text ?? "";
        const chunks: LanguageModelV4StreamPart[] = [
          { type: "stream-start", warnings: [] },
          { type: "response-metadata", modelId: FAKE_MODEL },
          { type: "text-start", id: "t1" },
          { type: "text-delta", id: "t1", delta: text },
          { type: "text-end", id: "t1" },
          { type: "finish", usage: USAGE, finishReason: { unified: "stop", raw: undefined } },
        ];
        return Promise.resolve({ stream: simulateReadableStream({ chunks }) });
      },
    });
  }

  #answer(): LanguageModelV4GenerateResult {
    const content = this.#script.shift() ?? [{ type: "text", text: "Happy to help." }];
    const callsTools = content.some((part) => part.type === "tool-call");
    return {
      content,
      finishReason: { unified: callsTools ? "tool-calls" : "stop", raw: undefined },
      usage: USAGE,
      response: { modelId: FAKE_MODEL },
      warnings: [],
    };
  }
}

/** A provider error answering with HTTP `status`. */
export class ProviderError extends Error {
  override readonly name = "ProviderError";
  readonly statusCode: number;

  constructor(statusCode: number) {
    super(`the provider answered ${String(statusCode)}`);
    this.statusCode = statusCode;
  }
}
