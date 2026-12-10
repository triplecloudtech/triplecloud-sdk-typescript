// Delivery against a stub delivery service: every poll outcome, the signing keys, and the state
// directory that lets a replica start while the service is down.

import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { create, toBinary } from "@bufbuild/protobuf";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { IMPLEMENTED_FEATURE_LEVEL } from "../../src/evaluator/index.js";
import {
  BUNDLE_FILE,
  BundleDelivery,
  ExpiredBundleError,
  FullBundleSchema,
  InvalidSignatureError,
  PollResponseSchema,
  SDK_NAME,
  SIGNING_KEYS_FILE,
  SdkTooOldError,
  SignedBundleSchema,
  UnknownKeyError,
  type PollStep,
  type Refusal,
} from "../../src/sdk/index.js";
import {
  ENVIRONMENT,
  StubDelivery,
  TestSigner,
  WAIT_MS,
  delta,
  full,
  insertAll,
  keyListBody,
  noBundle,
  notModified,
  payload,
  sdkTooOld,
} from "./support.js";

const DOCUMENT = '{"parameters":{"temperature":0.2}}';
const SIGNER = new TestSigner("k1", 1);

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

function verificationError(step: PollStep | undefined): unknown {
  return step?.kind === "refused" && step.refusal.kind === "verification"
    ? step.refusal.error.constructor
    : undefined;
}

test("start holds a full bundle and polls with its etag after", async () => {
  service.script(full(SIGNER.sign(payload(5, DOCUMENT)), "e5"));

  const delivery = await service.startDelivery();

  expect(delivery.held?.serial).toBe(5n);
  expect(delivery.held?.origin).toBe("poll");
  expect(delivery.status.lastPoll).toEqual({ kind: "applied", serial: 5n, delivery: "full" });
  expect(await delivery.poll()).toEqual({ kind: "notModified" });
  const requests = service.pollRequests;
  expect(requests).toHaveLength(2);
  expect(requests[0]?.etag).toBe("");
  expect(requests[1]?.etag).toBe("e5");
  expect(requests[1]?.environment).toBe(ENVIRONMENT);
  expect(requests[1]?.sdkName).toBe(SDK_NAME);
  expect(requests[1]?.sdkFeatureLevel).toBe(IMPLEMENTED_FEATURE_LEVEL);
});

test("a delta from the held serial is applied", async () => {
  const following = SIGNER.sign(payload(6, '{"parameters":{"temperature":0.9}}'));
  service.script(
    full(SIGNER.sign(payload(5, DOCUMENT)), "e5"),
    delta(insertAll(5, following), "e6"),
  );
  const delivery = await service.startDelivery();

  expect(await delivery.poll()).toEqual({ kind: "applied", serial: 6n, delivery: "delta" });
  expect(delivery.held?.bundle.envelope).toEqual(following);
});

test("a delta from another base is discarded and the whole bundle polled again", async () => {
  const following = SIGNER.sign(payload(7, DOCUMENT));
  service.script(
    full(SIGNER.sign(payload(5, DOCUMENT)), "e5"),
    delta(insertAll(4, following), "e7"),
    full(following, "e7"),
  );
  const delivery = await service.startDelivery();

  expect(await delivery.poll()).toEqual({ kind: "applied", serial: 7n, delivery: "full" });
  expect(service.pollRequests).toHaveLength(3);
  // The retry after a discarded delta asks for the whole bundle.
  expect(service.pollRequests[2]?.etag).toBe("");
});

test("a discarded delta reports why when the retry brings nothing", async () => {
  service.script(
    full(SIGNER.sign(payload(5, DOCUMENT)), "e5"),
    delta(insertAll(4, SIGNER.sign(payload(7, DOCUMENT))), "e7"),
  );
  const delivery = await service.startDelivery();

  // The retry is answered `NotModified`, the step `poll` returns; the discard came first.
  expect(await delivery.poll()).toEqual({ kind: "notModified" });
  expect(delivery.held?.serial).toBe(5n);
});

test("not modified, no bundle and sdk too old keep the held bundle", async () => {
  service.script(
    full(SIGNER.sign(payload(5, DOCUMENT)), "e5"),
    notModified(),
    noBundle(),
    sdkTooOld(2),
  );
  const delivery = await service.startDelivery();

  expect(await delivery.poll()).toEqual({ kind: "notModified" });
  expect(await delivery.poll()).toEqual({ kind: "noBundle" });
  expect(await delivery.poll()).toEqual({ kind: "sdkTooOld", requiredLevel: 2 });
  expect(delivery.held?.serial).toBe(5n);
});

test("an older bundle is stale and changes nothing", async () => {
  service.script(
    full(SIGNER.sign(payload(5, DOCUMENT)), "e5"),
    full(SIGNER.sign(payload(4, DOCUMENT)), "e4"),
  );
  const delivery = await service.startDelivery();

  expect(await delivery.poll()).toEqual({ kind: "stale", held: 5n, offered: 4n });
  expect(delivery.held?.serial).toBe(5n);
});

test("a re-signed bundle of the held serial is taken", async () => {
  const reSigned = SIGNER.sign(payload(5, DOCUMENT), new Date("2026-12-20T00:00:00Z"));
  service.script(full(SIGNER.sign(payload(5, DOCUMENT)), "e5"), full(reSigned, "e5b"));
  const delivery = await service.startDelivery();

  expect(await delivery.poll()).toEqual({ kind: "applied", serial: 5n, delivery: "full" });
  expect(delivery.held?.bundle.envelope).toEqual(reSigned);
});

test("bundles that fail acceptance are refused", async () => {
  const tampered = SIGNER.sign(payload(6, DOCUMENT));
  tampered.signature = Uint8Array.from(tampered.signature, (byte, index) =>
    index === 0 ? byte ^ 1 : byte,
  );
  service.script(
    full(SIGNER.sign(payload(5, DOCUMENT, { environment: "staging" })), "e5"),
    full(tampered, "e6"),
    full(SIGNER.sign(payload(7, DOCUMENT, { minLevel: 2 })), "e7"),
    full(SIGNER.sign(payload(8, DOCUMENT), new Date("2026-12-07T10:00:00Z")), "e8"),
  );
  const delivery = await service.startDelivery();

  expect(delivery.status.lastPoll).toEqual({
    kind: "refused",
    refusal: { kind: "otherEnvironment" },
  });
  expect(verificationError(await delivery.poll())).toBe(InvalidSignatureError);
  const step = await delivery.poll();
  expect(verificationError(step)).toBe(SdkTooOldError);
  const refusal = step.kind === "refused" ? step.refusal : undefined;
  const error = refusal?.kind === "verification" ? refusal.error : undefined;
  expect(error instanceof SdkTooOldError ? error.requiredLevel : undefined).toBe(2);
  expect(verificationError(await delivery.poll())).toBe(ExpiredBundleError);
  expect(delivery.held).toBeUndefined();
  expect(delivery.status.isSafeMode).toBe(true);
});

test("an answer without a bundle is malformed", async () => {
  service.script(
    create(PollResponseSchema),
    create(PollResponseSchema, {
      outcome: { case: "full", value: create(FullBundleSchema, { etag: "e1" }) },
    }),
  );
  const delivery = await service.startDelivery();

  const malformed = { kind: "refused", refusal: { kind: "malformed" } };
  expect(delivery.status.lastPoll).toEqual(malformed);
  expect(await delivery.poll()).toEqual(malformed);
});

test("a bundle signed by an unknown key fetches the keys again", async () => {
  const rotated = new TestSigner("k2", 2);
  const delivery = await service.startDelivery();
  expect(service.keyRequests).toBe(1);

  service.setKeys(keyListBody(SIGNER, rotated));
  service.script(full(rotated.sign(payload(5, DOCUMENT)), "e5"));

  expect(await delivery.poll()).toEqual({ kind: "applied", serial: 5n, delivery: "full" });
  expect(service.keyRequests).toBe(2);
});

test("the signing keys are fetched again with their etag", async () => {
  const delivery = await service.startDelivery();
  service.script(full(new TestSigner("k9", 9).sign(payload(5, DOCUMENT)), "e5"));

  // The unknown key makes the replica ask again; the stub answers 304 to the held ETag.
  expect(verificationError(await delivery.poll())).toBe(UnknownKeyError);
  expect(service.keyRequests).toBe(2);
});

test("a rejected or failing poll is recorded and keeps the bundle", async () => {
  service.script(full(SIGNER.sign(payload(5, DOCUMENT)), "e5"), 401, 502);
  const delivery = await service.startDelivery();

  expect(await delivery.poll()).toEqual({ kind: "rejected", status: 401 });
  expect(await delivery.poll()).toEqual({ kind: "unreachable" });
  expect(delivery.held?.serial).toBe(5n);
});

test("a cold start without a service is safe mode", async () => {
  const options = service.options();
  await service.stop();

  const delivery = await BundleDelivery.start(options);

  expect(delivery.status.isSafeMode).toBe(true);
  expect(delivery.status.lastPoll).toEqual({ kind: "unreachable" });
  expect(delivery.held).toBeUndefined();
});

test("a warm state directory serves while the service is down", async () => {
  service.script(full(SIGNER.sign(payload(5, DOCUMENT)), "e5"));
  const first = await service.startDelivery({ stateDir });
  expect(first.held?.serial).toBe(5n);
  expect(existsSync(join(stateDir, BUNDLE_FILE))).toBe(true);
  expect(existsSync(join(stateDir, SIGNING_KEYS_FILE))).toBe(true);
  expect(existsSync(join(stateDir, `${BUNDLE_FILE}.tmp`))).toBe(false);
  const options = service.options({ stateDir });
  await service.stop();

  const restarted = await BundleDelivery.start(options);

  expect(restarted.held?.serial).toBe(5n);
  expect(restarted.held?.origin).toBe("disk");
  expect(restarted.status.lastPoll).toEqual({ kind: "unreachable" });
  expect(restarted.status.killCursor).toBe(5n);
});

describe("a state directory that cannot start a replica is refused", () => {
  const cases: [string, Record<string, Uint8Array | string>, Refusal][] = [
    ["a bundle alone", { [BUNDLE_FILE]: "" }, { kind: "incompleteDisk" }],
    ["keys alone", { [SIGNING_KEYS_FILE]: "{}" }, { kind: "incompleteDisk" }],
    [
      "a bundle that does not decode",
      { [BUNDLE_FILE]: Uint8Array.of(0xff), [SIGNING_KEYS_FILE]: keyListBody(SIGNER) },
      { kind: "unreadableDisk" },
    ],
    [
      "keys that do not decode",
      { [BUNDLE_FILE]: "", [SIGNING_KEYS_FILE]: "not json" },
      { kind: "unreadableDisk" },
    ],
  ];
  test.each(cases)("%s", async (_, files, refusal) => {
    for (const [name, contents] of Object.entries(files)) {
      await writeFile(join(stateDir, name), contents);
    }

    const delivery = await service.startDelivery({ stateDir });

    expect(delivery.status.diskRefusal).toEqual(refusal);
    expect(delivery.status.isSafeMode).toBe(true);
  });
});

test("a stored bundle whose key was never stored is refused", async () => {
  const stranger = new TestSigner("k9", 9).sign(payload(5, DOCUMENT));
  await writeFile(join(stateDir, BUNDLE_FILE), toBinary(SignedBundleSchema, stranger));
  await writeFile(join(stateDir, SIGNING_KEYS_FILE), keyListBody(SIGNER));

  const delivery = await service.startDelivery({ stateDir });

  const refusal = delivery.status.diskRefusal;
  expect(refusal?.kind === "verification" ? refusal.error : undefined).toBeInstanceOf(
    UnknownKeyError,
  );
  // A stored bundle is judged with the stored keys only: no key request was made for it.
  expect(service.keyRequests).toBe(1);
});

test("a held bundle past its expiry is still served and reported expired", async () => {
  const expiresAt = new Date("2026-12-08T10:00:00Z");
  service.script(full(SIGNER.sign(payload(5, DOCUMENT), expiresAt), "e5"));

  const delivery = await service.startDelivery();

  const status = delivery.status;
  expect(status.expiresAt).toEqual(expiresAt);
  expect(status.isExpiredAt(new Date(expiresAt.getTime() - 1))).toBe(false);
  expect(status.isExpiredAt(expiresAt)).toBe(true);
  expect(delivery.held?.serial).toBe(5n);
});

test("the poll loop polls again after the interval the answer names", async () => {
  const answer = notModified();
  answer.pollInterval = { $typeName: "google.protobuf.Duration", seconds: 0n, nanos: 20_000_000 };
  service.script(answer);
  const delivery = await service.startDelivery();
  expect(delivery.status.pollIntervalMs).toBeCloseTo(20);

  const task = delivery.spawnPollLoop();
  try {
    const status = await delivery.waitForStatus(() => service.pollRequests.length >= 3, WAIT_MS);
    expect(status).toBeDefined();
  } finally {
    await task.stop();
  }

  expect(task.isRunning).toBe(false);
});
