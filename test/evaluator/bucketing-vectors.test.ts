// Runs `test-vectors/hash.json`, `uniformity.json` and `anti_shuffle.json`.

import { expect, test } from "vitest";

import {
  ConfigDocument,
  DocumentError,
  SLOT_COUNT,
  STUDY_UNITS,
  computeSlot,
  computeSlotDigest,
  containsSlot,
  isStudyUnit,
  type Study,
  type StudyUnit,
} from "../../src/evaluator/index.js";
import {
  CaseError,
  loadVectorFile,
  readArray,
  readContext,
  readFields,
  readNumber,
  readString,
  runCases,
} from "../vectors.js";

const HASH_VECTORS = loadVectorFile("hash.json");
const UNIFORMITY = loadVectorFile("uniformity.json");
const ANTI_SHUFFLE = loadVectorFile("anti_shuffle.json");
const LOWERCASE_HEX_DIGEST_PREFIX = /^[0-9a-f]{16}$/;

function readUnit(raw: unknown): StudyUnit {
  const name = readString(raw);
  if (!isStudyUnit(name)) {
    throw new CaseError(`unknown unit '${name}'`);
  }
  return name;
}

/**
 * A document of one study, parsed by the package, so the case's unit and fallback are checked by
 * the parser's rules.
 */
function parseStudy(unit: StudyUnit, fallback: unknown, arms: unknown[]): Study {
  const document = {
    parameters: {},
    studies: [{ name: "study", unit, layer: "layer", salt: "salt", fallback, arms }],
  };
  try {
    const [study] = ConfigDocument.parse(
      new TextEncoder().encode(JSON.stringify(document)),
    ).studies;
    if (study === undefined) {
      throw new CaseError("the document lost its study");
    }
    return study;
  } catch (error) {
    if (error instanceof DocumentError) {
      throw new CaseError(`the study was refused: ${error.message}`);
    }
    throw error;
  }
}

function checkSlotCase(raw: unknown): void {
  const fields = readFields(raw, [
    "name",
    "salt",
    "workspace_id",
    "unit",
    "unit_id",
    "digest_prefix_hex",
    "slot",
  ]);
  const expectedPrefix = readString(fields.digest_prefix_hex);
  if (!LOWERCASE_HEX_DIGEST_PREFIX.test(expectedPrefix)) {
    throw new CaseError("digest_prefix_hex is not 16 lowercase hexadecimal digits");
  }
  const inputs = [
    readString(fields.salt),
    readString(fields.workspace_id),
    readUnit(fields.unit),
    readString(fields.unit_id),
  ] as const;
  const digestPrefixHex = Buffer.from(computeSlotDigest(...inputs).subarray(0, 8)).toString("hex");
  const slot = computeSlot(...inputs);
  if (digestPrefixHex !== expectedPrefix || slot !== fields.slot) {
    throw new CaseError(
      `expected (${expectedPrefix}, ${String(fields.slot)}), got (${digestPrefixHex}, ${slot})`,
    );
  }
}

function checkUnitCase(raw: unknown): void {
  const fields = readFields(raw, ["name", "context", "unit", "fallback", "expect"]);
  const study = parseStudy(readUnit(fields.unit), fields.fallback, [
    { name: "all", slots: [0, SLOT_COUNT], parameters: {} },
  ]);
  const selected = readContext(fields.context).selectUnit(study);
  const actual = selected === undefined ? "missing" : { unit: selected.unit, unit_id: selected.id };
  if (JSON.stringify(actual) !== JSON.stringify(fields.expect)) {
    throw new CaseError(`expected ${JSON.stringify(fields.expect)}, got ${JSON.stringify(actual)}`);
  }
}

test("hash slot cases match the vectors", () => {
  runCases("slot cases", HASH_VECTORS.slot_cases, checkSlotCase);
});

test("hash unit cases match the vectors", () => {
  runCases("unit cases", HASH_VECTORS.unit_cases, checkUnitCase);
});

function renderIds(idTemplate: string, idCount: number): string[] {
  if (idTemplate.split("{index}").length !== 2) {
    throw new CaseError(`the template '${idTemplate}' does not hold one {index}`);
  }
  return Array.from({ length: idCount }, (_, index) =>
    idTemplate.replace("{index}", String(index)),
  );
}

function checkUniformityUnit(raw: unknown): void {
  const entry = readFields(raw, ["unit", "id_template", "sum_squared_deviation"]);
  const unit = readUnit(entry.unit);
  const idCount = readNumber(UNIFORMITY.id_count);
  const slotCount = readNumber(UNIFORMITY.slot_count);
  const observedBySlot = new Array<number>(slotCount).fill(0);
  for (const unitId of renderIds(readString(entry.id_template), idCount)) {
    const slot = computeSlot(
      readString(UNIFORMITY.salt),
      readString(UNIFORMITY.workspace_id),
      unit,
      unitId,
    );
    observedBySlot[slot] = (observedBySlot[slot] ?? 0) + 1;
  }
  // id_count is a multiple of slot_count, so the expected count and the deviations are integers.
  const expected = idCount / slotCount;
  const sumSquaredDeviation = observedBySlot.reduce(
    (sum, observed) => sum + (observed - expected) ** 2,
    0,
  );
  const chiSquare = sumSquaredDeviation / expected;
  if (sumSquaredDeviation !== entry.sum_squared_deviation) {
    throw new CaseError(
      `sum_squared_deviation: expected ${String(entry.sum_squared_deviation)}, got ` +
        `${sumSquaredDeviation}`,
    );
  }
  if (chiSquare > readNumber(UNIFORMITY.max_chi_square)) {
    throw new CaseError(`chi-square ${chiSquare} is above ${String(UNIFORMITY.max_chi_square)}`);
  }
}

// Hashes id_count ids for each unit, which takes seconds on a shared CI runner.
const UNIFORMITY_TIMEOUT_MS = 30_000;

test("uniformity matches the vectors", { timeout: UNIFORMITY_TIMEOUT_MS }, () => {
  expect(UNIFORMITY.slot_count).toBe(SLOT_COUNT);
  expect(readNumber(UNIFORMITY.id_count) % SLOT_COUNT).toBe(0);
  const units = readArray(UNIFORMITY.units).map(
    (entry) => readFields(entry, ["unit"], ["id_template", "sum_squared_deviation"]).unit,
  );
  expect(new Set(units)).toEqual(new Set(STUDY_UNITS));
  runCases("uniformity units", UNIFORMITY.units, checkUniformityUnit);
});

/**
 * The study of one step, built by the package's own parser: treatment `[treatment_start,
 * treatment_start + width)` and control `[control_start, control_start + width)`.
 */
function parseStepStudy(width: number): Study {
  const arms = (
    [
      ["treatment", readNumber(ANTI_SHUFFLE.treatment_start)],
      ["control", readNumber(ANTI_SHUFFLE.control_start)],
    ] as const
  ).map(([name, start]) => ({ name, slots: [start, start + width], parameters: {} }));
  return parseStudy(readUnit(ANTI_SHUFFLE.unit), { exclude: true }, arms);
}

test("anti-shuffle matches the vectors", () => {
  const unit = readUnit(ANTI_SHUFFLE.unit);
  const ids = renderIds(readString(ANTI_SHUFFLE.id_template), readNumber(ANTI_SHUFFLE.id_count));
  const slots = ids.map((id) =>
    computeSlot(readString(ANTI_SHUFFLE.salt), readString(ANTI_SHUFFLE.workspace_id), unit, id),
  );
  const steps = readArray(ANTI_SHUFFLE.steps);
  expect(steps.length, "no steps").toBeGreaterThan(0);
  const failures: string[] = [];
  let previousArms: (string | undefined)[] | undefined;
  for (const rawStep of steps) {
    const step = readFields(rawStep, ["width", "treatment_count", "control_count"]);
    const width = readNumber(step.width);
    let study: Study;
    try {
      study = parseStepStudy(width);
    } catch (error) {
      if (!(error instanceof CaseError)) {
        throw error;
      }
      failures.push(`width ${width}: ${error.message}`);
      continue;
    }
    const arms = slots.map((slot) => study.arms.find((arm) => containsSlot(arm.slots, slot))?.name);
    const counts = [
      arms.filter((arm) => arm === "treatment").length,
      arms.filter((arm) => arm === "control").length,
    ];
    if (counts[0] !== step.treatment_count || counts[1] !== step.control_count) {
      failures.push(
        `width ${width}: expected counts (${String(step.treatment_count)}, ` +
          `${String(step.control_count)}), got (${counts.join(", ")})`,
      );
    }
    if (previousArms !== undefined) {
      const before = previousArms;
      const moved = arms.filter(
        (after, index) => before[index] !== undefined && before[index] !== after,
      ).length;
      if (moved > 0) {
        failures.push(`width ${width}: ${moved} ids left or changed their arm`);
      }
    }
    previousArms = arms;
  }
  expect(failures).toEqual([]);
});
