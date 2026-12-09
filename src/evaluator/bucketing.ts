/**
 * Puts a unit in a slot.
 *
 * The slot is a function of the study's salt, the workspace, the kind of unit and its id, so one
 * unit always lands in the same slot of the same study, and one string used as two kinds of unit
 * lands in two slots. `test-vectors/hash.json` pins the layout byte for byte.
 */

import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";

import { SLOT_COUNT, type StudyUnit } from "./document.js";

/** What the hashed message starts with: the ASCII name of the hash, then a zero byte. */
export const SLOT_HASH_DOMAIN: Uint8Array = new TextEncoder().encode(
  "triplecloud.evaluator.v1.slot\0",
);

/** The size of the big-endian length that precedes each field of the hashed message. */
const FIELD_LENGTH_BYTES = 4;

/** 2^32 mod SLOT_COUNT: the weight of the prefix's high word in the slot. */
const HIGH_WORD_WEIGHT = 2 ** 32 % SLOT_COUNT;

/**
 * The SHA-256 digest a slot is taken from.
 *
 * The message is `SLOT_HASH_DOMAIN`, then, for the salt, the workspace id, the wire name of the
 * unit and the unit id, the UTF-8 byte length as a big-endian u32 followed by the bytes.
 *
 * @throws RangeError a field holds a lone surrogate, which no UTF-8 text can.
 */
export function computeSlotDigest(
  salt: string,
  workspaceId: string,
  unit: StudyUnit,
  unitId: string,
): Uint8Array {
  const fields = [salt, workspaceId, unit, unitId];
  // The message is assembled in one buffer and hashed in one update: a slot is computed on every
  // model call, and each update is a call across into native code.
  let size = SLOT_HASH_DOMAIN.length;
  for (const field of fields) {
    if (!field.isWellFormed()) {
      throw new RangeError("the text holds a lone surrogate");
    }
    size += FIELD_LENGTH_BYTES + Buffer.byteLength(field, "utf8");
  }
  const message = Buffer.allocUnsafe(size);
  message.set(SLOT_HASH_DOMAIN);
  let offset = SLOT_HASH_DOMAIN.length;
  for (const field of fields) {
    const written = message.write(field, offset + FIELD_LENGTH_BYTES, "utf8");
    message.writeUInt32BE(written, offset);
    offset += FIELD_LENGTH_BYTES + written;
  }
  return createHash("sha256").update(message).digest();
}

/**
 * The slot of a unit, in `0..SLOT_COUNT`: the first 8 bytes of `computeSlotDigest`, big-endian,
 * modulo `SLOT_COUNT`.
 *
 * The empty string hashes like any other; the context never yields an empty id.
 */
export function computeSlot(
  salt: string,
  workspaceId: string,
  unit: StudyUnit,
  unitId: string,
): number {
  const digest = computeSlotDigest(salt, workspaceId, unit, unitId);
  const view = new DataView(digest.buffer, digest.byteOffset, 8);
  // (high * 2^32 + low) mod SLOT_COUNT, in Number arithmetic: every product stays below 2^53, so
  // the prefix needs no BigInt.
  return (
    ((view.getUint32(0) % SLOT_COUNT) * HIGH_WORD_WEIGHT + (view.getUint32(4) % SLOT_COUNT)) %
    SLOT_COUNT
  );
}
