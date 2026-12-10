// The document parser: its JSON grammar, each rule and the pointer it names.

import { describe, expect, test } from "vitest";

import {
  ChainRepeatsUnitError,
  ChainTooShortError,
  ChainWrongHeadError,
  ConfigDocument,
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
} from "../../src/evaluator/index.js";

type JsonFields = Record<string, unknown>;

function arm(name: string, start: number, end: number, parameters: JsonFields = {}): JsonFields {
  return { name, slots: [start, end], parameters };
}

function study(name = "s", fields: JsonFields = {}): JsonFields {
  return {
    name,
    unit: "end_user",
    layer: "l",
    salt: "x",
    fallback: { exclude: true },
    arms: [arm("a", 0, 10)],
    ...fields,
  };
}

function encode(studies: JsonFields[], parameters: JsonFields = {}): Uint8Array {
  return encodeText(JSON.stringify({ parameters, studies }));
}

function encodeText(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function catchPointed(document: Uint8Array): PointedDocumentError {
  try {
    ConfigDocument.parse(document);
  } catch (error) {
    if (error instanceof PointedDocumentError) {
      return error;
    }
    throw error;
  }
  throw new Error("the document was accepted");
}

test("a valid document keeps its parameters and studies", () => {
  const document = ConfigDocument.parse(
    encode(
      [
        study("planner", {
          unit: "session",
          fallback: { chain: ["session", "end_user"] },
          arms: [arm("control", 0, 5000), arm("treatment", 5000, 10000, { model: "o5" })],
        }),
      ],
      { model: "gpt-5", b: 1 },
    ),
  );

  expect([...document.parameters]).toEqual([
    ["b", "1"],
    ["model", '"gpt-5"'],
  ]);
  expect(document.studies).toHaveLength(1);
  const [parsed] = document.studies;
  expect(parsed).toMatchObject({ name: "planner", unit: "session", layer: "l", salt: "x" });
  expect(parsed?.fallback).toEqual({ kind: "chain", units: ["session", "end_user"] });
  expect(
    parsed?.arms.map((parsedArm) => [parsedArm.name, parsedArm.slots, [...parsedArm.parameters]]),
  ).toEqual([
    ["control", { start: 0, end: 5000 }, []],
    ["treatment", { start: 5000, end: 10000 }, [["model", '"o5"']]],
  ]);
});

test("an exclude fallback is kept", () => {
  const document = ConfigDocument.parse(encode([study()]));

  expect(document.studies[0]?.fallback).toEqual({ kind: "exclude" });
});

test("parameter values keep their JSON text", () => {
  const text =
    '{ "parameters" : { "big" : 123456789012345678901234567890 ,' +
    ' "fine": 0.10000000000000000001, "nested": {"a": [1, 2.50, "\\u00e9"]},' +
    ' "lone": "\\ud800" }, "studies": [] }';

  const { parameters } = ConfigDocument.parse(encodeText(text));

  expect(Object.fromEntries(parameters)).toEqual({
    big: "123456789012345678901234567890",
    fine: "0.10000000000000000001",
    lone: '"\\ud800"',
    nested: '{"a": [1, 2.50, "\\u00e9"]}',
  });
});

test("a repeated parameter keeps its last value", () => {
  const { parameters } = ConfigDocument.parse(
    encodeText('{"parameters": {"a": 1, "a": 2}, "studies": []}'),
  );

  expect(Object.fromEntries(parameters)).toEqual({ a: "2" });
});

// UTF-16 order would put U+10000 (a surrogate pair) before U+E000; UTF-8 byte order does not.
test("parameters are ordered by code point, as UTF-8 bytes order them", () => {
  const { parameters } = ConfigDocument.parse(encode([], { "\u{10000}": 1, "": 2, b: 3, a: 4 }));

  expect([...parameters.keys()]).toEqual(["a", "b", "", "\u{10000}"]);
});

test("nesting deeper than a call stack holds is read", () => {
  const depth = 100_000;
  const value = "[".repeat(depth) + "]".repeat(depth);

  const { parameters } = ConfigDocument.parse(
    encodeText(`{"parameters": {"deep": ${value}}, "studies": []}`),
  );

  expect(parameters.get("deep")).toBe(value);
});

describe("refuses text that is not a JSON document", () => {
  const utf16 = Buffer.from('﻿{"parameters": {}, "studies": []}', "utf16le");
  test.each([
    ["empty", encodeText("")],
    ["not json", encodeText("not json")],
    ["an array", encodeText("[]")],
    ["no studies", encodeText('{"parameters": {}}')],
    ["no parameters", encodeText('{"studies": []}')],
    ["an extra key", encodeText('{"parameters": {}, "studies": [], "extra": 1}')],
    ["a repeated key", encodeText('{"parameters": {}, "studies": [], "studies": []}')],
    ["null parameters", encodeText('{"parameters": null, "studies": []}')],
    ["a trailing comma", encodeText('{"parameters": {}, "studies": [],}')],
    ["a trailing comma in parameters", encodeText('{"parameters": {"a": 1,}, "studies": []}')],
    ["a trailing comma in an array", encodeText('{"parameters": {"a": [1,]}, "studies": []}')],
    ["NaN", encodeText('{"parameters": {"a": NaN}, "studies": []}')],
    ["Infinity", encodeText('{"parameters": {"a": Infinity}, "studies": []}')],
    ["a leading zero", encodeText('{"parameters": {"a": 01}, "studies": []}')],
    ["a bare fraction", encodeText('{"parameters": {"a": 1.}, "studies": []}')],
    ["a bad escape", encodeText('{"parameters": {"a": "\\x"}, "studies": []}')],
    ["a short unicode escape", encodeText('{"parameters": {"a": "\\u12"}, "studies": []}')],
    ["an unclosed string", encodeText('{"parameters": {"a": "x}, "studies": []}')],
    ["an unclosed array", encodeText('{"parameters": {"a": [1}, "studies": []}')],
    ["a nested key without a colon", encodeText('{"parameters": {"a": {"b" 1}}, "studies": []}')],
    ["a nested non-string key", encodeText('{"parameters": {"a": {1: 1}}, "studies": []}')],
    ["text after the document", encodeText('{"parameters": {}, "studies": []} x')],
    ["a byte order mark", encodeText('﻿{"parameters": {}, "studies": []}')],
    [
      "bytes that are not UTF-8",
      Uint8Array.of(
        ...encodeText('{"parameters": {"'),
        0xff,
        ...encodeText('": 1}, "studies": []}'),
      ),
    ],
    ["a control character", encodeText('{"parameters": {"a": "\u0001"}, "studies": []}')],
    ["a lone surrogate in a key", encodeText('{"parameters": {"\\ud800": 1}, "studies": []}')],
    ["UTF-16", Uint8Array.from(utf16)],
  ])("%s", (_, text) => {
    expect(() => ConfigDocument.parse(text)).toThrow(DocumentShapeError);
  });
});

describe("refuses a study that is not the M1 shape", () => {
  test.each([
    ["an extra key", { extra: 1 }],
    ["an unknown unit", { unit: "user" }],
    ["a null name", { name: null }],
    ["an empty fallback", { fallback: {} }],
    ["a fallback of two keys", { fallback: { exclude: true, chain: ["end_user", "session"] } }],
    ["a fallback with a null chain", { fallback: { exclude: true, chain: null } }],
    ["a numeric exclude", { fallback: { exclude: 1 } }],
    ["an unknown fallback", { fallback: { other: true } }],
    ["a chain with an unknown unit", { fallback: { chain: ["end_user", "user"] } }],
    ["an arm without parameters", { arms: [{ name: "a", slots: [0, 10] }] }],
    ["an arm with an extra key", { arms: [{ name: "a", slots: [0, 10], parameters: {}, x: 1 }] }],
    ["one slot bound", { arms: [{ name: "a", slots: [0], parameters: {} }] }],
    ["three slot bounds", { arms: [{ name: "a", slots: [0, 10, 20], parameters: {} }] }],
    ["a boolean slot bound", { arms: [{ name: "a", slots: [false, 10], parameters: {} }] }],
  ])("%s", (_, changes) => {
    expect(() => ConfigDocument.parse(encode([{ ...study(), ...changes }]))).toThrow(
      DocumentShapeError,
    );
  });

  // JSON.stringify writes 10.0 as 10, so these bounds are written as text.
  test.each([
    ["a fractional bound", "10.0"],
    ["an exponent bound", "1e3"],
    ["a bound past 64 bits", "9223372036854775808"],
  ])("%s", (_, bound) => {
    const text = JSON.stringify({ parameters: {}, studies: [study()] }).replace(
      "[0,10]",
      `[0,${bound}]`,
    );

    expect(() => ConfigDocument.parse(encodeText(text))).toThrow(DocumentShapeError);
  });
});

test("a bound at the edge of 64 bits is read, then refused as out of range", () => {
  const text = JSON.stringify({ parameters: {}, studies: [study()] }).replace(
    "[0,10]",
    "[-9223372036854775808,9223372036854775807]",
  );

  expect(() => ConfigDocument.parse(encodeText(text))).toThrow(SlotsOutOfRangeError);
});

describe("a rule refusal names the pointer of the offending part", () => {
  test.each([
    [[study("s", { fallback: { exclude: false } })], FallbackFormError, "/studies/0/fallback"],
    [[study("s", { fallback: { chain: [] } })], ChainTooShortError, "/studies/0/fallback"],
    [
      [study("s", { fallback: { chain: ["end_user"] } })],
      ChainTooShortError,
      "/studies/0/fallback",
    ],
    [
      [study("s", { fallback: { chain: ["session", "end_user"] } })],
      ChainWrongHeadError,
      "/studies/0/fallback",
    ],
    [
      [study("s", { fallback: { chain: ["end_user", "session", "session"] } })],
      ChainRepeatsUnitError,
      "/studies/0/fallback",
    ],
    [[study("s", { arms: [arm("a", 5, 5)] })], SlotsOutOfRangeError, "/studies/0/arms/0/slots"],
    [[study("s", { arms: [arm("a", 6, 5)] })], SlotsOutOfRangeError, "/studies/0/arms/0/slots"],
    [[study("s", { arms: [arm("a", -1, 5)] })], SlotsOutOfRangeError, "/studies/0/arms/0/slots"],
    [
      [study("s", { arms: [arm("a", 0, 10_001)] })],
      SlotsOutOfRangeError,
      "/studies/0/arms/0/slots",
    ],
    [[study("")], EmptyStringError, "/studies/0/name"],
    [[study("s", { layer: "" })], EmptyStringError, "/studies/0/layer"],
    [[study("s", { salt: "" })], EmptyStringError, "/studies/0/salt"],
    [[study("s", { arms: [arm("", 0, 5)] })], EmptyStringError, "/studies/0/arms/0/name"],
    [
      [study("s", { layer: "l1" }), study("t", { layer: "l2" }), study("t", { layer: "l3" })],
      DuplicateStudyNameError,
      "/studies/2/name",
    ],
    [
      [study("s", { arms: [arm("a", 0, 5), arm("b", 5, 6), arm("a", 6, 7)] })],
      DuplicateArmNameError,
      "/studies/0/arms/2/name",
    ],
  ] as const)("%#", (studies, errorType, pointer) => {
    const error = catchPointed(encode([...studies]));

    expect(error).toBeInstanceOf(errorType);
    expect(error.pointer).toBe(pointer);
  });
});

test("slots at the bounds are accepted", () => {
  const document = ConfigDocument.parse(
    encode([study("s", { arms: [arm("a", 0, 1), arm("b", 9999, 10_000)] })]),
  );

  expect(document.studies[0]?.arms.map((parsedArm) => parsedArm.slots)).toEqual([
    { start: 0, end: 1 },
    { start: 9999, end: 10_000 },
  ]);
});

describe("a layer rule refusal names the first offender in rule order", () => {
  test.each([
    [
      "mixed units",
      [study("a"), study("b", { unit: "session", arms: [arm("a", 10, 20)] })],
      MixedUnitsInLayerError,
      "/studies/1/unit",
    ],
    [
      "overlapping arms, the first in document order named",
      [study("s", { arms: [arm("a", 0, 10), arm("b", 20, 30), arm("c", 25, 26), arm("d", 5, 6)] })],
      OverlappingArmsError,
      "/studies/0/arms/0/slots",
    ],
    [
      "overlapping arms past the first",
      [study("s", { arms: [arm("a", 0, 10), arm("b", 20, 30), arm("c", 29, 31)] })],
      OverlappingArmsError,
      "/studies/0/arms/1/slots",
    ],
    [
      "mixed salts",
      [study("a"), study("b", { salt: "y", arms: [arm("a", 10, 20)] })],
      MixedSaltsInLayerError,
      "/studies/1/salt",
    ],
    [
      "overlapping arms of two studies",
      [
        study("a", { arms: [arm("a", 0, 10)] }),
        study("b", { arms: [arm("a", 20, 30)] }),
        study("c", { arms: [arm("a", 25, 40)] }),
      ],
      OverlappingArmsInLayerError,
      "/studies/1/arms/0/slots",
    ],
    [
      "a parameter in two layers",
      [
        study("a", { arms: [arm("a", 0, 10, { model: "x" })] }),
        study("b", { layer: "m", arms: [arm("a", 0, 10, { "a/b~c": 1, model: "y" })] }),
      ],
      ParameterInTwoLayersError,
      "/studies/1/arms/0/parameters/model",
    ],
    [
      "a parameter in two layers, its pointer escaped",
      [
        study("a", { arms: [arm("a", 0, 10, { "a/b~c": 1 })] }),
        study("b", { layer: "m", arms: [arm("a", 0, 10, { "a/b~c": 2 })] }),
      ],
      ParameterInTwoLayersError,
      "/studies/1/arms/0/parameters/a~1b~0c",
    ],
    [
      "units, overlaps and salts all broken: the unit rule comes first",
      [
        study("a", { arms: [arm("a", 0, 10), arm("b", 5, 15)] }),
        study("b", { unit: "session", salt: "y", arms: [arm("a", 0, 10)] }),
      ],
      MixedUnitsInLayerError,
      "/studies/1/unit",
    ],
    [
      "overlapping arms of one study come before mixed salts",
      [
        study("a", { arms: [arm("a", 0, 10), arm("b", 5, 15)] }),
        study("b", { salt: "y", arms: [arm("a", 20, 30)] }),
      ],
      OverlappingArmsError,
      "/studies/0/arms/0/slots",
    ],
  ] as const)("%s", (_, studies, errorType, pointer) => {
    const error = catchPointed(encode([...studies]));

    expect(error).toBeInstanceOf(errorType);
    expect(error.pointer).toBe(pointer);
  });
});

test("accepts layouts the layer rules allow", () => {
  const document = ConfigDocument.parse(
    encode(
      [
        study("a", { arms: [arm("a", 0, 10, { model: "x" }), arm("b", 10, 20, { model: "y" })] }),
        study("b", { arms: [arm("a", 20, 30, { model: "z" })] }),
        study("c", {
          unit: "session",
          layer: "m",
          salt: "y",
          arms: [arm("a", 0, 10, { tone: "t" })],
        }),
      ],
      { model: "base", tone: "base" },
    ),
  );

  expect(document.studies.map((parsed) => parsed.name)).toEqual(["a", "b", "c"]);
});
