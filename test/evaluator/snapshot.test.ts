// Reading a payload into a snapshot beyond the vectors: what the protobuf decoder must refuse.

import { expect, test } from "vitest";

import { Snapshot, UndecodablePayloadError } from "../../src/evaluator/index.js";

// Field 2 (`workspace_id`), length-delimited, one byte long: 0xff, which no UTF-8 text holds.
test("a payload string that is not UTF-8 is undecodable", () => {
  expect(() => Snapshot.fromPayload(Uint8Array.of(0x12, 0x01, 0xff))).toThrow(
    UndecodablePayloadError,
  );
});

test("a payload whose string is UTF-8 is read", () => {
  expect(Snapshot.fromPayload(Uint8Array.of(0x12, 0x02, 0xc3, 0xa9)).workspaceId).toBe("é");
});
