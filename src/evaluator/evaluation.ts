/**
 * The decision for one request: per config named, the version served, the parameter overrides
 * and, per study, the unit hashed, the arm and why; and the session ticket the session holds next.
 *
 * The layer rules `ConfigDocument.parse` enforces make the order in which assigned arms are laid
 * over the defaults irrelevant: no parameter is overridden from two layers, and a layer holds at
 * most one assigned arm.
 */

import { computeSlot } from "./bucketing.js";
import type { RequestContext } from "./context.js";
import {
  containsSlot,
  isFrozenForSession,
  sortByName,
  type Study,
  type StudyArm,
  type StudyUnit,
} from "./document.js";
import type {
  InvalidConfig,
  NotInBundle,
  Resolution,
  ResolvedConfig,
  Snapshot,
} from "./snapshot.js";
import {
  SessionTicket,
  TicketError,
  type TicketEntry,
  type TicketInput,
  type TicketKey,
} from "./ticket.js";

/**
 * Why a request is, or is not, in an arm of a study, by its name in a decision and in the test
 * vectors:
 *
 * - `assigned`: the unit's slot lies in an arm, and the request is in it.
 * - `no_arm`: the unit's slot lies in no arm. The layer stays free for a later study.
 * - `unit_missing`: the request has no unit the study can use, so nothing was hashed. The layer
 *   stays free.
 * - `layer_taken`: the study's layer is taken, so the study is not evaluated. A layer is taken in
 *   two ways: a study earlier in the same config answer took it, being `assigned`, `from_ticket`
 *   with an arm, or `arm_gone`; or, for a study the session ticket does not hold, the ticket holds
 *   an arm in another study of the layer in this document, before or after it, whether the
 *   document still has that arm or not. Nothing is hashed, whatever the slot would have been, and
 *   a ticket entry the study has stays as it was. A frozen study first evaluated so is recorded in
 *   the ticket with no unit and no arm.
 * - `from_ticket`: the session ticket holds the study: the request keeps the unit and the arm it
 *   recorded, with the arm's parameters as the document now states them, or no arm when it
 *   recorded none. An arm kept so takes the layer as an assigned arm does.
 * - `arm_gone`: the session ticket holds an arm the study no longer has: the study gives the
 *   request nothing, and the ticket keeps the entry as it was. The study still takes its layer.
 */
export type AssignmentReason =
  "assigned" | "no_arm" | "unit_missing" | "layer_taken" | "from_ticket" | "arm_gone";

/** How one study of a config treated the request. */
export interface StudyDecision {
  readonly study: Study;
  /**
   * The unit hashed: the study's own, or a later unit of its fallback chain; for a study the
   * session ticket holds, the unit it recorded. `undefined` when nothing was hashed.
   */
  readonly unit: StudyUnit | undefined;
  /**
   * The arm the request is in, whose parameters are in the overrides; `undefined` for every
   * reason but `assigned` and `from_ticket`.
   */
  readonly arm: StudyArm | undefined;
  readonly reason: AssignmentReason;
}

/**
 * Whether `decision` takes its study's layer for the later studies of its config answer: it holds
 * an arm, or the session ticket holds an arm for it that the study no longer has.
 */
export function takesLayer(decision: StudyDecision): boolean {
  switch (decision.reason) {
    case "assigned":
    case "from_ticket":
      return decision.arm !== undefined;
    case "arm_gone":
      return true;
    case "no_arm":
    case "unit_missing":
    case "layer_taken":
      return false;
  }
}

/**
 * Whether some arm of `decision`'s study overrides `parameter`, whatever arm the request is in:
 * what reading tells a request in the study from one outside it.
 */
export function isStudyParameter(decision: StudyDecision, parameter: string): boolean {
  return decision.study.arms.some((arm) => arm.parameters.has(parameter));
}

/** A config document evaluated for one request. */
export interface EvaluatedConfig {
  readonly kind: "evaluated";
  /** The id of the version served: the live version, or the pinned one. */
  readonly versionId: string;
  /** Whether the version was served because the request's end user org is pinned to it. */
  readonly isPinned: boolean;
  /**
   * The parameters the request is served: the document's `parameters` with the parameters of
   * every assigned arm laid over them, each value as the JSON text it was written with, in name
   * order.
   */
  readonly overrides: ReadonlyMap<string, string>;
  /** One decision per study of the document, in document order. */
  readonly studies: readonly StudyDecision[];
}

/** What a request is served for one config. */
export type ConfigOutcome = NotInBundle | InvalidConfig | EvaluatedConfig;

/** The decision for one config name of a request. */
export interface ConfigDecision {
  /** The config name as the request gave it. */
  readonly name: string;
  readonly outcome: ConfigOutcome;
}

/** What one request is served from the configs it named, in the order it named them. */
export interface Decision {
  /**
   * One decision per name requested, in request order; a name requested twice is answered twice.
   */
  readonly configs: readonly ConfigDecision[];
  /**
   * The session ticket for the session to hold from now on: every entry of the ticket it held,
   * plus the frozen studies first evaluated in this call. `undefined` without a ticket input, for
   * a context without a session id, and when the session has met no frozen study.
   */
  readonly ticket: string | undefined;
  /**
   * Whether the ticket given was ignored: it does not verify with the key, it is bound to another
   * workspace, environment or session, or the context has no session id. Every study was then
   * evaluated as for a session that holds no ticket.
   */
  readonly isTicketRejected: boolean;
}

interface TakenLayers {
  /** Layers where the session ticket holds an arm in a study of the document. */
  readonly heldByTicket: ReadonlySet<string>;
  /** Layers an earlier study of this answer took: see `takesLayer`. */
  readonly taken: Set<string>;
}

/** What `ticket` holds for `study` of `configName`; only a frozen study is read from it. */
function findTicketEntry(
  ticket: SessionTicket | undefined,
  configName: string,
  study: Study,
): TicketEntry | undefined {
  if (ticket === undefined || !isFrozenForSession(study.unit)) {
    return undefined;
  }
  return ticket.entry(configName, study.name);
}

function decideFromTicketEntry(study: Study, entry: TicketEntry): StudyDecision {
  if (entry.arm === undefined) {
    return { study, unit: entry.unit, arm: undefined, reason: "from_ticket" };
  }
  const arm = study.arms.find((candidate) => candidate.name === entry.arm);
  return { study, unit: entry.unit, arm, reason: arm === undefined ? "arm_gone" : "from_ticket" };
}

function decideStudy(
  study: Study,
  workspaceId: string,
  context: RequestContext,
  layers: TakenLayers,
  ticketEntry: TicketEntry | undefined,
): StudyDecision {
  if (layers.taken.has(study.layer)) {
    return { study, unit: undefined, arm: undefined, reason: "layer_taken" };
  }
  if (ticketEntry !== undefined) {
    return decideFromTicketEntry(study, ticketEntry);
  }
  if (layers.heldByTicket.has(study.layer)) {
    return { study, unit: undefined, arm: undefined, reason: "layer_taken" };
  }
  const selected = context.selectUnit(study);
  if (selected === undefined) {
    return { study, unit: undefined, arm: undefined, reason: "unit_missing" };
  }
  const slot = computeSlot(study.salt, workspaceId, selected.unit, selected.id);
  const arm = study.arms.find((candidate) => containsSlot(candidate.slots, slot));
  return { study, unit: selected.unit, arm, reason: arm === undefined ? "no_arm" : "assigned" };
}

function evaluateResolved(
  resolved: ResolvedConfig,
  configName: string,
  workspaceId: string,
  context: RequestContext,
  ticket: SessionTicket | undefined,
): EvaluatedConfig {
  const { document } = resolved;
  const overrides = new Map(document.parameters);
  // A pass of its own: the study whose arm the ticket holds may come after a study of its layer
  // that it keeps out.
  const heldByTicket = new Set(
    document.studies
      .filter((study) => findTicketEntry(ticket, configName, study)?.arm !== undefined)
      .map((study) => study.layer),
  );
  const layers: TakenLayers = { heldByTicket, taken: new Set() };
  const studies = document.studies.map((study) => {
    const entry = findTicketEntry(ticket, configName, study);
    const decision = decideStudy(study, workspaceId, context, layers, entry);
    if (takesLayer(decision)) {
      layers.taken.add(study.layer);
    }
    for (const [name, value] of decision.arm?.parameters ?? []) {
      overrides.set(name, value);
    }
    return decision;
  });
  return {
    kind: "evaluated",
    versionId: resolved.versionId,
    isPinned: resolved.isPinned,
    overrides: sortByName(overrides),
    studies,
  };
}

function decideConfig(
  name: string,
  resolution: Resolution,
  workspaceId: string,
  context: RequestContext,
  ticket: SessionTicket | undefined,
): ConfigDecision {
  if (resolution.kind === "resolved") {
    return { name, outcome: evaluateResolved(resolution, name, workspaceId, context, ticket) };
  }
  return { name, outcome: resolution };
}

/** Issues the ticket of a call that has a key and a session id. */
class TicketIssuer {
  readonly accepted: SessionTicket | undefined;
  readonly #key: TicketKey;
  // Kept apart from `accepted` so that a config answered twice reads the same ticket both times.
  readonly #added: SessionTicket;

  constructor(key: TicketKey, accepted: SessionTicket | undefined, added: SessionTicket) {
    this.#key = key;
    this.accepted = accepted;
    this.#added = added;
  }

  /** Records what `decision` gave the frozen studies the accepted ticket does not hold. */
  record(decision: ConfigDecision): void {
    if (decision.outcome.kind !== "evaluated") {
      return;
    }
    for (const study of decision.outcome.studies) {
      const isHeld = this.accepted?.entry(decision.name, study.study.name) !== undefined;
      // `record` keeps an entry already added, so a config answered twice is recorded once.
      if (isFrozenForSession(study.study.unit) && !isHeld) {
        this.#added.record(decision.name, study.study.name, {
          unit: study.unit,
          arm: study.arm?.name,
        });
      }
    }
  }

  issue(): string | undefined {
    let ticket = this.#added;
    if (this.accepted !== undefined) {
      ticket = this.accepted;
      ticket.recordAll(this.#added);
    }
    return ticket.isEmpty ? undefined : ticket.encode(this.#key);
  }
}

/** The issuer of a call with a session id, and whether the ticket given was rejected. */
function openTicketIssuer(
  ticketInput: TicketInput,
  snapshot: Snapshot,
  sessionId: string,
): [TicketIssuer, boolean] {
  let accepted: SessionTicket | undefined;
  let isRejected = false;
  if (ticketInput.ticket !== undefined) {
    try {
      accepted = SessionTicket.decode(ticketInput.ticket, ticketInput.key);
    } catch (error) {
      if (!(error instanceof TicketError)) {
        throw error;
      }
    }
    if (accepted?.isBoundTo(snapshot.workspaceId, snapshot.environment, sessionId) === false) {
      accepted = undefined;
    }
    isRejected = accepted === undefined;
  }
  // The serial is the one of a session's first ticket; an accepted ticket keeps its own.
  const added = new SessionTicket(
    snapshot.workspaceId,
    snapshot.environment,
    sessionId,
    snapshot.serial,
  );
  return [new TicketIssuer(ticketInput.key, accepted, added), isRejected];
}

/** The decision of `Snapshot.evaluate`, whose documentation states the contract. */
export function evaluateSnapshot(
  snapshot: Snapshot,
  configNames: readonly string[],
  context: RequestContext,
  ticket: TicketInput | undefined,
): Decision {
  let issuer: TicketIssuer | undefined;
  let isTicketRejected = false;
  if (ticket !== undefined) {
    if (context.sessionId === undefined) {
      // A ticket cannot be bound to a request without a session: none is read or issued.
      isTicketRejected = ticket.ticket !== undefined;
    } else {
      [issuer, isTicketRejected] = openTicketIssuer(ticket, snapshot, context.sessionId);
    }
  }
  const configs = configNames.map((name) => {
    const resolution = snapshot.resolve(name, context.endUserOrgId);
    const decision = decideConfig(
      name,
      resolution,
      snapshot.workspaceId,
      context,
      issuer?.accepted,
    );
    issuer?.record(decision);
    return decision;
  });
  return { configs, ticket: issuer?.issue(), isTicketRejected };
}
