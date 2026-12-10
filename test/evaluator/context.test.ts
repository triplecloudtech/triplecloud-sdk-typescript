// The request context: the ids of each unit and the unit a study selects.

import { describe, expect, test } from "vitest";

import {
  RequestContext,
  STUDY_UNITS,
  type Study,
  type StudyFallback,
  type StudyUnit,
} from "../../src/evaluator/index.js";

function makeStudy(unit: StudyUnit, fallback: StudyFallback): Study {
  return {
    name: "s",
    unit,
    layer: "l",
    salt: "x",
    fallback,
    arms: [{ name: "a", slots: { start: 0, end: 10 }, parameters: new Map() }],
  };
}

test("every unit maps to its field", () => {
  const context = new RequestContext({
    endUserId: "u",
    endUserOrgId: "o",
    sessionId: "s",
    traceId: "t",
    callSequence: 0,
  });

  expect(Object.fromEntries(STUDY_UNITS.map((unit) => [unit, context.unitId(unit)]))).toEqual({
    end_user: "u",
    end_user_org: "o",
    session: "s",
    trace: "t",
    llm_request: "t/0",
  });
});

describe("an llm_request is the trace and the decimal sequence, or missing", () => {
  test.each([
    ["t", 0, "t/0"],
    ["t", 2 ** 32 - 1, "t/4294967295"],
    ["t", undefined, undefined],
    [undefined, 3, undefined],
    ["", 3, undefined],
  ])("trace %s, sequence %s", (traceId, callSequence, unitId) => {
    const context = new RequestContext({ traceId, callSequence });

    expect(context.unitId("llm_request")).toBe(unitId);
  });
});

test("an empty string leaves the field missing", () => {
  const context = new RequestContext({
    endUserId: "",
    endUserOrgId: "",
    sessionId: "",
    traceId: "",
  });

  expect(STUDY_UNITS.map((unit) => context.unitId(unit))).toEqual(STUDY_UNITS.map(() => undefined));
});

describe("a call sequence outside u32 is refused", () => {
  test.each([-1, 2 ** 32, 1.5, Number.NaN])("%s", (callSequence) => {
    expect(() => new RequestContext({ traceId: "t", callSequence })).toThrow(RangeError);
  });
});

test("an id with a lone surrogate is refused", () => {
  expect(() => new RequestContext({ sessionId: "\ud800" })).toThrow(RangeError);
});

test("exclude tries only the study unit", () => {
  const context = new RequestContext({ sessionId: "s" });

  expect(context.selectUnit(makeStudy("end_user", { kind: "exclude" }))).toBeUndefined();
});

test("a chain takes the first unit present in its own order", () => {
  const context = new RequestContext({ endUserOrgId: "o", sessionId: "s" });
  const study = makeStudy("end_user", {
    kind: "chain",
    units: ["end_user", "session", "end_user_org"],
  });

  expect(context.selectUnit(study)).toEqual({ unit: "session", id: "s" });
});

test("a chain falls through an llm_request missing a part", () => {
  const context = new RequestContext({ traceId: "t" });
  const study = makeStudy("llm_request", { kind: "chain", units: ["llm_request", "trace"] });

  expect(context.selectUnit(study)).toEqual({ unit: "trace", id: "t" });
});
