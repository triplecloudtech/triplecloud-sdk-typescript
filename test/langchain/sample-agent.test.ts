// The LangChain.js sample agent and the done test of its adapter: a support agent whose system
// prompt a session study varies and whose temperature a call study varies, run against a fake
// chat model and a stub delivery service serving signed bundles.
//
// Two replicas with one ticket key, sharing the checkpointer the session's thread is kept in, serve
// turns of one session alternately and keep it on one arm; a ramp of the study reaches both and
// does not move the session; a third replica resumes it from the ticket stored with the thread;
// and an in-memory OpenTelemetry exporter receives each call's span, with its exposures and stamps.

import { MemorySaver, type BaseCheckpointSaver } from "@langchain/langgraph";
import { createAgent } from "langchain";
import { afterEach, expect, test } from "vitest";

import { createTripleCloudMiddleware } from "../../src/langchain/index.js";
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
import { FakeChat } from "./fake.js";

/** A replica: its runtime, fake chat model and spans. */
class Replica {
  readonly llm = new FakeChat();

  private constructor(
    readonly replica: RuntimeReplica,
    readonly spans: Spans,
  ) {}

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

  /** The sample agent on this replica, its threads kept by `checkpointer`. */
  agent(checkpointer: BaseCheckpointSaver) {
    return createAgent({
      model: this.llm,
      systemPrompt: DEFAULT_PROMPT,
      middleware: [
        createTripleCloudMiddleware({
          runtime: this.replica.runtime,
          config: CONFIG,
          parameters: AgentParameters.withSystemPrompt(DEFAULT_PROMPT),
          modelName: "default",
          tracerProvider: this.spans.provider,
        }),
      ],
      checkpointer,
    });
  }

  /** One turn of the session's thread; the system prompt it was sent. */
  async turn(checkpointer: BaseCheckpointSaver, text: string): Promise<string | undefined> {
    await this.agent(checkpointer).invoke(
      { messages: [{ role: "user", content: text }] },
      { configurable: { thread_id: SESSION } },
    );
    return this.llm.requests.at(-1)?.systemPrompt;
  }
}

const services = new Services();

afterEach(async () => {
  await services.stop();
});

test("a session keeps its arm across replicas, a ramp and a resume", async () => {
  const spans = new Spans();
  const threads = new MemorySaver();
  const first = await Replica.start(services, spans, 5, 5000);
  const second = await Replica.start(services, spans, 5, 5000);

  // The parameters the agent declares, as its CI publishes them.
  const declared = new ParameterSet(CONFIG);
  AgentParameters.withSystemPrompt(DEFAULT_PROMPT).declareInto(declared);
  expect(declared.declares("system_prompt")).toBe(true);
  expect(declared.declares("temperature")).toBe(true);

  // Turns alternate between the replicas: the session is assigned once, then kept.
  expect(await first.turn(threads, "Hi, my order is late.")).toBe(FRIENDLY_PROMPT);
  expect(await second.turn(threads, "It is order 42.")).toBe(FRIENDLY_PROMPT);

  // The ramp reaches both replicas; the session stays where its ticket says.
  await pollIn(first.replica, 6, sampleDocument(9000));
  await pollIn(second.replica, 6, sampleDocument(9000));
  expect(await first.turn(threads, "Any news?")).toBe(FRIENDLY_PROMPT);
  expect(await second.turn(threads, "Thanks.")).toBe(FRIENDLY_PROMPT);

  // A third replica, started on the ramped bundle, resumes the session from the stored ticket.
  const third = await Replica.start(services, spans, 6, 9000);
  expect(await third.turn(threads, "One more thing.")).toBe(FRIENDLY_PROMPT);
  // Without that ticket the ramped bundle puts the session in `concise`.
  expect(await third.turn(new MemorySaver(), "Hello.")).toBe(CONCISE_PROMPT);
  // The conversation went on across the replicas: the third was sent the turns before it.
  expect(third.llm.requests[0]?.messages.length).toBeGreaterThan(8);

  // Each call's temperature is its arm's.
  for (const replica of [first, second, third]) {
    for (const request of replica.llm.requests) {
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
