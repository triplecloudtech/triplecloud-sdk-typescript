// Trace scopes against a stub delivery service: one snapshot per trace, the critical kill that
// breaks it, the call sequence, safe mode, and sessions that keep their arms across turns, replicas
// and sub-agents through the session ticket.

import { ROOT_CONTEXT, propagation, type Baggage, type Context } from "@opentelemetry/api";
import { afterEach, expect, test } from "vitest";
import { z } from "zod";

import {
  BundleDelivery,
  KillSeverity,
  MAX_BAGGAGE_TICKET_BYTES,
  Parameter,
  Runtime,
  TICKET_BAGGAGE_KEY,
  TraceId,
  TraceIdentity,
  type KillStep,
  type TraceScope,
} from "../../src/sdk/index.js";
import {
  ENVIRONMENT,
  SDK_KEY,
  StubDelivery,
  TestSigner,
  WAIT_MS,
  WORKSPACE_ID,
  full,
  keyListBody,
  killEvent,
  payload,
  readNow,
} from "./support.js";

const CONFIG = "support-agent";
const TICKET_KEY = new Uint8Array(32).fill(7);
const OTHER_TICKET_KEY = new Uint8Array(32).fill(8);
const SIGNER = new TestSigner("k1", 1);
const TEMPERATURE = new Parameter("temperature", z.number(), 0, { isCallScoped: true });
const TONE = new Parameter("tone", z.string(), "default");

function documentWithTemperature(temperature: string): string {
  return `{"parameters": {"temperature": ${temperature}}, "studies": []}`;
}

/**
 * A session study on `tone`: arm `short` owns slots `[0, shortEnd)`. With the stub's workspace and
 * salt `tone-v1`, `session-1` lands in slot 5677 and `session-4` in slot 1936.
 */
function documentWithToneArm(shortEnd: number): string {
  return (
    '{"parameters": {"tone": "long"}, "studies": [{' +
    '"name": "tone", "unit": "session", "layer": "writer", "salt": "tone-v1",' +
    '"fallback": {"exclude": true},' +
    `"arms": [{"name": "short", "slots": [0, ${String(shortEnd)}], ` +
    '"parameters": {"tone": "short"}}]}]}'
  );
}

function traceId(seed: number): TraceId {
  return TraceId.fromBytes(new Uint8Array(16).fill(seed));
}

/** A stub service whose first poll brings a bundle, and a runtime started against it. */
class Replica {
  private constructor(
    readonly service: StubDelivery,
    readonly runtime: Runtime,
  ) {}

  static async start(serial: number, document: string, ticketKey: Uint8Array): Promise<Replica> {
    const service = await StubDelivery.start(keyListBody(SIGNER));
    service.script(full(SIGNER.sign(payload(serial, document)), `e${String(serial)}`));
    const delivery = await service.startDelivery({ killStreamReconnectDelayMs: 20 });
    return new Replica(service, new Runtime(delivery, { ticketKey }));
  }

  /** Make the runtime's next poll bring bundle `serial` of `document`. */
  async pollIn(serial: number, document: string): Promise<void> {
    this.service.script(full(SIGNER.sign(payload(serial, document)), `e${String(serial)}`));
    await this.runtime.delivery.poll();
    expect(this.runtime.delivery.held?.serial).toBe(BigInt(serial));
  }
}

const replicas: Replica[] = [];

afterEach(async () => {
  await Promise.all(replicas.splice(0).map((replica) => replica.service.stop()));
});

async function startReplica(
  serial: number,
  document: string,
  ticketKey: Uint8Array = TICKET_KEY,
): Promise<Replica> {
  const replica = await Replica.start(serial, document, ticketKey);
  replicas.push(replica);
  return replica;
}

/** The temperature the scope's next call is served, which must come from the bundle. */
function temperatureOf(scope: TraceScope): number {
  const read = scope.beginCall(CONFIG).read(TEMPERATURE);
  expect(read.source).toEqual({ kind: "override" });
  return read.value;
}

async function lastKillIs(delivery: BundleDelivery, step: KillStep): Promise<void> {
  const status = await delivery.waitForStatus(
    ({ lastKill }) =>
      JSON.stringify(lastKill, stringifyBigint) === JSON.stringify(step, stringifyBigint),
    WAIT_MS,
  );
  expect(status?.lastKill).toEqual(step);
}

function stringifyBigint(_key: string, value: unknown): unknown {
  return typeof value === "bigint" ? value.toString() : value;
}

test("a new bundle reaches new traces only", async () => {
  const replica = await startReplica(5, documentWithTemperature("0.5"));
  const inFlight = replica.runtime.joinTrace(new TraceIdentity({ traceId: traceId(1) }));
  expect(temperatureOf(inFlight)).toBe(0.5);

  await replica.pollIn(6, documentWithTemperature("0.9"));

  expect(temperatureOf(inFlight)).toBe(0.5);
  expect(inFlight.serial).toBe(5n);
  expect(inFlight.isKilled).toBe(false);
  const fresh = replica.runtime.joinTrace(new TraceIdentity({ traceId: traceId(2) }));
  expect(temperatureOf(fresh)).toBe(0.9);
  expect(fresh.serial).toBe(6n);
});

test("a best-effort kill reaches new traces and a critical one every trace in flight", async () => {
  const replica = await startReplica(5, documentWithTemperature("0.5"));
  const delivery = replica.runtime.delivery;
  const stream = delivery.spawnKillStream();
  let inFlight: TraceScope;
  let afterBestEffort: TraceScope;
  try {
    const connection = await replica.service.nextKillConnection();
    inFlight = replica.runtime.joinTrace(new TraceIdentity({ traceId: traceId(1) }));
    expect(temperatureOf(inFlight)).toBe(0.5);

    connection.send(
      killEvent(
        6,
        KillSeverity.BEST_EFFORT,
        SIGNER.sign(payload(6, documentWithTemperature("0.6"))),
      ),
    );
    await lastKillIs(delivery, { kind: "applied", serial: 6n, hasSwapped: true });
    expect(temperatureOf(inFlight)).toBe(0.5);
    expect(inFlight.isKilled).toBe(false);
    afterBestEffort = replica.runtime.joinTrace(new TraceIdentity({ traceId: traceId(2) }));
    expect(temperatureOf(afterBestEffort)).toBe(0.6);

    connection.send(
      killEvent(7, KillSeverity.CRITICAL, SIGNER.sign(payload(7, documentWithTemperature("0.0")))),
    );
    await lastKillIs(delivery, { kind: "applied", serial: 7n, hasSwapped: true });
  } finally {
    await stream.stop();
  }

  // Both traces in flight take the kill's bundle at their next call, and stay killed.
  for (const scope of [inFlight, afterBestEffort]) {
    const call = scope.beginCall(CONFIG);
    expect(call.read(TEMPERATURE).value).toBe(0);
    expect(call.isKilled).toBe(true);
    expect(call.bundle?.serial).toBe(7n);
    expect(scope.beginCall(CONFIG).isKilled).toBe(true);
  }
  // A trace opened after the kill has seen it: it is not killed.
  const afterCritical = replica.runtime.joinTrace(new TraceIdentity({ traceId: traceId(3) }));
  expect(afterCritical.beginCall(CONFIG).isKilled).toBe(false);
});

test("calls of a trace are numbered from zero across everyone who joins it", async () => {
  const { runtime } = await startReplica(5, documentWithTemperature("0.5"));
  const agent = runtime.joinTrace(new TraceIdentity({ traceId: traceId(1) }));
  const tool = runtime.joinTrace(new TraceIdentity({ traceId: traceId(1), sessionId: "ignored" }));
  const other = runtime.joinTrace(new TraceIdentity({ traceId: traceId(2) }));
  expect(runtime.openTraceCount).toBe(2);

  const sequences = [agent, tool, agent, other].map(
    (scope) => scope.beginCall(CONFIG).callSequence,
  );

  expect(sequences).toEqual([0, 1, 2, 0]);
  agent.release();
  agent.release();
  // Another holder still has the trace: the second release of one handle does not end it.
  expect(runtime.openTraceCount).toBe(2);
  tool.release();
  // The last holder let go: the trace ends, and a join opens it afresh.
  expect(runtime.openTraceCount).toBe(1);
  using reopened = runtime.joinTrace(new TraceIdentity({ traceId: traceId(1) }));
  expect(reopened.beginCall(CONFIG).callSequence).toBe(0);
});

test("a runtime that never held a bundle serves code defaults", async () => {
  const delivery = await BundleDelivery.start({
    baseUrl: "http://127.0.0.1:9",
    sdkKey: SDK_KEY,
    workspaceId: WORKSPACE_ID,
    environment: ENVIRONMENT,
    clock: readNow,
  });
  const runtime = new Runtime(delivery);
  const scope = runtime.joinTrace(
    new TraceIdentity({ traceId: traceId(1), sessionId: "session-1" }),
  );

  const call = scope.beginCall(CONFIG);

  expect(call.isSafeMode).toBe(true);
  expect(call.callSequence).toBe(0);
  expect(call.read(TEMPERATURE)).toEqual({
    value: 0,
    source: { kind: "default", reason: "no_decision" },
  });
  expect(scope.ticket).toBeUndefined();
  expect(scope.serial).toBeUndefined();
});

/**
 * One turn of `sessionId`: a new trace starting from `ticket`; the tone it is served and the ticket
 * it leaves.
 */
function turn(
  runtime: Runtime,
  traceSeed: number,
  sessionId: string,
  ticket: string | undefined,
): [string, string | undefined] {
  using scope = runtime.joinTrace(
    new TraceIdentity({ traceId: traceId(traceSeed), sessionId, ticket }),
  );
  const tone = scope.beginCall(CONFIG).read(TONE).value;
  return [tone, scope.ticket];
}

test("two replicas with one ticket key keep a session on its arm through a ramp", async () => {
  const first = await startReplica(5, documentWithToneArm(5000));
  const second = await startReplica(5, documentWithToneArm(5000));

  // At 50%, session-1 (slot 5677) is in no arm and session-4 (slot 1936) is in `short`.
  let [tone1, ticket1] = turn(first.runtime, 1, "session-1", undefined);
  const [tone4, ticket4] = turn(first.runtime, 2, "session-4", undefined);
  expect([tone1, tone4]).toEqual(["long", "short"]);
  expect(ticket1).toBeDefined();
  expect(ticket4).toBeDefined();

  // The ramp to 100% reaches both replicas.
  await first.pollIn(6, documentWithToneArm(10_000));
  await second.pollIn(6, documentWithToneArm(10_000));

  // Turns alternate between the replicas, each starting from the ticket the last one left.
  [tone1, ticket1] = turn(second.runtime, 3, "session-1", ticket1);
  expect(tone1).toBe("long");
  [tone1, ticket1] = turn(first.runtime, 4, "session-1", ticket1);
  expect(tone1).toBe("long");
  expect(turn(second.runtime, 5, "session-4", ticket4)[0]).toBe("short");
  // Without the ticket, the ramped bundle puts session-1 in `short`: the ticket did the work.
  expect(turn(second.runtime, 6, "session-1", undefined)[0]).toBe("short");

  // A sub-agent on another replica, in a trace of its own, reads the ticket from Baggage.
  const parent = first.runtime.joinTrace(
    new TraceIdentity({ traceId: traceId(7), sessionId: "session-1", ticket: ticket1 }),
  );
  const handoff = parent.contextWithTicket(ROOT_CONTEXT);
  expect(handoff.propagation).toBe("propagated");
  const subAgent = second.runtime.joinTrace(
    new TraceIdentity({ traceId: traceId(8), sessionId: "session-1" }).withTicketFromBaggage(
      handoff.context,
    ),
  );
  const call = subAgent.beginCall(CONFIG);
  expect(call.read(TONE).value).toBe("long");
  expect(call.isTicketRejected).toBe(false);
});

test("a ticket signed with another key is rejected and the session evaluated afresh", async () => {
  const first = await startReplica(5, documentWithToneArm(5000));
  const other = await startReplica(5, documentWithToneArm(10_000), OTHER_TICKET_KEY);
  const [, ticket] = turn(first.runtime, 1, "session-1", undefined);
  expect(ticket).toBeDefined();

  const scope = other.runtime.joinTrace(
    new TraceIdentity({ traceId: traceId(2), sessionId: "session-1", ticket }),
  );
  const call = scope.beginCall(CONFIG);

  expect(call.isTicketRejected).toBe(true);
  expect(call.read(TONE).value).toBe("short");
  expect(scope.ticket).not.toBe(ticket);
});

function contextWithEntries(entries: Record<string, string>, context = ROOT_CONTEXT): Context {
  return propagation.setBaggage(
    context,
    propagation.createBaggage(
      Object.fromEntries(Object.entries(entries).map(([key, value]) => [key, { value }])),
    ),
  );
}

function baggageOf(context: Context): Baggage {
  return propagation.getBaggage(context) ?? propagation.createBaggage();
}

test("a ticket travels in Baggage beside the caller's entries unless it does not fit", async () => {
  const { runtime } = await startReplica(5, documentWithToneArm(5000));
  const incoming = contextWithEntries({ tenant: "acme" });
  const withoutTicket = runtime.joinTrace(new TraceIdentity({ traceId: traceId(1) }));

  const noTicket = withoutTicket.contextWithTicket(incoming);

  expect(noTicket.propagation).toBe("no_ticket");
  expect(baggageOf(noTicket.context).getEntry(TICKET_BAGGAGE_KEY)).toBeUndefined();

  const [, ticket] = turn(runtime, 2, "session-1", undefined);
  expect(ticket).toBeDefined();
  const withTicket = runtime.joinTrace(new TraceIdentity({ traceId: traceId(3), ticket }));
  const handoff = withTicket.contextWithTicket(incoming);
  expect(handoff.propagation).toBe("propagated");
  expect(baggageOf(handoff.context).getEntry(TICKET_BAGGAGE_KEY)?.value).toBe(ticket);
  expect(baggageOf(handoff.context).getEntry("tenant")?.value).toBe("acme");

  // An explicit ticket wins over the one in Baggage.
  const identity = new TraceIdentity({
    traceId: traceId(4),
    ticket: "explicit",
  }).withTicketFromBaggage(handoff.context);
  expect(identity.ticket).toBe("explicit");

  // The bound: a ticket one byte past it, and one at it.
  for (const [length, expected] of [
    [MAX_BAGGAGE_TICKET_BYTES + 1, "too_large"],
    [MAX_BAGGAGE_TICKET_BYTES, "propagated"],
  ] as const) {
    using scope = runtime.joinTrace(
      new TraceIdentity({ traceId: traceId(5), ticket: "t".repeat(length) }),
    );
    expect(scope.contextWithTicket(incoming).propagation, String(length)).toBe(expected);
  }

  // Baggage already near W3C's total limit has no room for the ticket.
  const crowded = contextWithEntries(
    Object.fromEntries(
      Array.from({ length: 8 }, (_, index) => [`entry${String(index)}`, "x".repeat(1000)]),
    ),
  );
  const tooCrowded = withTicket.contextWithTicket(crowded);
  expect(tooCrowded.propagation).toBe("too_large");
  expect(baggageOf(tooCrowded.context).getEntry(TICKET_BAGGAGE_KEY)).toBeUndefined();
  expect(baggageOf(tooCrowded.context).getAllEntries()).toHaveLength(8);

  // Baggage at W3C's entry limit has no room for one more, but a ticket replaces its own.
  const fullOfEntries = contextWithEntries(
    Object.fromEntries(Array.from({ length: 64 }, (_, index) => [`entry${String(index)}`, "x"])),
  );
  expect(withTicket.contextWithTicket(fullOfEntries).propagation).toBe("too_large");
  const oneShort = propagation.setBaggage(
    fullOfEntries,
    baggageOf(fullOfEntries).removeEntry("entry0"),
  );
  const filled = withTicket.contextWithTicket(oneShort);
  expect(filled.propagation).toBe("propagated");
  const replaced = withTicket.contextWithTicket(filled.context);
  expect(replaced.propagation).toBe("propagated");
  expect(baggageOf(replaced.context).getAllEntries()).toHaveLength(64);
});
