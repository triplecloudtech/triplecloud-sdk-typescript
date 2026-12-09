/**
 * Bringing the environment's signed bundle to the replica.
 *
 * Delivery polls the delivery service, rebuilds deltas, fetches signing keys, follows the kill
 * stream, and keeps the last good bundle on disk so a replica starts and serves while the control
 * plane is unreachable.
 *
 * The rules follow the control plane's reference replica: a bundle is held only once it verifies,
 * is of the replica's environment, and reads into a snapshot; anything refused changes nothing
 * held. The poll loop and the kill stream are background tasks on the event loop; every read of
 * what is held is a plain property read.
 */

import { fromBinary, toBinary } from "@bufbuild/protobuf";

import type { SignedBundle } from "../../gen/triplecloud/agent_config/v1/bundle_pb.js";
import {
  PollRequestSchema,
  PollResponseSchema,
  type DeltaBundle,
  type FullBundle,
  type PollResponse,
} from "../../gen/triplecloud/agent_config/v1/delivery_pb.js";
import { SigningKeyList, SigningKeyListError } from "../verification.js";
import {
  DeliveryOptions,
  DeliveryStatus,
  KILL_STREAM_MAX_RECONNECT_DELAY_MS,
  REQUEST_TIMEOUT_MS,
  type AppliedKill,
  type BundleOrigin,
  type DeliveryOptionsInit,
  type DeliveryStatusFields,
  type HeldBundle,
  type KeyFetch,
  type KillStep,
  type PollStep,
  type Refusal,
} from "./model.js";
import { SseFrameDecoder, type SseFrame } from "./sse.js";
import {
  DeliveryState,
  RefusedError,
  needsKeys,
  readKillFrame,
  type KeyAnswer,
  type PollAnswer,
} from "./state.js";
import { BundleStore, IncompleteStoreError, UnreadableStoreError } from "./store.js";
import { BackgroundTask, jitter, waitUnlessAborted } from "./task.js";

const PROTOBUF = "application/x-protobuf";
const OK = 200;
const NOT_MODIFIED = 304;
const FIRST_SERVER_ERROR = 500;
const NANOS_PER_MILLISECOND = 1_000_000;

/** An HTTP answer read whole: its status, its `ETag` and its body. */
interface Answer {
  readonly status: number;
  readonly etag: string | undefined;
  readonly body: Uint8Array;
}

/** The poll interval an answer names, in milliseconds; `undefined` for none or a negative one. */
function readPollIntervalMs(response: PollResponse): number | undefined {
  const interval = response.pollInterval;
  if (interval === undefined) {
    return undefined;
  }
  const nanoseconds = interval.seconds * 1_000_000_000n + BigInt(interval.nanos);
  return nanoseconds >= 0n ? Number(nanoseconds) / NANOS_PER_MILLISECOND : undefined;
}

/**
 * A timer that aborts a kill stream connection which stays silent too long; disarmed while the
 * replica handles a frame, so only the service's silence counts.
 */
class IdleTimer {
  readonly #timeoutMs: number;
  readonly #onIdle: () => void;
  #timer: NodeJS.Timeout | undefined;

  constructor(timeoutMs: number, onIdle: () => void) {
    this.#timeoutMs = timeoutMs;
    this.#onIdle = onIdle;
  }

  arm(): void {
    this.disarm();
    this.#timer = setTimeout(this.#onIdle, this.#timeoutMs);
  }

  disarm(): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
  }
}

/** The delivery of one environment's bundles to this replica; get one from `start`. */
export class BundleDelivery {
  readonly #options: DeliveryOptions;
  readonly #state = new DeliveryState();
  // Published copies of the state, read on every LLM call. The critical kill is published after
  // the bundle, so a reader that sees a kill reads a bundle at least as new as the kill's.
  #held: HeldBundle | undefined;
  #lastCriticalKill: bigint | undefined;
  #status = new DeliveryStatus();
  readonly #statusListeners = new Set<() => void>();
  readonly #store: BundleStore | undefined;
  // Each write waits for the one before, and stores what the state holds when it starts, so
  // writes do not interleave and the last one stores the latest state.
  #storeQueue: Promise<void> = Promise.resolve();

  private constructor(options: DeliveryOptions) {
    this.#options = options;
    this.#store = options.stateDir === undefined ? undefined : new BundleStore(options.stateDir);
  }

  /**
   * Start delivery: hold the state directory's bundle if it passes acceptance, then fetch the
   * keys, then poll once. An unreachable service or a refused directory is recorded in the status
   * and does not fail the start: the replica serves the directory's bundle, or code defaults until
   * a poll brings one.
   */
  static async start(options: DeliveryOptions | DeliveryOptionsInit): Promise<BundleDelivery> {
    const delivery = new BundleDelivery(
      options instanceof DeliveryOptions ? options : new DeliveryOptions(options),
    );
    await delivery.#loadStoredBundle();
    await delivery.#fetchSigningKeys();
    await delivery.poll();
    return delivery;
  }

  /** The held bundle; `undefined` in safe mode. A plain read, meant for every LLM call. */
  get held(): HeldBundle | undefined {
    return this.#held;
  }

  /**
   * The serial of the last critical kill applied; `undefined` before the first. A plain read,
   * meant for every LLM call: a trace that saw another value at its start drops what the kill
   * targets by reading `held` again, which is at least as new as the kill's bundle.
   */
  get lastCriticalKill(): bigint | undefined {
    return this.#lastCriticalKill;
  }

  /**
   * The kills applied, oldest first, at most `APPLIED_KILLS_KEPT`: a kill that a poll brought
   * before the stream did is not among them.
   */
  get appliedKills(): readonly AppliedKill[] {
    return this.#state.appliedKills;
  }

  /** The options delivery runs with. */
  get options(): DeliveryOptions {
    return this.#options;
  }

  /** The current status. */
  get status(): DeliveryStatus {
    return this.#status;
  }

  /**
   * The first status `predicate` accepts, the current one included, waiting up to `timeoutMs`
   * for it; `undefined` when none came in time.
   */
  waitForStatus(
    predicate: (status: DeliveryStatus) => boolean,
    timeoutMs: number,
  ): Promise<DeliveryStatus | undefined> {
    if (predicate(this.#status)) {
      return Promise.resolve(this.#status);
    }
    return new Promise((resolve) => {
      const listener = (): void => {
        if (predicate(this.#status)) {
          finish(this.#status);
        }
      };
      const finish = (status: DeliveryStatus | undefined): void => {
        clearTimeout(timer);
        this.#statusListeners.delete(listener);
        resolve(status);
      };
      const timer = setTimeout(() => {
        finish(undefined);
      }, timeoutMs);
      this.#statusListeners.add(listener);
    });
  }

  /**
   * Poll once; after a discarded delta, poll once more with an empty `ETag`. The step of the last
   * poll.
   */
  async poll(): Promise<PollStep> {
    const step = await this.#pollOnce();
    return step.kind === "deltaDiscarded" ? this.#pollOnce() : step;
  }

  /**
   * Poll at the interval the last answer named, moved at random by `POLL_JITTER_FRACTION`, until
   * the task is stopped. The first wait comes before the first poll: `start` already polled.
   */
  spawnPollLoop(): BackgroundTask {
    return new BackgroundTask(async (signal) => {
      while (!(await waitUnlessAborted(jitter(this.#status.pollIntervalMs), signal))) {
        await this.poll();
      }
    });
  }

  /**
   * Follow the environment's kill stream until the task is stopped:
   * `GET /sdk/v1/environments/{environment}/kills` with `Last-Event-ID` = the kill cursor.
   *
   * A kill above the cursor whose bundle passes acceptance is applied: its bundle replaces the
   * held one when newer, and the kill is recorded with its severity. A `resync` event, an
   * unreadable frame and a refused kill make the replica poll at once. A connection that sends
   * nothing for `DeliveryOptions.killStreamIdleTimeoutMs` is dropped and opened again. After a
   * connection that opened, the next one waits the reconnect delay; after each one that did not,
   * the wait doubles, up to `KILL_STREAM_MAX_RECONNECT_DELAY_MS`. Every wait is jittered.
   *
   * A runtime must detect a silent stream. A connection that a proxy, a NAT or a failover dropped
   * without closing stays open on the client and delivers nothing: no kill arrives until the next
   * poll, and that poll moves the kill cursor past the kills it brought, so their severities are
   * lost. The service sends a heartbeat comment on an idle stream, so a connection silent for the
   * idle timeout is taken for lost and replaced.
   */
  spawnKillStream(): BackgroundTask {
    return new BackgroundTask((signal) => this.#followKillStream(signal));
  }

  #updateStatus(changes: DeliveryStatusFields): void {
    this.#status = this.#status.with(changes);
    for (const listener of [...this.#statusListeners]) {
      listener();
    }
  }

  /** Show the state's held bundle and kills to readers. */
  #publish(): void {
    const state = this.#state;
    const held = state.held;
    this.#held = held;
    this.#lastCriticalKill = state.lastCriticalKill;
    this.#updateStatus({
      serial: held?.serial,
      origin: held?.origin,
      appliedAt: held?.appliedAt,
      expiresAt: held?.bundle.expiresAt,
      killCursor: state.killCursor,
      lastCriticalKill: state.lastCriticalKill,
    });
  }

  #url(path: string): string {
    return `${this.#options.baseUrl}${path}`;
  }

  #authorization(): Record<string, string> {
    return { authorization: `Bearer ${this.#options.sdkKey}` };
  }

  /**
   * A request answered whole within `REQUEST_TIMEOUT_MS`; `undefined` for a transport error or a
   * timeout.
   */
  async #send(path: string, init: RequestInit): Promise<Answer | undefined> {
    try {
      const response = await fetch(this.#url(path), {
        ...init,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      const body = new Uint8Array(await response.arrayBuffer());
      return { status: response.status, etag: response.headers.get("etag") ?? undefined, body };
    } catch {
      return undefined;
    }
  }

  /**
   * Unlike a polled candidate, a stored bundle with an unknown key fetches no keys: the stored list
   * is the one the stored bundle was accepted with.
   */
  async #loadStoredBundle(): Promise<void> {
    const store = this.#store;
    if (store === undefined) {
      return;
    }
    let refusal: Refusal | undefined;
    try {
      const stored = await store.load();
      if (stored === undefined) {
        return;
      }
      try {
        this.#state.takeStored(stored.bundle, stored.signingKeys, this.#options);
      } catch (error) {
        if (!(error instanceof RefusedError)) {
          throw error;
        }
        refusal = error.refusal;
      }
      this.#publish();
    } catch (error) {
      if (error instanceof IncompleteStoreError) {
        refusal = { kind: "incompleteDisk" };
      } else if (error instanceof UnreadableStoreError) {
        refusal = { kind: "unreadableDisk" };
      } else {
        throw error;
      }
    }
    if (refusal !== undefined) {
      this.#updateStatus({ diskRefusal: refusal });
    }
  }

  /**
   * Write the key list, then the bundle, both as the state holds them once the write's turn
   * comes, so the keys of a stored bundle always reach the disk first. A failed write leaves the
   * previous files, which still start a replica.
   */
  #persist(): Promise<void> {
    const store = this.#store;
    if (store === undefined) {
      return Promise.resolve();
    }
    const write = this.#storeQueue.then(async () => {
      const files = this.#state.filesToStore();
      try {
        if (files.signingKeys !== undefined) {
          await store.writeSigningKeys(files.signingKeys);
        }
        if (files.bundle !== undefined) {
          await store.writeBundle(files.bundle);
        }
      } catch {
        // A stored bundle whose key is not stored would be refused at the next start, so a
        // failed key write skips the bundle; the files on disk stay as they were.
      }
    });
    this.#storeQueue = write;
    return write;
  }

  async #pollOnce(): Promise<PollStep> {
    const sent = await this.#sendPoll();
    let answer: PollAnswer;
    let pollIntervalMs: number | undefined;
    if (sent.kind === "response") {
      pollIntervalMs = readPollIntervalMs(sent.response);
      answer = await this.#resolvePollResponse(sent.response);
    } else {
      answer = sent;
    }
    const step = this.#state.takePollAnswer(answer);
    this.#publish();
    const lastPollAt = this.#options.now();
    this.#updateStatus(
      pollIntervalMs === undefined
        ? { lastPoll: step, lastPollAt }
        : { lastPoll: step, lastPollAt, pollIntervalMs },
    );
    if (step.kind === "applied") {
      await this.#persist();
    }
    return step;
  }

  /** The service's answer to a poll, or the step of a poll it did not answer with one. */
  async #sendPoll(): Promise<
    { readonly kind: "response"; readonly response: PollResponse } | PollStep
  > {
    const request = this.#state.pollRequest(this.#options);
    const answer = await this.#send("/sdk/v1/poll", {
      method: "POST",
      headers: { ...this.#authorization(), "content-type": PROTOBUF },
      body: toBinary(PollRequestSchema, request),
    });
    if (answer === undefined || answer.status >= FIRST_SERVER_ERROR) {
      return { kind: "unreachable" };
    }
    if (answer.status !== OK) {
      return { kind: "rejected", status: answer.status };
    }
    try {
      return { kind: "response", response: fromBinary(PollResponseSchema, answer.body) };
    } catch {
      return { kind: "refused", refusal: { kind: "malformed" } };
    }
  }

  async #resolvePollResponse(response: PollResponse): Promise<PollAnswer> {
    const { outcome } = response;
    switch (outcome.case) {
      case "notModified":
        return { kind: "notModified" };
      case "noBundle":
        return { kind: "noBundle" };
      case "sdkTooOld":
        return { kind: "sdkTooOld", requiredLevel: outcome.value.requiredSdkFeatureLevel };
      case "full":
        return this.#resolveFull(outcome.value);
      case "delta":
        return this.#resolveDelta(outcome.value);
      case undefined:
        return { kind: "refused", refusal: { kind: "malformed" } };
    }
  }

  async #resolveFull(full: FullBundle): Promise<PollAnswer> {
    if (full.bundle === undefined) {
      return { kind: "refused", refusal: { kind: "malformed" } };
    }
    try {
      const bundle = await this.#acceptBundle(full.bundle, "poll");
      return { kind: "accepted", bundle, etag: full.etag, delivery: "full" };
    } catch (error) {
      if (error instanceof RefusedError) {
        return { kind: "refused", refusal: error.refusal };
      }
      throw error;
    }
  }

  async #resolveDelta(delta: DeltaBundle): Promise<PollAnswer> {
    if (delta.delta === undefined) {
      return { kind: "refusedDelta", refusal: { kind: "malformed" } };
    }
    try {
      const envelope = this.#state.rebuildFromDelta(delta.delta);
      const bundle = await this.#acceptBundle(envelope, "poll");
      return { kind: "accepted", bundle, etag: delta.etag, delivery: "delta" };
    } catch (error) {
      if (error instanceof RefusedError) {
        return { kind: "refusedDelta", refusal: error.refusal };
      }
      throw error;
    }
  }

  /**
   * Accept `envelope`; a key the held list lacks makes the replica fetch the keys once, with
   * `If-None-Match`, and judge it again.
   *
   * @throws RefusedError a rule refused it.
   */
  async #acceptBundle(envelope: SignedBundle, origin: BundleOrigin): Promise<HeldBundle> {
    try {
      return this.#state.accept(envelope, this.#options, origin);
    } catch (error) {
      if (!(error instanceof RefusedError && needsKeys(error.refusal))) {
        throw error;
      }
    }
    await this.#fetchSigningKeys();
    return this.#state.accept(envelope, this.#options, origin);
  }

  async #fetchSigningKeys(): Promise<KeyFetch> {
    const etag = this.#state.signingKeysEtag;
    const headers = this.#authorization();
    if (etag !== undefined) {
      headers["if-none-match"] = etag;
    }
    const answer = await this.#send("/sdk/v1/signing-keys", { headers });
    const outcome = this.#state.takeKeyAnswer(BundleDelivery.#readSigningKeys(answer));
    if (outcome.kind === "fetched") {
      await this.#persist();
    }
    return outcome;
  }

  /** The key list of a signing key answer, or the outcome of one that carries none. */
  static #readSigningKeys(answer: Answer | undefined): KeyAnswer {
    if (answer === undefined || answer.status >= FIRST_SERVER_ERROR) {
      return { kind: "unreachable" };
    }
    if (answer.status === NOT_MODIFIED) {
      return { kind: "notModified" };
    }
    if (answer.status !== OK) {
      return { kind: "rejected", status: answer.status };
    }
    try {
      const keys = SigningKeyList.fromJson(answer.body);
      return { kind: "list", keys, body: answer.body, etag: answer.etag };
    } catch (error) {
      if (error instanceof SigningKeyListError) {
        return { kind: "malformed" };
      }
      throw error;
    }
  }

  async #followKillStream(signal: AbortSignal): Promise<void> {
    const firstDelayMs = this.#options.killStreamReconnectDelayMs;
    const longestDelayMs = Math.max(KILL_STREAM_MAX_RECONNECT_DELAY_MS, firstDelayMs);
    let delayMs = firstDelayMs;
    while (!signal.aborted) {
      const wasOpen = await this.#readKillStream(signal);
      this.#updateStatus({ isKillStreamOpen: false });
      if (wasOpen) {
        delayMs = firstDelayMs;
      }
      if (await waitUnlessAborted(jitter(delayMs), signal)) {
        return;
      }
      if (!wasOpen) {
        delayMs = Math.min(delayMs * 2, longestDelayMs);
      }
    }
  }

  /**
   * Open one connection with `Last-Event-ID` = the kill cursor (none when it is `undefined`), and
   * apply its frames until it ends, fails, falls silent or `signal` aborts. Whether it opened.
   */
  async #readKillStream(signal: AbortSignal): Promise<boolean> {
    const options = this.#options;
    const headers: Record<string, string> = {
      ...this.#authorization(),
      accept: "text/event-stream",
    };
    const cursor = this.#state.killCursor;
    if (cursor !== undefined) {
      headers["last-event-id"] = cursor.toString();
    }
    const url = this.#url(`/sdk/v1/environments/${encodeURIComponent(options.environment)}/kills`);
    // No request timeout: the stream stays open for as long as it keeps sending. Its silence is
    // bounded instead, the response head's included.
    const connection = new AbortController();
    const abortConnection = (): void => {
      connection.abort();
    };
    const idle = new IdleTimer(options.killStreamIdleTimeoutMs, abortConnection);
    signal.addEventListener("abort", abortConnection, { once: true });
    let wasOpen = false;
    try {
      idle.arm();
      const response = await fetch(url, { headers, signal: connection.signal });
      if (response.status !== OK || response.body === null) {
        await response.body?.cancel();
        return false;
      }
      wasOpen = true;
      this.#updateStatus({ isKillStreamOpen: true });
      const decoder = new SseFrameDecoder();
      // Node types the body loosely; a fetch body is bytes.
      const reader: ReadableStreamDefaultReader<Uint8Array> = response.body.getReader();
      for (;;) {
        idle.arm();
        const { done, value } = await reader.read();
        idle.disarm();
        if (done) {
          break;
        }
        for (const frame of decoder.push(value)) {
          if (signal.aborted) {
            return wasOpen;
          }
          await this.#handleKillFrame(frame);
        }
      }
    } catch {
      // A silent or dropped connection, and one the stop ended, end in an abort or a transport
      // error: the loop opens the next one, or ends.
    } finally {
      idle.disarm();
      signal.removeEventListener("abort", abortConnection);
      connection.abort();
    }
    return wasOpen;
  }

  /**
   * Apply one frame by the kill frame rules. A swap is written to the state directory; a resync,
   * an unreadable frame and a refused kill make the runtime poll.
   */
  async #handleKillFrame(frame: SseFrame): Promise<KillStep> {
    let step: KillStep;
    if (frame.isComment) {
      step = { kind: "heartbeat" };
    } else if (frame.event === "kill") {
      step = await this.#takeKillFrame(frame);
    } else if (frame.event === "resync") {
      step = { kind: "resync" };
    } else {
      step = { kind: "unreadable" };
    }
    if (step.kind === "applied" && step.hasSwapped) {
      await this.#persist();
    } else if (step.kind === "resync" || step.kind === "unreadable" || step.kind === "refused") {
      await this.poll();
    }
    if (step.kind !== "heartbeat") {
      this.#updateStatus({ lastKill: step });
    }
    return step;
  }

  /**
   * Apply a `kill` frame: read it, then the cursor rule, then acceptance, so a kill already
   * brought is ignored without judging its bundle.
   */
  async #takeKillFrame(frame: SseFrame): Promise<KillStep> {
    const kill = readKillFrame(frame);
    if (kill === undefined) {
      return { kind: "unreadable" };
    }
    const ignored = this.#state.ignoredKill(kill.serial);
    if (ignored !== undefined) {
      return ignored;
    }
    let accepted;
    try {
      accepted = await this.#acceptBundle(kill.bundle, "kill");
    } catch (error) {
      if (error instanceof RefusedError) {
        return { kind: "refused", serial: kill.serial, refusal: error.refusal };
      }
      throw error;
    }
    const step = this.#state.takeKill(kill, accepted, this.#options.now());
    this.#publish();
    return step;
  }
}
