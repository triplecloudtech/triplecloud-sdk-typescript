// Reading the kill stream: frames split across chunks, and the kill a frame carries only when its
// id is a serial and its data the canonical base64 of a whole kill command.

import { describe, expect, test } from "vitest";

import { SseFrameDecoder, type SseFrame } from "../../src/sdk/delivery/sse.js";
import { readEventIdSerial, readKillFrame } from "../../src/sdk/delivery/state.js";
import { KillSeverity } from "../../src/sdk/index.js";
import { TestSigner, killEvent, payload } from "./support.js";

const SIGNER = new TestSigner("k1", 1);
const DOCUMENT = '{"parameters": {}, "studies": []}';
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function bytes(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function frame(fields: Partial<SseFrame>): SseFrame {
  return { id: undefined, event: undefined, data: "", isComment: false, ...fields };
}

test("a frame split across chunks with CRLF is decoded whole", () => {
  const decoder = new SseFrameDecoder();

  expect(decoder.push(bytes("id: 7\r\nevent: kill\r"))).toEqual([]);
  const frames = decoder.push(bytes("\ndata: a\r\ndata: b\r\n\r\n: ping\n\n"));

  expect(frames).toEqual([
    frame({ id: "7", event: "kill", data: "a\nb" }),
    frame({ isComment: true }),
  ]);
});

test("a character split across chunks is decoded whole, and bad bytes as U+FFFD", () => {
  const decoder = new SseFrameDecoder();
  const encoded = bytes("data: é\n\n");

  expect(decoder.push(encoded.subarray(0, 7))).toEqual([]);
  expect(decoder.push(encoded.subarray(7))).toEqual([frame({ data: "é" })]);
  expect(decoder.push(Uint8Array.of(...bytes("data: "), 0xff, 0x0a, 0x0a))).toEqual([
    frame({ data: "�" }),
  ]);
});

test("unknown fields are skipped", () => {
  expect(new SseFrameDecoder().push(bytes("retry: 10\nevent: resync\n\n"))).toEqual([
    frame({ event: "resync" }),
  ]);
});

describe("an event id is a serial only when it is digits above zero", () => {
  test.each([
    ["42", 42n],
    ["0", undefined],
    ["+7", undefined],
    [" 7", undefined],
    ["", undefined],
    ["٧", undefined],
    [(1n << 64n).toString(), undefined],
    [((1n << 64n) - 1n).toString(), (1n << 64n) - 1n],
  ])("%j", (eventId, serial) => {
    expect(readEventIdSerial(eventId)).toBe(serial);
  });
});

function killFrame(serial: number, severity: KillSeverity): SseFrame {
  const bundle = SIGNER.sign(payload(serial, DOCUMENT));
  const [decoded] = new SseFrameDecoder().push(bytes(killEvent(serial, severity, bundle)));
  if (decoded === undefined) {
    throw new Error("the kill event holds no frame");
  }
  return decoded;
}

test("a kill frame carries its serial, severity, target and bundle", () => {
  const received = readKillFrame(killFrame(9, KillSeverity.BEST_EFFORT));

  expect([received?.serial, received?.severity, received?.target.config]).toEqual([
    9n,
    "best_effort",
    "support-agent",
  ]);
  expect(received?.bundle.keyId).toBe("k1");
  expect(readKillFrame(killFrame(9, KillSeverity.UNSPECIFIED))?.severity).toBe("critical");
});

test("a kill frame whose id is not a serial carries no kill", () => {
  const { data } = killFrame(9, KillSeverity.CRITICAL);

  expect(readKillFrame(frame({ id: "9x", event: "kill", data }))).toBeUndefined();
  expect(readKillFrame(frame({ event: "kill", data }))).toBeUndefined();
});

test("a kill frame whose data is not canonical base64 carries no kill", () => {
  // A serial whose command does not fill its last base64 quantum, so the encoding is padded.
  const padded = [9, 10, 11]
    .map((serial) => killFrame(serial, KillSeverity.CRITICAL))
    .find((candidate) => candidate.data.endsWith("="));
  if (padded === undefined) {
    throw new Error("no kill frame is padded");
  }
  const unpadded = padded.data.replace(/=+$/, "");
  const padding = padded.data.slice(unpadded.length);
  const lastDigit = ALPHABET[ALPHABET.indexOf(unpadded.at(-1) ?? "") | 1] ?? "";
  const strayBits = `${unpadded.slice(0, -1)}${lastDigit}${padding}`;
  // A lenient decoder reads the same command from both.
  expect(Buffer.from(strayBits, "base64")).toEqual(Buffer.from(padded.data, "base64"));
  expect(Buffer.from(unpadded, "base64")).toEqual(Buffer.from(padded.data, "base64"));

  expect(readKillFrame(padded)).toBeDefined();
  for (const data of [unpadded, strayBits, ` ${padded.data}`]) {
    expect(readKillFrame({ ...padded, data })).toBeUndefined();
  }
});
