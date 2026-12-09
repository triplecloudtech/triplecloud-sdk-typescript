/** Rebuilding a signed bundle from a delta against the payload a replica holds. */

import { create } from "@bufbuild/protobuf";

import {
  SignedBundleSchema,
  type SignedBundle,
} from "../gen/triplecloud/agent_config/v1/bundle_pb.js";
import type { BundleDelta } from "../gen/triplecloud/agent_config/v1/delivery_pb.js";

/**
 * A delta that cannot be applied; the replica discards it and polls with an empty `ETag`.
 */
export class BundleDeltaError extends Error {
  override readonly name: string = "BundleDeltaError";
}

/** A copy edit names a range that does not lie inside the base payload. */
export class CopyOutsideBaseError extends BundleDeltaError {
  override readonly name: string = "CopyOutsideBaseError";
}

/** An edit has neither a copy nor an insert. */
export class EmptyEditError extends BundleDeltaError {
  override readonly name: string = "EmptyEditError";
}

/**
 * The `SignedBundle` the edits of `delta` rebuild from `basePayload`, not yet verified.
 *
 * The caller first checks that `delta.baseSerial` is the serial of `basePayload`, and verifies the
 * result before holding it; on any failure it polls again with an empty `ETag`.
 *
 * @throws BundleDeltaError an edit is empty or copies outside `basePayload`.
 */
export function applyBundleDelta(basePayload: Uint8Array, delta: BundleDelta): SignedBundle {
  const chunks = delta.edits.map((edit): Uint8Array => {
    switch (edit.edit.case) {
      case "copy": {
        const { offset, length } = edit.edit.value;
        const end = offset + length;
        if (end > BigInt(basePayload.length)) {
          throw new CopyOutsideBaseError();
        }
        return basePayload.subarray(Number(offset), Number(end));
      }
      case "insert":
        return edit.edit.value.bytes;
      case undefined:
        throw new EmptyEditError();
    }
  });
  // A plain `Uint8Array`, as the decoder gives every other payload, not a Node `Buffer`.
  const payload = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    payload.set(chunk, offset);
    offset += chunk.length;
  }
  return create(SignedBundleSchema, {
    payload,
    keyId: delta.keyId,
    signature: delta.signature,
    signedAt: delta.signedAt,
    expiresAt: delta.expiresAt,
  });
}
