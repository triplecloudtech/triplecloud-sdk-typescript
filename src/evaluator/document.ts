/**
 * The config document of the registry: parameters and studies, read from canonical JSON.
 *
 * `ConfigDocument.parse` checks the shape of a document, then the rules that span its studies and
 * arms: the control plane's rules that keep a layer exclusive, so that a unit falls in at most one
 * arm per layer and no parameter answers to two layers. They are checked here too because a
 * bundle may have been compiled before a rule existed.
 */

import * as json from "./json.js";
import { compareCodePoints, decodeUtf8 } from "./text.js";

/** The number of slots a study's units are hashed into; slot ranges are half-open within it. */
export const SLOT_COUNT = 10_000;

const I64_MIN = -(2n ** 63n);
const I64_MAX = 2n ** 63n - 1n;

/**
 * Why a document was refused. A refused document is never partly used.
 *
 * Every subclass but `DocumentShapeError` names the offending member by a JSON Pointer.
 */
export class DocumentError extends Error {
  override readonly name: string = "DocumentError";
}

/**
 * The bytes are not JSON of the document's shape: not UTF-8 JSON at all, a missing, repeated or
 * unknown key, or a value of the wrong type.
 */
export class DocumentShapeError extends DocumentError {
  override readonly name: string = "DocumentShapeError";
}

/** A refusal that names the offending member. */
export abstract class PointedDocumentError extends DocumentError {
  /** JSON Pointer of the offending member. */
  readonly pointer: string;

  protected constructor(pointer: string, description: string) {
    super(`${pointer}: ${description}`);
    this.pointer = pointer;
  }
}

/** A fallback is neither `{"exclude": true}` nor `{"chain": [...]}`. */
export class FallbackFormError extends PointedDocumentError {
  override readonly name: string = "FallbackFormError";

  constructor(pointer: string) {
    super(pointer, 'a fallback is exactly {"exclude": true} or {"chain": [...]}');
  }
}

/** A chain names fewer than two units. */
export class ChainTooShortError extends PointedDocumentError {
  override readonly name: string = "ChainTooShortError";

  /** How many units the chain names. */
  readonly found: number;

  constructor(pointer: string, found: number) {
    super(pointer, `a fallback chain needs at least two units, found ${found}`);
    this.found = found;
  }
}

/** A chain names one unit more than once. */
export class ChainRepeatsUnitError extends PointedDocumentError {
  override readonly name: string = "ChainRepeatsUnitError";

  /** The repeated unit. */
  readonly unit: StudyUnit;

  constructor(pointer: string, unit: StudyUnit) {
    super(pointer, `the fallback chain repeats the unit '${unit}'`);
    this.unit = unit;
  }
}

/** A chain is not headed by the unit of its study. */
export class ChainWrongHeadError extends PointedDocumentError {
  override readonly name: string = "ChainWrongHeadError";

  /** The study's unit. */
  readonly expected: StudyUnit;
  /** The chain's first unit. */
  readonly found: StudyUnit;

  constructor(pointer: string, expected: StudyUnit, found: StudyUnit) {
    super(pointer, `the fallback chain starts at '${found}' but the study's unit is '${expected}'`);
    this.expected = expected;
    this.found = found;
  }
}

/** A slot range is empty, inverted, negative or reaches past `SLOT_COUNT`. */
export class SlotsOutOfRangeError extends PointedDocumentError {
  override readonly name: string = "SlotsOutOfRangeError";

  /** The start as written. */
  readonly start: bigint;
  /** The end as written. */
  readonly end: bigint;

  constructor(pointer: string, start: bigint, end: bigint) {
    super(pointer, `slots [${start}, ${end}) must satisfy 0 <= start < end <= ${SLOT_COUNT}`);
    this.start = start;
    this.end = end;
  }
}

/** A study's name, layer or salt, or an arm's name, is the empty string. */
export class EmptyStringError extends PointedDocumentError {
  override readonly name: string = "EmptyStringError";

  constructor(pointer: string) {
    super(pointer, "the string must not be empty");
  }
}

/** Two studies carry one name; the pointer names the second. */
export class DuplicateStudyNameError extends PointedDocumentError {
  override readonly name: string = "DuplicateStudyNameError";

  /** The repeated name. */
  readonly studyName: string;

  constructor(pointer: string, studyName: string) {
    super(pointer, `the study name '${studyName}' is already taken`);
    this.studyName = studyName;
  }
}

/** Two arms of one study carry one name; the pointer names the second. */
export class DuplicateArmNameError extends PointedDocumentError {
  override readonly name: string = "DuplicateArmNameError";

  /** The repeated name. */
  readonly armName: string;

  constructor(pointer: string, armName: string) {
    super(pointer, `the arm name '${armName}' is already taken in its study`);
    this.armName = armName;
  }
}

/** A study hashes another kind of unit than the first study of its layer. */
export class MixedUnitsInLayerError extends PointedDocumentError {
  override readonly name: string = "MixedUnitsInLayerError";

  constructor(pointer: string) {
    super(pointer, "studies sharing a layer must share a unit");
  }
}

/**
 * Two arms of one study own a slot in common; the pointer names the slots of the first arm, in
 * document order, that overlaps another.
 */
export class OverlappingArmsError extends PointedDocumentError {
  override readonly name: string = "OverlappingArmsError";

  constructor(pointer: string) {
    super(pointer, "an arm's slots must not overlap another arm's");
  }
}

/** A study carries another salt than the first study of its layer. */
export class MixedSaltsInLayerError extends PointedDocumentError {
  override readonly name: string = "MixedSaltsInLayerError";

  constructor(pointer: string) {
    super(pointer, "studies sharing a layer must share a salt");
  }
}

/**
 * Arms of two studies of one layer own a slot in common; the pointer names the slots of the first
 * arm, in document order, that overlaps an arm of another study.
 */
export class OverlappingArmsInLayerError extends PointedDocumentError {
  override readonly name: string = "OverlappingArmsInLayerError";

  constructor(pointer: string) {
    super(pointer, "an arm's slots must not overlap an arm of another study in its layer");
  }
}

/**
 * Arms of studies of two layers override one parameter; the pointer names the first override, in
 * document order, made from a layer other than the one that overrode it first. The document's own
 * `parameters` are defaults and do not count.
 */
export class ParameterInTwoLayersError extends PointedDocumentError {
  override readonly name: string = "ParameterInTwoLayersError";

  constructor(pointer: string) {
    super(pointer, "a parameter may be overridden by studies of one layer only");
  }
}

/** The kinds of unit a study hashes, by their wire names. */
export const STUDY_UNITS = ["llm_request", "trace", "session", "end_user", "end_user_org"] as const;

/**
 * The kind of unit a study hashes, by its wire name: one LLM call, one trace, one session, one end
 * user, or one organization of end users.
 */
export type StudyUnit = (typeof STUDY_UNITS)[number];

/** Whether `name` is the wire name of a unit. */
export function isStudyUnit(name: string): name is StudyUnit {
  return (STUDY_UNITS as readonly string[]).includes(name);
}

/**
 * Whether a study of `unit` keeps what it gave a session for the whole session, through the
 * session ticket. A trace or an LLM call ends inside one session, so its own unit already bounds
 * it.
 */
export function isFrozenForSession(unit: StudyUnit): boolean {
  return unit === "session" || unit === "end_user" || unit === "end_user_org";
}

/** A request that lacks the study's unit is left out of the study. */
export interface ExcludeFallback {
  readonly kind: "exclude";
}

/** The units to try in order: at least two distinct units, the first the study's unit. */
export interface ChainFallback {
  readonly kind: "chain";
  readonly units: readonly StudyUnit[];
}

/** What a study does for a request that lacks the study's unit. */
export type StudyFallback = ExcludeFallback | ChainFallback;

/** A half-open range of slots, `0 <= start < end <= SLOT_COUNT`. */
export interface SlotRange {
  readonly start: number;
  readonly end: number;
}

/** Whether `slot` lies in `slots`; the end is excluded. */
export function containsSlot(slots: SlotRange, slot: number): boolean {
  return slots.start <= slot && slot < slots.end;
}

/** An arm of a study: a range of slots and the parameters its units are served. */
export interface StudyArm {
  /** The arm's name, unique within its study. */
  readonly name: string;
  /** The slots whose units are served this arm. */
  readonly slots: SlotRange;
  /**
   * The parameter values this arm overrides, each as the JSON text it was written with, in name
   * order.
   */
  readonly parameters: ReadonlyMap<string, string>;
}

/** A study: units hashed into slots, each arm owning a range of them. */
export interface Study {
  /** The study's name, unique within the document. */
  readonly name: string;
  /** The kind of unit this study hashes into slots. */
  readonly unit: StudyUnit;
  /** The layer the study belongs to. */
  readonly layer: string;
  /** The salt mixed into the hash of a unit. */
  readonly salt: string;
  /** What the study does for a request that lacks its unit. */
  readonly fallback: StudyFallback;
  /** The arms of the study, in document order; names are unique within the study. */
  readonly arms: readonly StudyArm[];
}

/** A parsed config document, holding to every rule `ConfigDocument.parse` enforces. */
export class ConfigDocument {
  /**
   * The parameter values of the config, each as the JSON text it was written with, in name
   * order.
   */
  readonly parameters: ReadonlyMap<string, string>;
  /** The studies of the config, in document order. */
  readonly studies: readonly Study[];

  private constructor(parameters: ReadonlyMap<string, string>, studies: readonly Study[]) {
    this.parameters = parameters;
    this.studies = studies;
  }

  /**
   * Parses canonical JSON bytes of the registry into a document.
   *
   * Only the first problem is reported. The shape is checked first, so a repeated arm name or
   * slots out of range are reported before any layer rule, although the control plane files them
   * under its rule 6. A document of that shape is then refused when it breaks a layer rule, the
   * first broken one in the control plane's order of those rules (4, 6, 7, 8, 9). Within a rule,
   * the first offending member in document order is named.
   *
   * @throws DocumentShapeError unknown, repeated or missing keys, or a value of the wrong type.
   * @throws DocumentError the subclass of the first rule broken: a fallback that is not
   *   `{"exclude": true}` or a chain of at least two distinct units headed by the study's unit,
   *   slots outside `0 <= start < end <= SLOT_COUNT`, an empty study name, layer, salt or arm
   *   name, a repeated study name, a repeated arm name within a study, then the layer rules:
   *   `MixedUnitsInLayerError`, `OverlappingArmsError`, `MixedSaltsInLayerError`,
   *   `OverlappingArmsInLayerError` and `ParameterInTwoLayersError`.
   */
  static parse(document: Uint8Array): ConfigDocument {
    const raw = readDocumentShape(document);
    const studyIndex = findRepeatedName(raw.studies.map((study) => study.name));
    if (studyIndex !== undefined) {
      throw new DuplicateStudyNameError(
        `/studies/${studyIndex}/name`,
        raw.studies[studyIndex]?.name ?? "",
      );
    }
    const studies = raw.studies.map((study, index) => buildStudy(study, index));
    refuseBrokenLayerRules(studies);
    return new ConfigDocument(raw.parameters, studies);
  }
}

interface RawArm {
  readonly name: string;
  readonly slots: readonly [bigint, bigint];
  readonly parameters: ReadonlyMap<string, string>;
}

type RawFallback =
  | { readonly form: "exclude"; readonly flag: boolean }
  | { readonly form: "chain"; readonly units: readonly StudyUnit[] };

interface RawStudy {
  readonly name: string;
  readonly unit: StudyUnit;
  readonly layer: string;
  readonly salt: string;
  readonly fallback: RawFallback;
  readonly arms: readonly RawArm[];
}

interface RawDocument {
  readonly parameters: ReadonlyMap<string, string>;
  readonly studies: readonly RawStudy[];
}

type Reader<T> = (text: string, index: number) => [T, number];

type StructReaders<T> = { readonly [Key in keyof T]: Reader<T[Key]> };

/** The object at `index` holding exactly the keys of `readers`, each once. */
function readStruct<T extends object>(
  text: string,
  index: number,
  readers: StructReaders<T>,
): [T, number] {
  const valueByKey = new Map<string, unknown>();
  const readerByKey = new Map<string, Reader<unknown>>(Object.entries(readers));
  const end = json.readObject(text, index, (key, valueIndex) => {
    const reader = readerByKey.get(key);
    if (reader === undefined) {
      json.failAt(text, valueIndex, `a known key, not '${key}'`);
    }
    if (valueByKey.has(key)) {
      json.failAt(text, valueIndex, `'${key}' only once`);
    }
    const [value, valueEnd] = reader(text, valueIndex);
    valueByKey.set(key, value);
    return valueEnd;
  });
  const missing = [...readerByKey.keys()].find((key) => !valueByKey.has(key));
  if (missing !== undefined) {
    json.failAt(text, index, `the key '${missing}'`);
  }
  return [Object.fromEntries(valueByKey) as T, end];
}

/** A parameter map; a repeated key keeps its last value, as the reference's map does. */
function readParameters(text: string, index: number): [ReadonlyMap<string, string>, number] {
  const textByName = new Map<string, string>();
  const end = json.readObject(text, index, (name, valueIndex) => {
    const [valueText, valueEnd] = json.readTextValue(text, valueIndex);
    textByName.set(name, valueText);
    return valueEnd;
  });
  return [sortByName(textByName), end];
}

/** A copy of `valueByName` whose iteration follows the names' code point order. */
export function sortByName<V>(valueByName: ReadonlyMap<string, V>): ReadonlyMap<string, V> {
  return new Map(
    [...valueByName].sort(([leftName], [rightName]) => compareCodePoints(leftName, rightName)),
  );
}

function readUnit(text: string, index: number): [StudyUnit, number] {
  const [name, end] = json.readString(text, index);
  if (!isStudyUnit(name)) {
    json.failAt(text, index, `a unit, not '${name}'`);
  }
  return [name, end];
}

function readList<T>(text: string, index: number, readElement: Reader<T>): [T[], number] {
  const elements: T[] = [];
  const end = json.readArray(text, index, (elementIndex) => {
    const [element, elementEnd] = readElement(text, elementIndex);
    elements.push(element);
    return elementEnd;
  });
  return [elements, end];
}

function readI64(text: string, index: number): [bigint, number] {
  const [value, end] = json.readInteger(text, index);
  if (value < I64_MIN || value > I64_MAX) {
    json.failAt(text, index, "an integer that fits 64 bits");
  }
  return [value, end];
}

function readSlots(text: string, index: number): [readonly [bigint, bigint], number] {
  const [bounds, end] = readList(text, index, readI64);
  const [start, slotsEnd] = bounds;
  if (bounds.length !== 2 || start === undefined || slotsEnd === undefined) {
    json.failAt(text, index, "two slot bounds");
  }
  return [[start, slotsEnd], end];
}

/**
 * The one member of a fallback object, its form checked; whether `exclude` is true is a rule
 * checked later, as the reference's externally tagged enum leaves it.
 */
function readFallback(text: string, index: number): [RawFallback, number] {
  let fallback: RawFallback | undefined;
  const end = json.readObject(text, index, (key, valueIndex) => {
    if (fallback !== undefined) {
      json.failAt(text, valueIndex, "a fallback of one key");
    }
    if (key === "exclude") {
      const [flag, flagEnd] = json.readBoolean(text, valueIndex);
      fallback = { form: "exclude", flag };
      return flagEnd;
    }
    if (key !== "chain") {
      json.failAt(text, valueIndex, `'exclude' or 'chain', not '${key}'`);
    }
    const [units, unitsEnd] = readList(text, valueIndex, readUnit);
    fallback = { form: "chain", units };
    return unitsEnd;
  });
  if (fallback === undefined) {
    json.failAt(text, index, "a fallback of one key");
  }
  return [fallback, end];
}

function readArm(text: string, index: number): [RawArm, number] {
  return readStruct<RawArm>(text, index, {
    name: json.readString,
    slots: readSlots,
    parameters: readParameters,
  });
}

function readStudy(text: string, index: number): [RawStudy, number] {
  return readStruct<RawStudy>(text, index, {
    name: json.readString,
    unit: readUnit,
    layer: json.readString,
    salt: json.readString,
    fallback: readFallback,
    arms: (armsText, armsIndex) => readList(armsText, armsIndex, readArm),
  });
}

function readDocumentShape(document: Uint8Array): RawDocument {
  let text: string;
  try {
    text = decodeUtf8(document);
  } catch (error) {
    throw new DocumentShapeError("the document is not UTF-8", { cause: error });
  }
  try {
    const [raw, end] = readStruct<RawDocument>(text, json.skipWhitespace(text, 0), {
      parameters: readParameters,
      studies: (studiesText, studiesIndex) => readList(studiesText, studiesIndex, readStudy),
    });
    const documentEnd = json.skipWhitespace(text, end);
    if (documentEnd !== text.length) {
      json.failAt(text, documentEnd, "the end of the document");
    }
    return raw;
  } catch (error) {
    if (error instanceof json.JsonShapeError) {
      throw new DocumentShapeError(error.message, { cause: error });
    }
    throw error;
  }
}

function refuseEmptyString(value: string, pointer: string): void {
  if (value === "") {
    throw new EmptyStringError(pointer);
  }
}

/** The position of the first name that repeats an earlier one. */
function findRepeatedName(names: readonly string[]): number | undefined {
  const earlierNames = new Set<string>();
  for (const [index, name] of names.entries()) {
    if (earlierNames.has(name)) {
      return index;
    }
    earlierNames.add(name);
  }
  return undefined;
}

function buildFallback(raw: RawFallback, studyUnit: StudyUnit, index: number): StudyFallback {
  const pointer = `/studies/${index}/fallback`;
  if (raw.form === "exclude") {
    if (raw.flag) {
      return { kind: "exclude" };
    }
    throw new FallbackFormError(pointer);
  }
  const chain = raw.units;
  const [head] = chain;
  if (head === undefined || chain.length < 2) {
    throw new ChainTooShortError(pointer, chain.length);
  }
  if (head !== studyUnit) {
    throw new ChainWrongHeadError(pointer, studyUnit, head);
  }
  const repeated = chain.find((unit, position) => chain.indexOf(unit) !== position);
  if (repeated !== undefined) {
    throw new ChainRepeatsUnitError(pointer, repeated);
  }
  return { kind: "chain", units: chain };
}

function buildArm(raw: RawArm, studyIndex: number, armIndex: number): StudyArm {
  const prefix = `/studies/${studyIndex}/arms/${armIndex}`;
  refuseEmptyString(raw.name, `${prefix}/name`);
  const [start, end] = raw.slots;
  if (!(0n <= start && start < end && end <= BigInt(SLOT_COUNT))) {
    throw new SlotsOutOfRangeError(`${prefix}/slots`, start, end);
  }
  return {
    name: raw.name,
    slots: { start: Number(start), end: Number(end) },
    parameters: raw.parameters,
  };
}

function buildStudy(raw: RawStudy, index: number): Study {
  refuseEmptyString(raw.name, `/studies/${index}/name`);
  refuseEmptyString(raw.layer, `/studies/${index}/layer`);
  refuseEmptyString(raw.salt, `/studies/${index}/salt`);
  const fallback = buildFallback(raw.fallback, raw.unit, index);
  const armIndex = findRepeatedName(raw.arms.map((arm) => arm.name));
  if (armIndex !== undefined) {
    throw new DuplicateArmNameError(
      `/studies/${index}/arms/${armIndex}/name`,
      raw.arms[armIndex]?.name ?? "",
    );
  }
  const arms = raw.arms.map((arm, position) => buildArm(arm, index, position));
  return { name: raw.name, unit: raw.unit, layer: raw.layer, salt: raw.salt, fallback, arms };
}

/** Where an arm sits in a document, with what the overlap rules group and compare it by. */
interface PlacedArm {
  readonly studyIndex: number;
  readonly armIndex: number;
  readonly layer: string;
  readonly slots: SlotRange;
}

function compareDocumentOrder(left: PlacedArm, right: PlacedArm): number {
  return left.studyIndex - right.studyIndex || left.armIndex - right.armIndex;
}

function pointSlots(arm: PlacedArm): string {
  return `/studies/${arm.studyIndex}/arms/${arm.armIndex}/slots`;
}

function placeArms(studies: readonly Study[]): PlacedArm[] {
  return studies.flatMap((study, studyIndex) =>
    study.arms.map((arm, armIndex) => ({
      studyIndex,
      armIndex,
      layer: study.layer,
      slots: arm.slots,
    })),
  );
}

/**
 * The arm, first in document order, whose slots overlap another arm of its `group` (its study, or
 * its layer).
 *
 * One sort by group and start, then one sweep holding the arm of the group that reaches furthest
 * so far. An arm overlaps an earlier-starting one exactly when it starts before the furthest end
 * seen, so it and the held arm are marked; an arm that replaces the held one without starting
 * before its end overlaps neither it nor anything after it.
 */
function findFirstOverlap(
  arms: readonly PlacedArm[],
  group: (arm: PlacedArm) => string,
): PlacedArm | undefined {
  const ordered = [...arms].sort(
    (left, right) =>
      compareCodePoints(group(left), group(right)) || left.slots.start - right.slots.start,
  );
  let first: PlacedArm | undefined;
  let furthest: PlacedArm | undefined;
  for (const arm of ordered) {
    if (
      furthest !== undefined &&
      group(furthest) === group(arm) &&
      arm.slots.start < furthest.slots.end
    ) {
      for (const candidate of [arm, furthest]) {
        if (first === undefined || compareDocumentOrder(candidate, first) < 0) {
          first = candidate;
        }
      }
      if (arm.slots.end > furthest.slots.end) {
        furthest = arm;
      }
    } else {
      furthest = arm;
    }
  }
  return first;
}

/** The index of the first study whose `member` differs from the first study of its layer. */
function findLayerMismatch(
  studies: readonly Study[],
  member: (study: Study) => string,
): number | undefined {
  const memberByLayer = new Map<string, string>();
  for (const [index, study] of studies.entries()) {
    const value = member(study);
    const firstValue = memberByLayer.get(study.layer);
    if (firstValue === undefined) {
      memberByLayer.set(study.layer, value);
    } else if (firstValue !== value) {
      return index;
    }
  }
  return undefined;
}

function escapePointerSegment(segment: string): string {
  // `~` is escaped before `/`, so `~1` is not read back as an escaped `/`.
  return segment.replaceAll("~", "~0").replaceAll("/", "~1");
}

function findParameterInTwoLayers(studies: readonly Study[]): string | undefined {
  const layerByParameter = new Map<string, string>();
  for (const [studyIndex, study] of studies.entries()) {
    for (const [armIndex, arm] of study.arms.entries()) {
      for (const name of arm.parameters.keys()) {
        const owner = layerByParameter.get(name);
        if (owner === undefined) {
          layerByParameter.set(name, study.layer);
        } else if (owner !== study.layer) {
          return `/studies/${studyIndex}/arms/${armIndex}/parameters/${escapePointerSegment(name)}`;
        }
      }
    }
  }
  return undefined;
}

/** The layer rules, in the control plane's rule order (its rules 4, 6, 7, 8 and 9). */
function refuseBrokenLayerRules(studies: readonly Study[]): void {
  let index = findLayerMismatch(studies, (study) => study.unit);
  if (index !== undefined) {
    throw new MixedUnitsInLayerError(`/studies/${index}/unit`);
  }
  const arms = placeArms(studies);
  // The study index groups by study; it is written as text only to share the sweep's key type.
  let overlap = findFirstOverlap(arms, (arm) => String(arm.studyIndex));
  if (overlap !== undefined) {
    throw new OverlappingArmsError(pointSlots(overlap));
  }
  index = findLayerMismatch(studies, (study) => study.salt);
  if (index !== undefined) {
    throw new MixedSaltsInLayerError(`/studies/${index}/salt`);
  }
  // The arms of each study are disjoint by now, so every overlap within a layer is between arms
  // of two studies.
  overlap = findFirstOverlap(arms, (arm) => arm.layer);
  if (overlap !== undefined) {
    throw new OverlappingArmsInLayerError(pointSlots(overlap));
  }
  const pointer = findParameterInTwoLayers(studies);
  if (pointer !== undefined) {
    throw new ParameterInTwoLayersError(pointer);
  }
}
