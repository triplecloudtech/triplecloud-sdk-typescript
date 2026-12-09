/**
 * The session ticket: what a session's frozen studies hold, signed so that any replica sharing
 * the key trusts a ticket another one issued.
 *
 * The byte layout is a contract every SDK port reproduces byte for byte: `test-vectors/README.md`
 * states it, and `test-vectors/evaluate/tickets.json` pins it.
 */

import { createHmac, timingSafeEqual } from "node:crypto";

import { isStudyUnit, type StudyUnit } from "./document.js";
import { compareCodePoints, decodeUtf8, encodeUtf8 } from "./text.js";

/** What the signed message starts with: the ASCII name of the tag, then a zero byte. */
export const TICKET_TAG_DOMAIN: Uint8Array = new TextEncoder().encode(
  "triplecloud.evaluator.v1.ticket\0",
);

/** The first byte of every ticket payload this package writes and the only one it reads. */
export const TICKET_FORMAT_VERSION = 1;

/** The shortest key a ticket may be signed with. */
export const TICKET_KEY_MIN_LENGTH_BYTES = 32;

const TAG_LENGTH_BYTES = 32;
const BASE64URL_UNPADDED = /^[A-Za-z0-9_-]*$/;

/** Bytes refused as a `TicketKey`: the key is shorter than `TICKET_KEY_MIN_LENGTH_BYTES`. */
export class TicketKeyError extends RangeError {
  override readonly name = "TicketKeyError";
}

/** The secret that signs and verifies session tickets. Inspecting it never shows the key. */
export class TicketKey {
  readonly #key: Uint8Array;

  /**
   * A key from its bytes, copied.
   *
   * @throws TicketKeyError the key is shorter than `TICKET_KEY_MIN_LENGTH_BYTES`.
   */
  constructor(key: Uint8Array) {
    if (key.length < TICKET_KEY_MIN_LENGTH_BYTES) {
      throw new TicketKeyError(
        `a ticket key is ${key.length} bytes, fewer than ${TICKET_KEY_MIN_LENGTH_BYTES}`,
      );
    }
    this.#key = Uint8Array.from(key);
  }

  /** The HMAC-SHA256 tag of `TICKET_TAG_DOMAIN` followed by `payload`. */
  sign(payload: Uint8Array): Uint8Array {
    return createHmac("sha256", this.#key).update(TICKET_TAG_DOMAIN).update(payload).digest();
  }
}

/**
 * The session ticket side of one evaluation call: the key that verifies and signs tickets, and
 * the ticket the session holds, if it holds one. Every string given as `ticket` is verified, the
 * empty string included.
 */
export interface TicketInput {
  readonly key: TicketKey;
  readonly ticket?: string | undefined;
}

/** Why a ticket string was refused; one subclass per check. */
export class TicketError extends Error {
  override readonly name: string = "TicketError";
}

/** The text is not base64url without padding, in its one canonical form. */
export class TicketNotBase64Error extends TicketError {
  override readonly name: string = "TicketNotBase64Error";
}

/** The bytes are fewer than an HMAC-SHA256 tag. */
export class TicketTooShortForTagError extends TicketError {
  override readonly name: string = "TicketTooShortForTagError";
}

/** The tag does not verify with the key: another key signed it, or a byte was changed. */
export class TicketTagMismatchError extends TicketError {
  override readonly name: string = "TicketTagMismatchError";
}

/** The payload starts with a format version other than `TICKET_FORMAT_VERSION`. */
export class TicketUnsupportedVersionError extends TicketError {
  override readonly name: string = "TicketUnsupportedVersionError";
}

/** The payload ends inside a field. */
export class TicketTruncatedError extends TicketError {
  override readonly name: string = "TicketTruncatedError";
}

/** A string field is not UTF-8. */
export class TicketNotUtf8Error extends TicketError {
  override readonly name: string = "TicketNotUtf8Error";
}

/** A unit name is neither empty nor the wire name of a unit. */
export class TicketUnknownUnitError extends TicketError {
  override readonly name: string = "TicketUnknownUnitError";
}

/** The byte saying whether an arm follows is neither 0 nor 1. */
export class TicketInvalidArmFlagError extends TicketError {
  override readonly name: string = "TicketInvalidArmFlagError";
}

/** An entry sorts before the one written ahead of it. */
export class TicketUnsortedEntriesError extends TicketError {
  override readonly name: string = "TicketUnsortedEntriesError";
}

/** An entry repeats the config and study of the one written ahead of it. */
export class TicketRepeatedEntryError extends TicketError {
  override readonly name: string = "TicketRepeatedEntryError";
}

/** Bytes follow the last entry. */
export class TicketTrailingBytesError extends TicketError {
  override readonly name: string = "TicketTrailingBytesError";
}

/** What a session holds in one frozen study: the unit hashed and the arm it got. */
export interface TicketEntry {
  /**
   * The unit hashed when the study was first evaluated in the session; `undefined` when nothing
   * was.
   */
  readonly unit: StudyUnit | undefined;
  /** The arm the session holds; `undefined` when it holds none. */
  readonly arm: string | undefined;
}

/** One entry of a ticket with the config and study it belongs to. */
export interface TicketRecord {
  readonly config: string;
  readonly study: string;
  readonly entry: TicketEntry;
}

/** A session ticket: the session it is bound to and, per frozen study, what it holds. */
export class SessionTicket {
  readonly workspaceId: string;
  readonly environment: string;
  readonly sessionId: string;
  /** The serial of the bundle that started the session. */
  readonly serial: bigint;
  readonly #entryByStudyByConfig = new Map<string, Map<string, TicketEntry>>();

  constructor(workspaceId: string, environment: string, sessionId: string, serial: bigint) {
    this.workspaceId = workspaceId;
    this.environment = environment;
    this.sessionId = sessionId;
    this.serial = serial;
  }

  /** What the session holds in the study `study` of the config `config`. */
  entry(config: string, study: string): TicketEntry | undefined {
    return this.#entryByStudyByConfig.get(config)?.get(study);
  }

  /** Every entry, sorted by config name, then study name, byte for byte. */
  *records(): Generator<TicketRecord> {
    const configs = [...this.#entryByStudyByConfig.keys()].sort(compareCodePoints);
    for (const config of configs) {
      const entryByStudy = this.#entryByStudyByConfig.get(config) ?? new Map<string, never>();
      for (const study of [...entryByStudy.keys()].sort(compareCodePoints)) {
        const entry = entryByStudy.get(study);
        if (entry !== undefined) {
          yield { config, study, entry };
        }
      }
    }
  }

  /** Records `entry` for the study `study` of `config`, unless the ticket holds one. */
  record(config: string, study: string, entry: TicketEntry): void {
    let entryByStudy = this.#entryByStudyByConfig.get(config);
    if (entryByStudy === undefined) {
      entryByStudy = new Map();
      this.#entryByStudyByConfig.set(config, entryByStudy);
    }
    if (!entryByStudy.has(study)) {
      entryByStudy.set(study, entry);
    }
  }

  /** Records every entry of `other`, as `record` does each. */
  recordAll(other: SessionTicket): void {
    for (const { config, study, entry } of other.records()) {
      this.record(config, study, entry);
    }
  }

  /** Whether the ticket holds no entry. */
  get isEmpty(): boolean {
    return [...this.#entryByStudyByConfig.values()].every(
      (entryByStudy) => entryByStudy.size === 0,
    );
  }

  /** Whether the ticket is bound to this workspace, environment and session. */
  isBoundTo(workspaceId: string, environment: string, sessionId: string): boolean {
    return (
      this.workspaceId === workspaceId &&
      this.environment === environment &&
      this.sessionId === sessionId
    );
  }

  /** The ticket as text, signed with `key`. */
  encode(key: TicketKey): string {
    const payload = this.#toPayload();
    return Buffer.concat([payload, key.sign(payload)]).toString("base64url");
  }

  #toPayload(): Uint8Array {
    const records = [...this.records()];
    const parts: Uint8Array[] = [Uint8Array.of(TICKET_FORMAT_VERSION)];
    for (const text of [this.workspaceId, this.environment, this.sessionId]) {
      parts.push(...encodeText(text));
    }
    const counts = new DataView(new ArrayBuffer(12));
    counts.setBigUint64(0, this.serial);
    counts.setUint32(8, records.length);
    parts.push(new Uint8Array(counts.buffer));
    for (const { config, study, entry } of records) {
      parts.push(...encodeText(config), ...encodeText(study), ...encodeText(entry.unit ?? ""));
      if (entry.arm === undefined) {
        parts.push(Uint8Array.of(0));
      } else {
        parts.push(Uint8Array.of(1), ...encodeText(entry.arm));
      }
    }
    return Buffer.concat(parts);
  }

  /**
   * Reads a ticket that `key` signed.
   *
   * Whether the ticket is bound to the request's session is not checked here.
   *
   * @throws TicketError in this order, text that is not base64url without padding, bytes shorter
   *   than the tag, a tag that does not verify, then a payload that breaks the format in any way.
   */
  static decode(text: string, key: TicketKey): SessionTicket {
    const ticketBytes = decodeBase64url(text);
    if (ticketBytes.length < TAG_LENGTH_BYTES) {
      throw new TicketTooShortForTagError();
    }
    const payload = ticketBytes.subarray(0, ticketBytes.length - TAG_LENGTH_BYTES);
    const tag = ticketBytes.subarray(ticketBytes.length - TAG_LENGTH_BYTES);
    if (!timingSafeEqual(key.sign(payload), tag)) {
      throw new TicketTagMismatchError();
    }
    return new PayloadReader(payload).readTicket();
  }
}

/** The UTF-8 byte length of `text` as a big-endian u32, then the bytes. */
function encodeText(text: string): [Uint8Array, Uint8Array] {
  const encoded = encodeUtf8(text);
  const length = new DataView(new ArrayBuffer(4));
  length.setUint32(0, encoded.length);
  return [new Uint8Array(length.buffer), encoded];
}

/** The bytes of unpadded base64url text, refusing every non-canonical form. */
function decodeBase64url(text: string): Buffer {
  if (!BASE64URL_UNPADDED.test(text) || text.length % 4 === 1) {
    throw new TicketNotBase64Error();
  }
  const decoded = Buffer.from(text, "base64url");
  // Unused bits of the last character must be zero: only the canonical text re-encodes to itself.
  if (decoded.toString("base64url") !== text) {
    throw new TicketNotBase64Error();
  }
  return decoded;
}

/** Reads a verified payload, refusing every break of the format. */
class PayloadReader {
  readonly #payload: Uint8Array;
  readonly #view: DataView;
  #offset = 0;

  constructor(payload: Uint8Array) {
    this.#payload = payload;
    this.#view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  }

  readTicket(): SessionTicket {
    const version = this.#readByte();
    if (version !== TICKET_FORMAT_VERSION) {
      throw new TicketUnsupportedVersionError(`format version ${version}`);
    }
    const workspaceId = this.#readText();
    const environment = this.#readText();
    const sessionId = this.#readText();
    const serial = this.#view.getBigUint64(this.#advance(8));
    const ticket = new SessionTicket(workspaceId, environment, sessionId, serial);
    const count = this.#view.getUint32(this.#advance(4));
    let previous: { config: string; study: string } | undefined;
    for (let index = 0; index < count; index += 1) {
      const config = this.#readText();
      const study = this.#readText();
      const unit = this.#readUnit();
      const flag = this.#readByte();
      let arm: string | undefined;
      if (flag === 1) {
        arm = this.#readText();
      } else if (flag !== 0) {
        throw new TicketInvalidArmFlagError(`arm flag ${flag}`);
      }
      if (previous !== undefined) {
        const order =
          compareCodePoints(config, previous.config) || compareCodePoints(study, previous.study);
        if (order === 0) {
          throw new TicketRepeatedEntryError();
        }
        if (order < 0) {
          throw new TicketUnsortedEntriesError();
        }
      }
      previous = { config, study };
      ticket.record(config, study, { unit, arm });
    }
    if (this.#offset !== this.#payload.length) {
      throw new TicketTrailingBytesError();
    }
    return ticket;
  }

  /** Moves past `length` bytes and returns the offset they start at. */
  #advance(length: number): number {
    const start = this.#offset;
    if (start + length > this.#payload.length) {
      throw new TicketTruncatedError();
    }
    this.#offset = start + length;
    return start;
  }

  #readByte(): number {
    return this.#view.getUint8(this.#advance(1));
  }

  #readText(): string {
    const length = this.#view.getUint32(this.#advance(4));
    const start = this.#advance(length);
    try {
      return decodeUtf8(this.#payload.subarray(start, start + length));
    } catch (error) {
      throw new TicketNotUtf8Error("a string field is not UTF-8", { cause: error });
    }
  }

  /** The empty string is no unit; any other text must be a unit's wire name. */
  #readUnit(): StudyUnit | undefined {
    const name = this.#readText();
    if (name === "") {
      return undefined;
    }
    if (!isStudyUnit(name)) {
      throw new TicketUnknownUnitError(`unknown unit '${name}'`);
    }
    return name;
  }
}
