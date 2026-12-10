/**
 * What the caller knows about a request, and the unit a study hashes for it.
 *
 * Ids are used exactly as given: nothing here trims, lowercases or re-encodes them. Their
 * canonical form is the SDK runtime's contract, and normalising here would hide a mismatch
 * between what was served and what is replayed later.
 */

import type { Study, StudyUnit } from "./document.js";

const U32_MAX = 2 ** 32 - 1;

/** An empty string counts as missing, so it never reaches the hash. */
function dropEmptyId(id: string | undefined): string | undefined {
  if (id === undefined || id === "") {
    return undefined;
  }
  // A lone surrogate has no UTF-8 form, so it could be neither hashed nor put in a ticket.
  if (!id.isWellFormed()) {
    throw new RangeError("an id holds a lone surrogate");
  }
  return id;
}

/** The unit a study hashes for one request, and its id. */
export interface SelectedUnit {
  /** Which unit was selected; with a chain it may be a later one than the study's own. */
  readonly unit: StudyUnit;
  /** The id of the unit, never empty. */
  readonly id: string;
}

/** The ids a request context is built from; `undefined` and `""` both leave an id missing. */
export interface RequestContextIds {
  readonly endUserId?: string | undefined;
  readonly endUserOrgId?: string | undefined;
  readonly sessionId?: string | undefined;
  readonly traceId?: string | undefined;
  /** The number of this LLM call within its trace, counted from 0. */
  readonly callSequence?: number | undefined;
}

/**
 * The facts about one request that a study can hash.
 *
 * Every field is optional; an absent field and the empty string both mean the context lacks it.
 */
export class RequestContext {
  readonly endUserId: string | undefined;
  readonly endUserOrgId: string | undefined;
  readonly sessionId: string | undefined;
  readonly traceId: string | undefined;
  /** The number of this LLM call within its trace, counted from 0. */
  readonly callSequence: number | undefined;

  /**
   * A context of the ids given.
   *
   * @throws RangeError `callSequence` is not an integer in `0..2**32`, or an id holds a lone
   *   surrogate.
   */
  constructor(ids: RequestContextIds = {}) {
    const { callSequence } = ids;
    if (
      callSequence !== undefined &&
      !(Number.isInteger(callSequence) && callSequence >= 0 && callSequence <= U32_MAX)
    ) {
      throw new RangeError(`a call sequence is an integer in 0..2**32, not ${callSequence}`);
    }
    this.endUserId = dropEmptyId(ids.endUserId);
    this.endUserOrgId = dropEmptyId(ids.endUserOrgId);
    this.sessionId = dropEmptyId(ids.sessionId);
    this.traceId = dropEmptyId(ids.traceId);
    this.callSequence = callSequence;
  }

  /**
   * The id of `unit` in this context: the field of the same name, except that an `llm_request` is
   * the trace id, `/`, and the decimal call sequence. `undefined` when a part is missing.
   */
  unitId(unit: StudyUnit): string | undefined {
    switch (unit) {
      case "end_user":
        return this.endUserId;
      case "end_user_org":
        return this.endUserOrgId;
      case "session":
        return this.sessionId;
      case "trace":
        return this.traceId;
      case "llm_request":
        if (this.traceId === undefined || this.callSequence === undefined) {
          return undefined;
        }
        return `${this.traceId}/${this.callSequence}`;
    }
  }

  /**
   * The unit `study` hashes for this request.
   *
   * An exclude fallback tries only the study's unit; a chain tries its units in order, so the unit
   * returned may be a later one than the study's own. `undefined` when no tried unit is present:
   * the request is left out of the study.
   */
  selectUnit(study: Study): SelectedUnit | undefined {
    const candidates = study.fallback.kind === "chain" ? study.fallback.units : [study.unit];
    for (const unit of candidates) {
      const id = this.unitId(unit);
      if (id !== undefined) {
        return { unit, id };
      }
    }
    return undefined;
  }
}
