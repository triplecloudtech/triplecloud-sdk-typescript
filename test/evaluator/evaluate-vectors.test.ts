// Runs `test-vectors/evaluate/studies.json` and `test-vectors/evaluate/tickets.json`.

import { test } from "vitest";

import {
  Snapshot,
  SnapshotError,
  TicketKey,
  type ConfigDecision,
  type Decision,
  type EvaluatedConfig,
  type StudyDecision,
  type TicketInput,
} from "../../src/evaluator/index.js";
import {
  CaseError,
  bundlePayload,
  checkParameters,
  exactlyOne,
  loadVectorFile,
  raiseProblems,
  readArray,
  readContext,
  readFields,
  readString,
  runCases,
  type JsonObject,
} from "../vectors.js";

const STUDIES = loadVectorFile("evaluate/studies.json");
const TICKETS = loadVectorFile("evaluate/tickets.json");

function checkStudy(raw: unknown, actual: StudyDecision): string[] {
  const expected = readFields(raw, ["study", "layer", "unit", "arm", "reason"]);
  const found = {
    study: actual.study.name,
    layer: actual.study.layer,
    unit: actual.unit ?? null,
    arm: actual.arm?.name ?? null,
    reason: actual.reason,
  };
  const isSame = Object.entries(found).every(([key, value]) => expected[key] === value);
  return isSame
    ? []
    : [`study: expected ${JSON.stringify(expected)}, got ${JSON.stringify(found)}`];
}

function checkEvaluated(expected: JsonObject, evaluated: EvaluatedConfig): string[] {
  const problems: string[] = [];
  if (evaluated.versionId !== expected.version_id) {
    problems.push(`version_id: got '${evaluated.versionId}'`);
  }
  if (evaluated.isPinned !== expected.is_pinned) {
    problems.push(`is_pinned: got ${evaluated.isPinned}`);
  }
  problems.push(
    ...checkParameters(
      "overrides",
      expected.overrides,
      "override_text",
      expected.override_text,
      evaluated.overrides,
    ),
  );
  const expectedStudies = readArray(expected.studies);
  if (expectedStudies.length !== evaluated.studies.length) {
    problems.push(`studies: expected ${expectedStudies.length}, got ${evaluated.studies.length}`);
  } else {
    evaluated.studies.forEach((actual, index) => {
      problems.push(...checkStudy(expectedStudies[index], actual));
    });
  }
  return problems;
}

function checkConfig(raw: unknown, decision: ConfigDecision): string[] {
  const outcome = readFields(
    raw,
    ["name", "outcome"],
    ["version_id", "is_pinned", "overrides", "studies", "override_text"],
  ).outcome;
  const problems: string[] = [];
  let expected: JsonObject;
  if (outcome === "not_in_bundle") {
    expected = readFields(raw, ["name", "outcome"]);
    if (decision.outcome.kind !== "not_in_bundle") {
      problems.push(`expected not_in_bundle, got ${decision.outcome.kind}`);
    }
  } else if (outcome === "invalid_document") {
    expected = readFields(raw, ["name", "outcome", "version_id", "is_pinned"]);
    if (decision.outcome.kind !== "invalid_document") {
      problems.push(`expected invalid_document, got ${decision.outcome.kind}`);
    } else if (
      decision.outcome.versionId !== expected.version_id ||
      decision.outcome.isPinned !== expected.is_pinned
    ) {
      problems.push(
        `expected ${JSON.stringify(expected)}, got ${decision.outcome.versionId} ` +
          `${decision.outcome.isPinned}`,
      );
    }
  } else if (outcome === "evaluated") {
    expected = readFields(
      raw,
      ["name", "outcome", "version_id", "is_pinned", "overrides", "studies"],
      ["override_text"],
    );
    if (decision.outcome.kind !== "evaluated") {
      problems.push(`expected evaluated, got ${decision.outcome.kind}`);
    } else {
      problems.push(...checkEvaluated(expected, decision.outcome));
    }
  } else {
    throw new CaseError(`unknown outcome ${String(outcome)}`);
  }
  if (decision.name !== expected.name) {
    problems.push(`name: expected '${String(expected.name)}', got '${decision.name}'`);
  }
  return problems.map((problem) => `${String(expected.name)}: ${problem}`);
}

function checkConfigs(rawExpected: unknown, decision: Decision): string[] {
  const expected = readArray(rawExpected);
  if (expected.length !== decision.configs.length) {
    return [`expected ${expected.length} configs, got ${decision.configs.length}`];
  }
  return decision.configs.flatMap((config, index) => checkConfig(expected[index], config));
}

function evaluateCase(
  bundles: unknown,
  fields: JsonObject,
  ticket: TicketInput | undefined,
): Decision {
  let snapshot: Snapshot;
  try {
    snapshot = Snapshot.fromPayload(bundlePayload(bundles, fields.bundle));
  } catch (error) {
    if (error instanceof SnapshotError) {
      throw new CaseError(`the bundle was refused: ${error.message}`);
    }
    throw error;
  }
  const configNames = readArray(fields.configs).map(readString);
  return snapshot.evaluate(configNames, readContext(fields.context), ticket);
}

function checkStudiesCase(raw: unknown): void {
  const fields = readFields(raw, ["name", "bundle", "configs", "context", "expect"]);
  const decision = evaluateCase(STUDIES.bundles, fields, undefined);
  const problems = checkConfigs(fields.expect, decision);
  if (decision.ticket !== undefined || decision.isTicketRejected) {
    problems.push("an evaluation without a ticket input issued or rejected a ticket");
  }
  raiseProblems(problems);
}

test("studies cases match the vectors", () => {
  runCases("evaluate cases", STUDIES.cases, checkStudiesCase);
});

test("ticket cases match the vectors", () => {
  const key = new TicketKey(Buffer.from(readString(TICKETS.ticket_key_hex), "hex"));
  const issuedByCase = new Map<string, string | null>();

  function checkTicketCase(raw: unknown): void {
    const fields = readFields(
      raw,
      ["name", "bundle", "configs", "context", "expect"],
      ["ticket", "ticket_from"],
    );
    const expected = readFields(fields.expect, ["configs", "ticket", "is_ticket_rejected"]);
    const expectedTicket = expected.ticket === null ? null : readString(expected.ticket);
    issuedByCase.set(readString(fields.name), expectedTicket);
    const source = exactlyOne(fields, "ticket", "ticket_from");
    let held: string | undefined;
    if (source?.[0] === "ticket") {
      held = readString(source[1]);
    } else if (source !== undefined) {
      held = issuedByCase.get(readString(source[1])) ?? undefined;
      if (held === undefined) {
        throw new CaseError(
          `ticket_from '${String(source[1])}' names no earlier case that expects a ticket`,
        );
      }
    }
    const decision = evaluateCase(TICKETS.bundles, fields, { key, ticket: held });
    const problems = checkConfigs(expected.configs, decision);
    if ((decision.ticket ?? null) !== expectedTicket) {
      problems.push(`ticket: expected ${String(expectedTicket)}, got ${String(decision.ticket)}`);
    }
    if (decision.isTicketRejected !== expected.is_ticket_rejected) {
      problems.push(`is_ticket_rejected: got ${decision.isTicketRejected}`);
    }
    raiseProblems(problems);
  }

  runCases("ticket cases", TICKETS.cases, checkTicketCase);
});
