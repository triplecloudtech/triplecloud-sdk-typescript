// The kill stream against a stub delivery service: which kills are applied, ignored or refused,
// the frames that make the replica poll, and the connection's cursor, idle timeout and retries.

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { afterEach, beforeEach, expect, test } from "vitest";

import {
  BundleDelivery,
  KillSeverity,
  UnknownKeyError,
  type DeliveryOptionsInit,
  type DeliveryStatus,
  type KillStep,
} from "../../src/sdk/index.js";
import {
  NOW,
  StubDelivery,
  TestSigner,
  WAIT_MS,
  full,
  keyListBody,
  killEvent,
  payload,
} from "./support.js";

const DOCUMENT = '{"parameters":{"temperature":0.2}}';
const IDLE_TIMEOUT_MS = 400;
const RECONNECT_DELAY_MS = 20;
const SIGNER = new TestSigner("k1", 1);
const { CRITICAL, BEST_EFFORT, UNSPECIFIED } = KillSeverity;

let service: StubDelivery;
let stateDir: string;

beforeEach(async () => {
  service = await StubDelivery.start(keyListBody(SIGNER));
  stateDir = await mkdtemp(join(tmpdir(), "triplecloud-state-"));
});

afterEach(async () => {
  await service.stop();
  await rm(stateDir, { recursive: true, force: true });
});

/** A replica of the service, whose first poll brings bundle `serial`. */
function start(serial = 5, changes: Partial<DeliveryOptionsInit> = {}): Promise<BundleDelivery> {
  service.script(full(SIGNER.sign(payload(serial, DOCUMENT)), `e${serial}`));
  return service.startDelivery({
    killStreamIdleTimeoutMs: IDLE_TIMEOUT_MS,
    killStreamReconnectDelayMs: RECONNECT_DELAY_MS,
    ...changes,
  });
}

async function waitFor(
  delivery: BundleDelivery,
  predicate: (status: DeliveryStatus) => boolean,
): Promise<void> {
  expect(await delivery.waitForStatus(predicate, WAIT_MS)).toBeDefined();
}

function lastKillIs(delivery: BundleDelivery, step: KillStep): Promise<void> {
  return waitFor(delivery, (status) => {
    try {
      expect(status.lastKill).toEqual(step);
      return true;
    } catch {
      return false;
    }
  });
}

async function pollsReach(count: number): Promise<void> {
  const deadline = Date.now() + WAIT_MS;
  while (service.pollRequests.length < count) {
    expect(Date.now() < deadline, `the service received ${count} polls`).toBe(true);
    await sleep(10);
  }
}

test("a kill above the cursor swaps the bundle and is recorded", async () => {
  const delivery = await start(5, { stateDir });
  expect(delivery.lastCriticalKill).toBeUndefined();
  const stream = delivery.spawnKillStream();
  try {
    const connection = await service.nextKillConnection();
    expect(connection.lastEventId).toBe("5");

    connection.send(killEvent(6, CRITICAL, SIGNER.sign(payload(6, "{}"))));

    await lastKillIs(delivery, { kind: "applied", serial: 6n, hasSwapped: true });
    expect(delivery.held?.serial).toBe(6n);
    expect(delivery.held?.origin).toBe("kill");
    expect(delivery.lastCriticalKill).toBe(6n);
    expect(delivery.status.killCursor).toBe(6n);
    expect(delivery.status.isKillStreamOpen).toBe(true);
    const kills = delivery.appliedKills;
    expect(kills).toHaveLength(1);
    expect(kills[0]?.serial).toBe(6n);
    expect(kills[0]?.severity).toBe("critical");
    expect(kills[0]?.target.pointer).toBe("/parameters/temperature");
    expect(kills[0]?.hasSwapped).toBe(true);
    expect(kills[0]?.appliedAt).toEqual(NOW);
    // The swap cleared the ETag, so the next poll asks for the whole bundle.
    await delivery.poll();
    expect(service.pollRequests.at(-1)?.etag).toBe("");
  } finally {
    await stream.stop();
  }
  expect(stream.isRunning).toBe(false);

  // The swap reached the state directory: a restart with the service down holds the kill's
  // bundle.
  const options = service.options({ stateDir });
  await service.stop();
  const restarted = await BundleDelivery.start(options);
  expect(restarted.held?.serial).toBe(6n);
});

test("kills sharing a bundle are each applied even after a poll brings it", async () => {
  const delivery = await start();
  const latest = SIGNER.sign(payload(7, "{}"));
  const stream = delivery.spawnKillStream();
  try {
    const connection = await service.nextKillConnection();
    connection.send(killEvent(6, BEST_EFFORT, latest));
    await lastKillIs(delivery, { kind: "applied", serial: 6n, hasSwapped: true });
    expect(delivery.held?.serial).toBe(7n);
    expect(delivery.lastCriticalKill).toBeUndefined();

    // The poll brings the held serial back: a re-sign, which leaves the cursor at the kill.
    service.script(full(latest, "e7"));
    await delivery.poll();
    expect(delivery.status.killCursor).toBe(6n);

    connection.send(killEvent(7, UNSPECIFIED, latest));
    await lastKillIs(delivery, { kind: "applied", serial: 7n, hasSwapped: false });
  } finally {
    await stream.stop();
  }

  expect(delivery.appliedKills.map((kill) => [kill.serial, kill.severity])).toEqual([
    [6n, "best_effort"],
    [7n, "critical"],
  ]);
  expect(delivery.lastCriticalKill).toBe(7n);
  expect(delivery.held?.origin).toBe("poll");
});

test("a kill at or below the cursor is ignored without a poll", async () => {
  const delivery = await start();
  const stream = delivery.spawnKillStream();
  try {
    const connection = await service.nextKillConnection();
    connection.send(killEvent(5, CRITICAL, SIGNER.sign(payload(9, "{}"))));
    await lastKillIs(delivery, { kind: "ignored", serial: 5n, cursor: 5n });
  } finally {
    await stream.stop();
  }

  expect(delivery.held?.serial).toBe(5n);
  expect(delivery.appliedKills).toEqual([]);
  expect(service.pollRequests).toHaveLength(1);
});

test("a refused kill records nothing and polls", async () => {
  const stranger = new TestSigner("k9", 9);
  const delivery = await start();
  const stream = delivery.spawnKillStream();
  try {
    const connection = await service.nextKillConnection();
    connection.send(killEvent(7, CRITICAL, SIGNER.sign(payload(6, "{}"))));
    await lastKillIs(delivery, {
      kind: "refused",
      serial: 7n,
      refusal: { kind: "bundleOlderThanKill" },
    });
    await pollsReach(2);

    connection.send(killEvent(8, CRITICAL, stranger.sign(payload(8, "{}"))));
    await waitFor(delivery, ({ lastKill }) => {
      const refusal = lastKill?.kind === "refused" ? lastKill.refusal : undefined;
      return (
        lastKill?.kind === "refused" &&
        lastKill.serial === 8n &&
        refusal?.kind === "verification" &&
        refusal.error instanceof UnknownKeyError
      );
    });
    await pollsReach(3);
  } finally {
    await stream.stop();
  }

  expect(delivery.held?.serial).toBe(5n);
  expect(delivery.appliedKills).toEqual([]);
  expect(delivery.status.killCursor).toBe(5n);
});

test("resync and unreadable frames poll and heartbeats do not", async () => {
  const delivery = await start();
  const stream = delivery.spawnKillStream();
  try {
    const connection = await service.nextKillConnection();
    connection.send(": heartbeat\n\n");
    connection.send("event: resync\ndata:\n\n");
    await lastKillIs(delivery, { kind: "resync" });
    await pollsReach(2);

    const kill = killEvent(6, CRITICAL, SIGNER.sign(payload(6, "{}")));
    const afterId = kill.slice(kill.indexOf("\n") + 1);
    const unreadableFrames = [
      "event: something-new\ndata: 1\n\n",
      "id: 6\nevent: kill\ndata: not base64!\n\n",
      // Base64 that is not canonical: the padding bits are not zero.
      "id: 6\nevent: kill\ndata: AB==\n\n",
      `id: x6\n${afterId}`,
      `id: 0\n${afterId}`,
      "event: kill\ndata: \n\n",
    ];
    for (const [index, frame] of unreadableFrames.entries()) {
      connection.send(frame);
      await lastKillIs(delivery, { kind: "unreadable" });
      await pollsReach(3 + 2 * index);
      // A resync after each, so the next unreadable frame is a new last step.
      connection.send("event: resync\n\n");
      await lastKillIs(delivery, { kind: "resync" });
      await pollsReach(4 + 2 * index);
    }
  } finally {
    await stream.stop();
  }

  expect(delivery.appliedKills).toEqual([]);
});

test("a silent or closed connection is replaced from the cursor as it is then", async () => {
  const delivery = await start();
  const stream = delivery.spawnKillStream();
  try {
    const first = await service.nextKillConnection();
    expect(first.lastEventId).toBe("5");
    first.send(killEvent(6, BEST_EFFORT, SIGNER.sign(payload(6, "{}"))));
    await lastKillIs(delivery, { kind: "applied", serial: 6n, hasSwapped: true });

    // The first connection stays open but sends nothing: the replica drops it.
    const second = await service.nextKillConnection();
    expect(second.lastEventId).toBe("6");
    first.close();

    // Heartbeats keep a connection: nothing new opens while they come.
    for (let beat = 0; beat < 4; beat += 1) {
      await sleep(IDLE_TIMEOUT_MS / 2);
      second.send(": heartbeat\n\n");
    }
    await expect(service.nextKillConnection(50)).rejects.toThrow();

    second.close();
    const third = await service.nextKillConnection();
    expect(third.lastEventId).toBe("6");
  } finally {
    await stream.stop();
  }
});

test("a refused connection is retried until the stream opens", async () => {
  const delivery = await start();
  service.refuseKills(true);
  const stream = delivery.spawnKillStream();
  try {
    await sleep(RECONNECT_DELAY_MS * 4);
    expect(delivery.status.isKillStreamOpen).toBe(false);

    service.refuseKills(false);
    await service.nextKillConnection();
    await waitFor(delivery, (status) => status.isKillStreamOpen);
  } finally {
    await stream.stop();
  }
});

test("stopping the stream ends an open connection at once", async () => {
  const delivery = await start();
  const stream = delivery.spawnKillStream();
  await service.nextKillConnection();
  await waitFor(delivery, (status) => status.isKillStreamOpen);

  const startedAt = performance.now();
  await stream.stop();

  expect(stream.isRunning).toBe(false);
  // Well under the idle timeout: the stop closed the connection instead of waiting it out.
  expect(performance.now() - startedAt).toBeLessThan(IDLE_TIMEOUT_MS);
});
