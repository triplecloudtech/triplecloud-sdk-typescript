/**
 * A bundle payload read into memory, and the resolution of a config for a request.
 *
 * The rule mirrors the control plane's `resolve_config`, except that lookup here never relies on
 * the order of the wire: configs and pins are keyed in maps.
 */

import { fromBinary } from "@bufbuild/protobuf";

import { BundlePayloadSchema } from "../gen/triplecloud/agent_config/v1/bundle_pb.js";
import type { RequestContext } from "./context.js";
import { ConfigDocument, DocumentError } from "./document.js";
import { evaluateSnapshot, type Decision } from "./evaluation.js";
import type { TicketInput } from "./ticket.js";

/**
 * The SDK feature level this package implements, on the scale of the control plane's
 * `SdkFeatureLevel`. A bundle whose `min_sdk_feature_level` is above it must be refused.
 */
export const IMPLEMENTED_FEATURE_LEVEL = 1;

/**
 * Why a payload was refused. A refused payload yields no snapshot, so a caller keeps the one it
 * had.
 */
export class SnapshotError extends Error {
  override readonly name: string = "SnapshotError";
}

/** The bytes are not a `BundlePayload`. */
export class UndecodablePayloadError extends SnapshotError {
  override readonly name: string = "UndecodablePayloadError";
}

/** The bundle uses features of a higher SDK feature level than this package implements. */
export class FeatureLevelTooHighError extends SnapshotError {
  override readonly name: string = "FeatureLevelTooHighError";

  /** The lowest feature level that may apply the bundle. */
  readonly required: number;
  /** The feature level this package implements. */
  readonly implemented: number;

  constructor(required: number, implemented: number) {
    super(`the bundle needs SDK feature level ${required}, this package implements ${implemented}`);
    this.required = required;
    this.implemented = implemented;
  }
}

/** Two configs of the bundle carry the same name. */
export class DuplicateConfigError extends SnapshotError {
  override readonly name: string = "DuplicateConfigError";

  readonly config: string;

  constructor(config: string) {
    super(`the bundle lists the config '${config}' more than once`);
    this.config = config;
  }
}

/** Two pins of one config carry the same end user org id. */
export class DuplicatePinError extends SnapshotError {
  override readonly name: string = "DuplicatePinError";

  readonly config: string;
  readonly endUserOrgId: string;

  constructor(config: string, endUserOrgId: string) {
    super(`the config '${config}' pins the end user org '${endUserOrgId}' more than once`);
    this.config = config;
    this.endUserOrgId = endUserOrgId;
  }
}

/** The bundle does not list the config: the environment does not serve it. */
export interface NotInBundle {
  readonly kind: "not_in_bundle";
}

/**
 * A config document served to a request that the registry's shape or layer rules refuse.
 *
 * Only requests served that document see this; nothing falls back to another version.
 */
export interface InvalidConfig {
  readonly kind: "invalid_document";
  /** The id of the version served: the live version, or the pinned one. */
  readonly versionId: string;
  /** Whether the version was served because the request's end user org is pinned to it. */
  readonly isPinned: boolean;
  /** Why the document was refused. */
  readonly error: DocumentError;
}

/** A config document served to a request, parsed and ready to evaluate. */
export interface ResolvedConfig {
  readonly kind: "resolved";
  /** The id of the version served: the live version, or the pinned one. */
  readonly versionId: string;
  /** Whether the version was served because the request's end user org is pinned to it. */
  readonly isPinned: boolean;
  /** The parsed document of the version served. */
  readonly document: ConfigDocument;
}

/** The outcome of resolving a config for one request. */
export type Resolution = NotInBundle | InvalidConfig | ResolvedConfig;

/** One version of a config, live or pinned, parsed once when the snapshot is built. */
class ConfigVersion {
  readonly #versionId: string;
  readonly #document: ConfigDocument | DocumentError;

  constructor(versionId: string, document: Uint8Array) {
    this.#versionId = versionId;
    try {
      this.#document = ConfigDocument.parse(document);
    } catch (error) {
      if (!(error instanceof DocumentError)) {
        throw error;
      }
      this.#document = error;
    }
  }

  resolve(isPinned: boolean): InvalidConfig | ResolvedConfig {
    if (this.#document instanceof DocumentError) {
      return {
        kind: "invalid_document",
        versionId: this.#versionId,
        isPinned,
        error: this.#document,
      };
    }
    return { kind: "resolved", versionId: this.#versionId, isPinned, document: this.#document };
  }
}

interface ConfigEntry {
  readonly live: ConfigVersion;
  readonly versionByOrgId: ReadonlyMap<string, ConfigVersion>;
}

/**
 * The live configs of one environment at one bundle serial, ready to answer requests.
 *
 * Every document, live and pinned, is parsed once when the snapshot is built. A snapshot is
 * immutable and does no I/O.
 */
export class Snapshot {
  /** The workspace the bundle belongs to, as the text the payload carries. */
  readonly workspaceId: string;
  /** The slug of the environment the bundle belongs to. */
  readonly environment: string;
  /** The position of the bundle in its environment. */
  readonly serial: bigint;
  readonly #configByName: ReadonlyMap<string, ConfigEntry>;

  private constructor(
    workspaceId: string,
    environment: string,
    serial: bigint,
    configByName: ReadonlyMap<string, ConfigEntry>,
  ) {
    this.workspaceId = workspaceId;
    this.environment = environment;
    this.serial = serial;
    this.#configByName = configByName;
  }

  /**
   * Reads the bytes of a verified `BundlePayload` into a snapshot.
   *
   * A document that does not parse does not refuse the snapshot: only the requests served it get
   * `InvalidConfig`.
   *
   * @throws SnapshotError bytes that are not a payload (`UndecodablePayloadError`), a payload
   *   whose `min_sdk_feature_level` is above `IMPLEMENTED_FEATURE_LEVEL`, and a payload that
   *   repeats a config name or, within one config, an end user org id. Nothing is resolved to
   *   "one of" the repeats.
   */
  static fromPayload(payload: Uint8Array): Snapshot {
    let message;
    try {
      message = fromBinary(BundlePayloadSchema, payload);
    } catch (error) {
      throw new UndecodablePayloadError(String(error), { cause: error });
    }
    if (message.minSdkFeatureLevel > IMPLEMENTED_FEATURE_LEVEL) {
      throw new FeatureLevelTooHighError(message.minSdkFeatureLevel, IMPLEMENTED_FEATURE_LEVEL);
    }
    const configByName = new Map<string, ConfigEntry>();
    for (const overrides of message.configs) {
      if (configByName.has(overrides.name)) {
        throw new DuplicateConfigError(overrides.name);
      }
      const versionByOrgId = new Map<string, ConfigVersion>();
      for (const pin of overrides.pins) {
        if (versionByOrgId.has(pin.endUserOrgId)) {
          throw new DuplicatePinError(overrides.name, pin.endUserOrgId);
        }
        versionByOrgId.set(pin.endUserOrgId, new ConfigVersion(pin.versionId, pin.document));
      }
      configByName.set(overrides.name, {
        live: new ConfigVersion(overrides.versionId, overrides.document),
        versionByOrgId,
      });
    }
    return new Snapshot(message.workspaceId, message.environment, message.serial, configByName);
  }

  /**
   * Resolves the config `configName` for a request.
   *
   * The name and the org id match exactly, case-sensitive. A request whose end user org id equals
   * a pin of the config is served that pin's version; every other request is served the live
   * version. `undefined` and `""` both mean the request has no org id.
   */
  resolve(configName: string, endUserOrgId?: string): Resolution {
    const config = this.#configByName.get(configName);
    if (config === undefined) {
      return { kind: "not_in_bundle" };
    }
    const pinVersion =
      endUserOrgId === undefined || endUserOrgId === ""
        ? undefined
        : config.versionByOrgId.get(endUserOrgId);
    if (pinVersion === undefined) {
      return config.live.resolve(false);
    }
    return pinVersion.resolve(true);
  }

  /**
   * Evaluates the configs `configNames` for one request.
   *
   * Each name is resolved as `resolve` does, with the context's end user org id, and answered in
   * request order, a repeated name each time. A config not in the bundle or served an invalid
   * document does not stop the others. In a resolved document every study is evaluated in
   * document order. A study whose layer is taken, by the rule of the `layer_taken` reason, is
   * skipped unhashed; otherwise the unit the context offers it is hashed with the bundle's
   * workspace id, the arm owning the slot assigns the request, and its parameters are laid over
   * the document's.
   *
   * With a `ticket` input and a context that has a session id, the studies of a session-, end
   * user- or end user org-unit keep what the session ticket holds for them, and the decision
   * carries the ticket for the session to hold next. A ticket that does not verify, is bound to
   * another workspace, environment or session, or comes with a context that has no session id is
   * ignored and reported in `Decision.isTicketRejected`.
   */
  evaluate(
    configNames: readonly string[],
    context: RequestContext,
    ticket?: TicketInput,
  ): Decision {
    return evaluateSnapshot(this, configNames, context, ticket);
  }
}
