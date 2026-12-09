// The session ticket: its key, its encoding, and every check of its decoding.

import { inspect } from "node:util";

import { describe, expect, test } from "vitest";

import {
  SessionTicket,
  TICKET_KEY_MIN_LENGTH_BYTES,
  TicketInvalidArmFlagError,
  TicketKey,
  TicketKeyError,
  TicketNotBase64Error,
  TicketNotUtf8Error,
  TicketRepeatedEntryError,
  TicketTagMismatchError,
  TicketTooShortForTagError,
  TicketTrailingBytesError,
  TicketTruncatedError,
  TicketUnknownUnitError,
  TicketUnsortedEntriesError,
  TicketUnsupportedVersionError,
} from "../../src/evaluator/index.js";

const KEY_BYTES = Uint8Array.from({ length: 32 }, (_, index) => index);
const KEY = new TicketKey(KEY_BYTES);

function bytes(value: string | Uint8Array): Buffer {
  return typeof value === "string" ? Buffer.from(value, "utf-8") : Buffer.from(value);
}

function text(value: string | Uint8Array): Buffer {
  const encoded = bytes(value);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(encoded.length);
  return Buffer.concat([length, encoded]);
}

function header(entryCount: number, version = 1): Buffer {
  const counts = Buffer.alloc(12);
  counts.writeBigUInt64BE(7n);
  counts.writeUInt32BE(entryCount, 8);
  return Buffer.concat([Buffer.of(version), text("ws"), text("prod"), text("session-1"), counts]);
}

function entry(
  config: string,
  study: string | Uint8Array,
  unit: string,
  arm: string | undefined,
): Buffer {
  const armPart = arm === undefined ? Buffer.of(0) : Buffer.concat([Buffer.of(1), text(arm)]);
  return Buffer.concat([text(config), text(study), text(unit), armPart]);
}

function sign(payload: Buffer, key: TicketKey = KEY): string {
  return Buffer.concat([payload, key.sign(payload)]).toString("base64url");
}

function makeTicket(): SessionTicket {
  const ticket = new SessionTicket("ws", "prod", "session-1", 7n);
  ticket.record("b-config", "study", { unit: "session", arm: undefined });
  ticket.record("a-config", "é", { unit: "end_user", arm: "treatment" });
  ticket.record("a-config", "z", { unit: undefined, arm: undefined });
  return ticket;
}

test("a key shorter than the minimum is refused", () => {
  expect(() => new TicketKey(new Uint8Array(TICKET_KEY_MIN_LENGTH_BYTES - 1))).toThrow(
    TicketKeyError,
  );
  expect(() => new TicketKey(new Uint8Array(TICKET_KEY_MIN_LENGTH_BYTES))).not.toThrow();
});

test("inspecting a key never shows it", () => {
  const key = new TicketKey(Uint8Array.from({ length: 32 }, () => 0xab));

  expect(inspect(key, { showHidden: true, depth: Infinity })).not.toMatch(/ab|171/i);
  expect(JSON.stringify(key)).toBe("{}");
});

test("a key copies its bytes", () => {
  const keyBytes = Uint8Array.from(KEY_BYTES);
  const key = new TicketKey(keyBytes);
  keyBytes.fill(0);

  expect(Buffer.from(key.sign(header(0)))).toEqual(Buffer.from(KEY.sign(header(0))));
});

test("encoding writes the documented layout with entries sorted", () => {
  const payload = Buffer.concat([
    header(3),
    entry("a-config", "z", "", undefined),
    entry("a-config", "é", "end_user", "treatment"),
    entry("b-config", "study", "session", undefined),
  ]);

  expect(makeTicket().encode(KEY)).toBe(sign(payload));
});

// UTF-16 order would put U+10000 (a surrogate pair) before U+E000; the layout sorts UTF-8 bytes.
test("encoding sorts names by their UTF-8 bytes", () => {
  const ticket = new SessionTicket("ws", "prod", "session-1", 7n);
  ticket.record("c", "\u{10000}", { unit: undefined, arm: undefined });
  ticket.record("c", "", { unit: undefined, arm: undefined });
  const payload = Buffer.concat([
    header(2),
    entry("c", "", "", undefined),
    entry("c", "\u{10000}", "", undefined),
  ]);

  expect(ticket.encode(KEY)).toBe(sign(payload));
  expect([...SessionTicket.decode(sign(payload), KEY).records()]).toHaveLength(2);
});

test("a decoded ticket equals the one encoded", () => {
  const decoded = SessionTicket.decode(makeTicket().encode(KEY), KEY);

  expect([...decoded.records()]).toEqual([...makeTicket().records()]);
  expect([decoded.workspaceId, decoded.environment, decoded.sessionId, decoded.serial]).toEqual([
    "ws",
    "prod",
    "session-1",
    7n,
  ]);
});

test("recording keeps an entry already held", () => {
  const ticket = makeTicket();
  ticket.record("b-config", "study", { unit: "session", arm: "other" });

  expect(ticket.entry("b-config", "study")).toEqual({ unit: "session", arm: undefined });
});

test("a ticket is bound to its workspace, environment and session", () => {
  const ticket = makeTicket();

  expect(ticket.isBoundTo("ws", "prod", "session-1")).toBe(true);
  expect(ticket.isBoundTo("ws2", "prod", "session-1")).toBe(false);
  expect(ticket.isBoundTo("ws", "staging", "session-1")).toBe(false);
  expect(ticket.isBoundTo("ws", "prod", "session-2")).toBe(false);
});

describe("decoding refuses each break with its own error", () => {
  const empty = sign(header(0));
  test.each([
    ["the empty string", "", TicketTooShortForTagError],
    ["padding in place of a character", `${empty.slice(0, -1)}=`, TicketNotBase64Error],
    ["padding after the text", `${empty}=`, TicketNotBase64Error],
    [
      "the standard alphabet",
      `${empty.replaceAll("-", "+").replaceAll("_", "/")}+`,
      TicketNotBase64Error,
    ],
    ["one character", "A", TicketNotBase64Error],
    // 'B' carries a set bit past the last whole byte: not the canonical text of its bytes.
    ["set unused bits", "AB", TicketNotBase64Error],
    ["a non-ASCII character", "éAAA", TicketNotBase64Error],
    [
      "bytes shorter than the tag",
      Buffer.alloc(31).toString("base64url"),
      TicketTooShortForTagError,
    ],
    ["another key", sign(header(0), new TicketKey(new Uint8Array(32))), TicketTagMismatchError],
    ["a changed tag", `${empty.slice(0, -2)}AA`, TicketTagMismatchError],
    ["another version", sign(header(0, 2)), TicketUnsupportedVersionError],
    ["a missing entry", sign(header(1)), TicketTruncatedError],
    ["a cut header", sign(header(0).subarray(0, 5)), TicketTruncatedError],
    ["a trailing byte", sign(Buffer.concat([header(0), Buffer.of(0)])), TicketTrailingBytesError],
    [
      "a name that is not UTF-8",
      sign(Buffer.concat([header(1), entry("c", Uint8Array.of(0xff), "", undefined)])),
      TicketNotUtf8Error,
    ],
    [
      "an unknown unit",
      sign(Buffer.concat([header(1), entry("c", "s", "user", undefined)])),
      TicketUnknownUnitError,
    ],
    [
      "an arm flag of 2",
      sign(
        Buffer.concat([header(1), entry("c", "s", "", undefined).subarray(0, -1), Buffer.of(2)]),
      ),
      TicketInvalidArmFlagError,
    ],
    [
      "unsorted entries",
      sign(
        Buffer.concat([header(2), entry("c", "t", "", undefined), entry("c", "s", "", undefined)]),
      ),
      TicketUnsortedEntriesError,
    ],
    [
      "unsorted configs",
      sign(
        Buffer.concat([header(2), entry("d", "a", "", undefined), entry("c", "b", "", undefined)]),
      ),
      TicketUnsortedEntriesError,
    ],
    [
      "a repeated entry",
      sign(Buffer.concat([header(2), entry("c", "s", "", undefined), entry("c", "s", "", "a")])),
      TicketRepeatedEntryError,
    ],
  ] as const)("%s", (_, ticketText, errorType) => {
    expect(() => SessionTicket.decode(ticketText, KEY)).toThrow(errorType);
  });
});

test("decoding accepts an empty signed ticket", () => {
  expect([...SessionTicket.decode(sign(header(0)), KEY).records()]).toEqual([]);
});
