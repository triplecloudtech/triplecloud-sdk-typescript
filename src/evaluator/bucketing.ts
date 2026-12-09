/**
 * Puts a unit in a slot.
 *
 * The slot is a function of the study's salt, the workspace, the kind of unit and its id, so one
 * unit always lands in the same slot of the same study, and one string used as two kinds of unit
 * lands in two slots. `test-vectors/hash.json` pins the layout byte for byte.
 */

import { createHash } from "node:crypto";

import { SLOT_COUNT, type StudyUnit } from "./document.js";
import { encodeUtf8 } from "./text.js";

/** What the hashed message starts with: the ASCII name of the hash, then a zero byte. */
export const SLOT_HASH_DOMAIN: Uint8Array = new TextEncoder().encode(
  "triplecloud.evaluator.v1.slot\0",
);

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
  const digest = createHash("sha256").update(SLOT_HASH_DOMAIN);
  const length = new DataView(new ArrayBuffer(4));
  for (const field of [salt, workspaceId, unit, unitId]) {
    const encoded = encodeUtf8(field);
    length.setUint32(0, encoded.length);
    digest.update(new Uint8Array(length.buffer)).update(encoded);
  }
  return digest.digest();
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
  const prefix = new DataView(digest.buffer, digest.byteOffset, 8).getBigUint64(0);
  return Number(prefix % BigInt(SLOT_COUNT));
}
