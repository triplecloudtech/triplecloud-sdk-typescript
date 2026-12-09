/**
 * The TripleCloud agent runtime: verifies the signed bundles of an environment and rebuilds them
 * from deltas, so a replica can hand their payloads to the evaluator.
 *
 * @module
 */

export {
  BundleDeltaError,
  CopyOutsideBaseError,
  EmptyEditError,
  applyBundleDelta,
} from "./delta.js";
export {
  BUNDLE_SIGNING_CONTEXT,
  BundleVerificationError,
  ExpiredBundleError,
  InvalidSignatureError,
  InvalidSigningKeyError,
  KeyNoLongerValidError,
  MalformedEnvelopeError,
  MalformedSigningKeyListError,
  OtherWorkspaceError,
  SdkTooOldError,
  SigningKeyList,
  SigningKeyListError,
  UnknownKeyError,
  UnknownSigningAlgorithmError,
  VerifiedBundle,
  isKeyValidAt,
  parseRfc3339,
  signingInput,
  verifyBundle,
  type Instant,
  type PublicSigningKey,
} from "./verification.js";
export * from "../gen/triplecloud/agent_config/v1/bundle_pb.js";
export * from "../gen/triplecloud/agent_config/v1/delivery_pb.js";
