/**
 * Reads config bundles of the control plane and resolves configs from them.
 *
 * A bundle is a protobuf payload signed by the control plane. This module turns the bytes of a
 * payload that has already been verified into typed configs and answers which config a request is
 * served. It does no I/O: it never touches files, the network, a clock or randomness, so every
 * caller gets the same answer from the same bytes. The JSON test vectors under `test-vectors/` are
 * the contract; this module is one implementation of them.
 *
 * @module
 */

export { SLOT_HASH_DOMAIN, computeSlot, computeSlotDigest } from "./bucketing.js";
export { RequestContext, type RequestContextIds, type SelectedUnit } from "./context.js";
export {
  SLOT_COUNT,
  STUDY_UNITS,
  ChainRepeatsUnitError,
  ChainTooShortError,
  ChainWrongHeadError,
  ConfigDocument,
  DocumentError,
  DocumentShapeError,
  DuplicateArmNameError,
  DuplicateStudyNameError,
  EmptyStringError,
  FallbackFormError,
  MixedSaltsInLayerError,
  MixedUnitsInLayerError,
  OverlappingArmsError,
  OverlappingArmsInLayerError,
  ParameterInTwoLayersError,
  PointedDocumentError,
  SlotsOutOfRangeError,
  containsSlot,
  isFrozenForSession,
  isStudyUnit,
  type ChainFallback,
  type ExcludeFallback,
  type SlotRange,
  type Study,
  type StudyArm,
  type StudyFallback,
  type StudyUnit,
} from "./document.js";
export {
  isStudyParameter,
  takesLayer,
  type AssignmentReason,
  type ConfigDecision,
  type ConfigOutcome,
  type Decision,
  type EvaluatedConfig,
  type StudyDecision,
} from "./evaluation.js";
export {
  IMPLEMENTED_FEATURE_LEVEL,
  DuplicateConfigError,
  DuplicatePinError,
  FeatureLevelTooHighError,
  Snapshot,
  SnapshotError,
  UndecodablePayloadError,
  type InvalidConfig,
  type NotInBundle,
  type Resolution,
  type ResolvedConfig,
} from "./snapshot.js";
export {
  TICKET_FORMAT_VERSION,
  TICKET_KEY_MIN_LENGTH_BYTES,
  TICKET_TAG_DOMAIN,
  SessionTicket,
  TicketError,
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
  type TicketEntry,
  type TicketInput,
  type TicketRecord,
} from "./ticket.js";
