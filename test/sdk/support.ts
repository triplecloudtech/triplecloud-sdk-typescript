/**
 * What the runtime's tests share: a signer standing in for the control plane's, bundle payloads, a
 * stub delivery service that answers polls from a script, and spans kept in memory.
 */

import { createPrivateKey, createPublicKey, sign, type KeyObject } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { timestampFromDate, type Timestamp } from "@bufbuild/protobuf/wkt";
import type { Attributes } from "@opentelemetry/api";
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
  type ReadableSpan,
} from "@opentelemetry/sdk-trace";

import {
  BundleDelivery,
  BundleDeltaSchema,
  BundlePayloadSchema,
  ConfigOverridesSchema,
  DeliveryOptions,
  KillCommandSchema,
  PollRequestSchema,
  PollResponseSchema,
  SignedBundleSchema,
  signingInput,
  type BundleDelta,
  type DeliveryOptionsInit,
  type KillSeverity,
  type PollRequest,
  type PollResponse,
  type SignedBundle,
} from "../../src/sdk/index.js";

/** The workspace every test bundle belongs to. */
export const WORKSPACE_ID = "0192f0f0-0000-7000-8000-00000000000a";
/** The environment every test replica serves. */
export const ENVIRONMENT = "production";
/** The SDK key the stub service accepts. */
export const SDK_KEY = "sdk-key";
/** The instant every test judges at. */
export const NOW = new Date("2026-12-07T10:00:00Z");
export const SIGNED_AT = new Date("2026-12-06T10:00:00Z");
/** When every test bundle's signature expires, unless a test names its own. */
export const EXPIRES_AT = new Date("2026-12-13T10:00:00Z");
export const CONFIG = "support-agent";
/** The longest a test waits for something a background task does. */
export const WAIT_MS = 5000;

/** The fixed clock of every test replica. */
export function readNow(): Date {
  return NOW;
}

// PKCS #8 wraps a raw Ed25519 seed behind this fixed prefix.
const PKCS8_ED25519_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

/** A workspace signing key: its id and the Ed25519 key behind it. */
export class TestSigner {
  readonly keyId: string;
  readonly #key: KeyObject;

  constructor(keyId: string, seed: number) {
    this.keyId = keyId;
    this.#key = createPrivateKey({
      key: Buffer.concat([PKCS8_ED25519_PREFIX, Buffer.alloc(32, seed)]),
      format: "der",
      type: "pkcs8",
    });
  }

  /** The key list item of `GET /sdk/v1/signing-keys` for this key, active. */
  keyItem(): Record<string, unknown> {
    const publicKey = createPublicKey(this.#key).export({ format: "jwk" }).x ?? "";
    return {
      key_id: this.keyId,
      algorithm: "ed25519",
      public_key: Buffer.from(publicKey, "base64url").toString("base64"),
      created_at: "2026-12-01T00:00:00Z",
      retired_at: null,
      valid_until: null,
    };
  }

  /** `payload` signed at `SIGNED_AT`, expiring at `expiresAt`. */
  sign(payload: Uint8Array, expiresAt: Date = EXPIRES_AT): SignedBundle {
    const signedAt: Timestamp = timestampFromDate(SIGNED_AT);
    const expires: Timestamp = timestampFromDate(expiresAt);
    const message = signingInput(payload, this.keyId, signedAt, expires);
    return create(SignedBundleSchema, {
      payload,
      keyId: this.keyId,
      signedAt,
      expiresAt: expires,
      signature: Uint8Array.from(sign(null, message, this.#key)),
    });
  }
}

/** The body of `GET /sdk/v1/signing-keys` listing `signers`. */
export function keyListBody(...signers: TestSigner[]): Uint8Array {
  return new TextEncoder().encode(JSON.stringify({ items: signers.map((s) => s.keyItem()) }));
}

/**
 * The payload of bundle `serial` of `environment` with one config whose document is `document`,
 * needing `minLevel`.
 */
export function payload(
  serial: number,
  document: string,
  { environment = ENVIRONMENT, minLevel = 0 } = {},
): Uint8Array {
  return toBinary(
    BundlePayloadSchema,
    create(BundlePayloadSchema, {
      serial: BigInt(serial),
      workspaceId: WORKSPACE_ID,
      environment,
      configs: [
        create(ConfigOverridesSchema, {
          name: CONFIG,
          versionId: `v${serial}`,
          document: new TextEncoder().encode(document),
        }),
      ],
      minSdkFeatureLevel: minLevel,
    }),
  );
}

/** A poll answer carrying `bundle` whole, under `etag`. */
export function full(bundle: SignedBundle, etag: string): PollResponse {
  return create(PollResponseSchema, { outcome: { case: "full", value: { bundle, etag } } });
}

/** A poll answer carrying `bundleDelta`, under `etag`. */
export function delta(bundleDelta: BundleDelta, etag: string): PollResponse {
  return create(PollResponseSchema, {
    outcome: { case: "delta", value: { delta: bundleDelta, etag } },
  });
}

/** A delta from `baseSerial` that inserts the whole payload of `target`. */
export function insertAll(baseSerial: number, target: SignedBundle): BundleDelta {
  return create(BundleDeltaSchema, {
    baseSerial: BigInt(baseSerial),
    edits: [{ edit: { case: "insert", value: { bytes: target.payload } } }],
    keyId: target.keyId,
    signedAt: target.signedAt,
    expiresAt: target.expiresAt,
    signature: target.signature,
  });
}

export function notModified(): PollResponse {
  return create(PollResponseSchema, { outcome: { case: "notModified", value: {} } });
}

export function noBundle(): PollResponse {
  return create(PollResponseSchema, { outcome: { case: "noBundle", value: {} } });
}

export function sdkTooOld(required: number): PollResponse {
  return create(PollResponseSchema, {
    outcome: { case: "sdkTooOld", value: { requiredSdkFeatureLevel: required } },
  });
}

/** The text of a `kill` event with id `serial`, carrying `bundle`. */
export function killEvent(serial: number, severity: KillSeverity, bundle: SignedBundle): string {
  const command = create(KillCommandSchema, {
    severity,
    target: { config: CONFIG, pointer: "/parameters/temperature" },
    bundle,
  });
  const encoded = Buffer.from(toBinary(KillCommandSchema, command)).toString("base64");
  return `id: ${serial}\nevent: kill\ndata: ${encoded}\n\n`;
}

/** One scripted answer to a poll: an answer, or a bare status. */
export type PollScript = PollResponse | number;

/** A queue whose reader waits for the next item. */
class WaitQueue<T> {
  readonly #items: T[] = [];
  readonly #waiters: ((item: T) => void)[] = [];

  put(item: T): void {
    const waiter = this.#waiters.shift();
    if (waiter === undefined) {
      this.#items.push(item);
    } else {
      waiter(item);
    }
  }

  /** The next item; rejects when none comes within `timeoutMs`. */
  take(timeoutMs: number): Promise<T> {
    if (this.#items.length > 0) {
      return Promise.resolve(this.#items.shift() as T);
    }
    return new Promise((resolve, reject) => {
      const waiter = (item: T): void => {
        clearTimeout(timer);
        resolve(item);
      };
      const timer = setTimeout(() => {
        this.#waiters.splice(this.#waiters.indexOf(waiter), 1);
        reject(new Error(`nothing came within ${timeoutMs} ms`));
      }, timeoutMs);
      this.#waiters.push(waiter);
    });
  }
}

/** One connection of the stub's kill stream, as the test sees it. */
export class KillConnection {
  /** The `Last-Event-ID` it was opened with. */
  readonly lastEventId: string | undefined;
  readonly #response: ServerResponse;

  constructor(lastEventId: string | undefined, response: ServerResponse) {
    this.lastEventId = lastEventId;
    this.#response = response;
  }

  /** Send `text` down the stream as it is. */
  send(text: string): void {
    this.#response.write(text);
  }

  /** End the stream. */
  close(): void {
    this.#response.end();
  }
}

/**
 * A delivery service on a loopback port that answers polls from a script (`NotModified` once it
 * runs out), serves a key list whose `ETag` is its length, and opens kill stream connections that
 * the test writes to.
 */
export class StubDelivery {
  readonly baseUrl: string;
  readonly pollRequests: PollRequest[] = [];
  keyRequests = 0;
  #keysBody: Uint8Array;
  readonly #polls: PollScript[] = [];
  #refusesKills = false;
  readonly #killConnections = new WaitQueue<KillConnection>();
  readonly #server: ReturnType<typeof createServer>;

  private constructor(keysBody: Uint8Array, server: ReturnType<typeof createServer>) {
    this.#keysBody = keysBody;
    this.#server = server;
    const { port } = server.address() as AddressInfo;
    this.baseUrl = `http://127.0.0.1:${port}`;
  }

  static async start(keysBody: Uint8Array): Promise<StubDelivery> {
    const server = createServer((request, response) => {
      // Requests come only once `listen` resolved, after `stub` is assigned.
      stub.handle(request, response).catch((error: unknown) => {
        response.destroy(error instanceof Error ? error : undefined);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const stub = new StubDelivery(keysBody, server);
    return stub;
  }

  /** The options of a replica of this service on the fixed clock. */
  options(changes: Partial<DeliveryOptionsInit> = {}): DeliveryOptions {
    return new DeliveryOptions({
      baseUrl: this.baseUrl,
      sdkKey: SDK_KEY,
      workspaceId: WORKSPACE_ID,
      environment: ENVIRONMENT,
      clock: readNow,
      ...changes,
    });
  }

  startDelivery(changes: Partial<DeliveryOptionsInit> = {}): Promise<BundleDelivery> {
    return BundleDelivery.start(this.options(changes));
  }

  /** Answer the next polls with `scripts`, after any already scripted. */
  script(...scripts: PollScript[]): void {
    this.#polls.push(...scripts);
  }

  setKeys(body: Uint8Array): void {
    this.#keysBody = body;
  }

  /** Answer kill stream connections `503` while `refuses` holds. */
  refuseKills(refuses: boolean): void {
    this.#refusesKills = refuses;
  }

  /** The next kill stream connection a client opens within `timeoutMs`. */
  nextKillConnection(timeoutMs = WAIT_MS): Promise<KillConnection> {
    return this.#killConnections.take(timeoutMs);
  }

  /** Stop answering: every later request finds the port closed. */
  async stop(): Promise<void> {
    this.#server.closeAllConnections();
    await new Promise((resolve) => this.#server.close(resolve));
  }

  async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of request) {
      chunks.push(chunk as Buffer);
    }
    const isAuthorized = request.headers.authorization === `Bearer ${SDK_KEY}`;
    if (request.method === "POST" && request.url === "/sdk/v1/poll") {
      if (!isAuthorized) {
        response.writeHead(401).end();
        return;
      }
      this.pollRequests.push(fromBinary(PollRequestSchema, Buffer.concat(chunks)));
      const script = this.#polls.shift() ?? notModified();
      if (typeof script === "number") {
        response.writeHead(script).end();
      } else {
        response.writeHead(200).end(toBinary(PollResponseSchema, script));
      }
      return;
    }
    if (request.method === "GET" && request.url === "/sdk/v1/signing-keys") {
      this.keyRequests += 1;
      const etag = `"${this.#keysBody.length}"`;
      if (request.headers["if-none-match"] === etag) {
        response.writeHead(304).end();
      } else {
        response.writeHead(200, { etag }).end(this.#keysBody);
      }
      return;
    }
    if (request.method === "GET" && request.url === `/sdk/v1/environments/${ENVIRONMENT}/kills`) {
      if (!isAuthorized) {
        response.writeHead(401).end();
        return;
      }
      if (this.#refusesKills) {
        response.writeHead(503).end();
        return;
      }
      const lastEventId = request.headers["last-event-id"];
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.flushHeaders();
      this.#killConnections.put(
        new KillConnection(typeof lastEventId === "string" ? lastEventId : undefined, response),
      );
      return;
    }
    response.writeHead(404).end();
  }
}

/** A tracer provider whose finished spans land in memory. */
export class Spans {
  readonly exporter = new InMemorySpanExporter();
  readonly provider = new TracerProvider({
    spanProcessors: [new SimpleSpanProcessor({ exporter: this.exporter })],
  });
  readonly #tracer = this.provider.getTracer("test");

  /** Run `body` inside a span named `name` that is active until the promise it returns settles. */
  async runInSpanAsync<T>(name: string, body: () => Promise<T>): Promise<T> {
    return this.#tracer.startActiveSpan(name, async (span) => {
      try {
        return await body();
      } finally {
        span.end();
      }
    });
  }

  /** Run `body` inside a span named `name` that is active while it runs. */
  runInSpan<T>(name: string, body: () => T): T {
    return this.#tracer.startActiveSpan(name, (span) => {
      try {
        return body();
      } finally {
        span.end();
      }
    });
  }

  /** The one finished span named `name`. */
  finished(name: string): ReadableSpan {
    const spans = this.exporter.getFinishedSpans().filter((span) => span.name === name);
    if (spans.length !== 1 || spans[0] === undefined) {
      throw new Error(`span ${name} finished ${spans.length} times`);
    }
    return spans[0];
  }

  /** The attributes of the one finished span named `name`. */
  stamps(name: string): Attributes {
    return this.finished(name).attributes;
  }
}

/** The attributes of each event of `span` named `name`, in order. */
export function eventsNamed(span: ReadableSpan, name: string): Attributes[] {
  return span.events.filter((event) => event.name === name).map((event) => event.attributes ?? {});
}
