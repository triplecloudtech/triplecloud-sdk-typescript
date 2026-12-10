// The AI SDK sample agent and the done test of its adapter: a support agent whose system prompt a
// session study varies and whose temperature a call study varies, run against a fake language
// model and a stub delivery service serving signed bundles.
//
// Two replicas with one ticket key, sharing the store the session's conversation and ticket are
// kept in, serve turns of one session alternately and keep it on one arm; a ramp of the study
// reaches both and does not move the session; a third replica resumes it from the stored ticket;
// and an in-memory OpenTelemetry exporter receives each call's span, with its exposures and stamps.

import { generateText, type ModelMessage } from "ai";
import { afterEach, expect, test } from "vitest";

import { TripleCloudAiSdk } from "../../src/ai-sdk/index.js";
import { AgentParameters, ParameterSet } from "../../src/sdk/index.js";
import { attributes } from "../../src/sdk/telemetry/index.js";
import {
  CONCISE_PROMPT,
  CONFIG,
  DEFAULT_PROMPT,
  FRIENDLY_PROMPT,
  SESSION,
  Services,
  TICKET_KEY,
  findParent,
  pollIn,
  readExposures,
  sampleDocument,
  type Replica as RuntimeReplica,
} from "../agents.js";
import { Spans } from "../sdk/support.js";
import { FakeModel } from "./fake.js";

/** A conversation as the application stores it: its messages and its session ticket. */
interface Conversation {
  readonly messages: ModelMessage[];
  ticket?: string | undefined;
}

/** A replica: its runtime, fake model and the sample agent's adapter. */
class Replica {
  readonly fake = new FakeModel();
  readonly adapter: TripleCloudAiSdk;

  private constructor(
    readonly replica: RuntimeReplica,
    spans: Spans,
  ) {
    this.adapter = new TripleCloudAiSdk({
      runtime: replica.runtime,
      config: CONFIG,
      parameters: AgentParameters.withSystemPrompt(DEFAULT_PROMPT),
      model: this.fake.model,
      modelName: "default",
      tracerProvider: spans.provider,
    });
  }

  static async start(
    services: Services,
    spans: Spans,
    serial: number,
    conciseEnd: number,
  ): Promise<Replica> {
    const replica = await services.startRuntime(sampleDocument(conciseEnd), {
      serial,
      ticketKey: TICKET_KEY,
    });
    return new Replica(replica, spans);
  }

  /** One turn of the session's conversation; the system prompt it was sent. */
  async turn(conversation: Conversation, text: string): Promise<string | undefined> {
    conversation.messages.push({ role: "user", content: text });
    using run = this.adapter.startRun({ sessionId: SESSION, ticket: conversation.ticket });
    const result = await generateText({
      model: run.model,
      instructions: DEFAULT_PROMPT,
      messages: conversation.messages,
    });
    conversation.messages.push(...result.finalStep.response.messages);
    conversation.ticket = run.ticket;
    return this.fake.requests.at(-1)?.systemPrompt;
  }
}

const services = new Services();

afterEach(async () => {
  await services.stop();
});

test("a session keeps its arm across replicas, a ramp and a resume", async () => {
  const spans = new Spans();
  const conversation: Conversation = { messages: [] };
  const first = await Replica.start(services, spans, 5, 5000);
  const second = await Replica.start(services, spans, 5, 5000);

  // The parameters the agent declares, as its CI publishes them.
  const declared = new ParameterSet(CONFIG);
  AgentParameters.withSystemPrompt(DEFAULT_PROMPT).declareInto(declared);
  expect(declared.declares("system_prompt")).toBe(true);
  expect(declared.declares("temperature")).toBe(true);

  // Turns alternate between the replicas: the session is assigned once, then kept.
  expect(await first.turn(conversation, "Hi, my order is late.")).toBe(FRIENDLY_PROMPT);
  expect(await second.turn(conversation, "It is order 42.")).toBe(FRIENDLY_PROMPT);

  // The ramp reaches both replicas; the session stays where its ticket says.
  await pollIn(first.replica, 6, sampleDocument(9000));
  await pollIn(second.replica, 6, sampleDocument(9000));
  expect(await first.turn(conversation, "Any news?")).toBe(FRIENDLY_PROMPT);
  expect(await second.turn(conversation, "Thanks.")).toBe(FRIENDLY_PROMPT);

  // A third replica, started on the ramped bundle, resumes the session from the stored ticket.
  const third = await Replica.start(services, spans, 6, 9000);
  expect(await third.turn(conversation, "One more thing.")).toBe(FRIENDLY_PROMPT);
  // Without that ticket the ramped bundle puts the session in `concise`.
  expect(await third.turn({ messages: [] }, "Hello.")).toBe(CONCISE_PROMPT);
  // The conversation went on across the replicas: the third was sent the turns before it.
  expect(third.fake.requests[0]?.messageCount).toBeGreaterThan(8);

  // Each call's temperature is its arm's.
  for (const replica of [first, second, third]) {
    for (const request of replica.fake.requests) {
      expect([0.2, 0.9]).toContain(request.settings.temperature);
    }
  }

  const finished = spans.exporter.getFinishedSpans();
  const calls = finished.filter((span) => span.name === "chat");
  expect(calls).toHaveLength(6);
  for (const [index, call] of calls.entries()) {
    const stamps = call.attributes;
    expect(stamps[attributes.CONFIG_NAME]).toBe(CONFIG);
    expect(stamps[attributes.BUNDLE_SERIAL]).toBe(index < 2 ? 5 : 6);
    expect(stamps[attributes.LIMIT_STEP]).toBe(1);
    expect(stamps[attributes.COST_USD]).toBeCloseTo(0.002 + 0.0008);
    // Each run is its own trace, opened under the agent's `invoke_agent` span.
    expect(findParent(finished, call).name).toBe(`invoke_agent ${CONFIG}`);

    const exposed = readExposures(call);
    // The first turn and the turn without a ticket are assigned; the rest keep the ticket's arm.
    const promptReason = index === 0 || index === 5 ? "assigned" : "from_ticket";
    const promptArm = index === 5 ? "concise" : "friendly";
    expect(exposed).toContainEqual([`${CONFIG}/prompt`, promptArm, promptReason]);
    const temperatureArms = exposed.filter(([key]) => key === `${CONFIG}/temperature`);
    expect(temperatureArms).toHaveLength(1);
    expect(["cool", "warm"]).toContain(temperatureArms[0]?.[1]);
  }
});
