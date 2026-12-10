/** Attribute keys of the runtime's telemetry, as the wire names them. */

/** `<config>/<study>` of an exposure. */
export const FEATURE_FLAG_KEY = "feature_flag.key";

/** The arm of an exposure. */
export const FEATURE_FLAG_VARIANT = "feature_flag.result.variant";

/** The hashed unit of an exposure. */
export const FEATURE_FLAG_CONTEXT_ID = "feature_flag.context.id";

/** Always `PROVIDER_NAME`. */
export const FEATURE_FLAG_PROVIDER = "feature_flag.provider.name";

/** The config version an exposure was served from. */
export const FEATURE_FLAG_VERSION = "feature_flag.version";

/** The unit type that was hashed into the context id. */
export const UNIT = "tc.unit";

/** The serial of the bundle the call was evaluated against. */
export const BUNDLE_SERIAL = "tc.bundle.serial";

/** Why the call is in the arm: `assigned` or `from_ticket`. */
export const STUDY_REASON = "tc.study.reason";

/** The config the call was evaluated for. */
export const CONFIG_NAME = "tc.config.name";

/** The version of the config served. */
export const CONFIG_VERSION = "tc.config.version";

/** The environment the bundle belongs to. */
export const ROLLOUT_STAGE = "tc.rollout.stage";

/** The endpoint the call was sent to. */
export const ENDPOINT_ID = "tc.endpoint.id";

/** Whether the retry budget refused a retry of the call. */
export const RETRY_DENIED = "tc.retry.denied";

/** The run guard's step count: this call's place in its trace, from 1. */
export const LIMIT_STEP = "tc.limit.step";

/** Whether a critical kill reached the trace. */
export const KILLED = "tc.killed";

/** The cost of the call in US dollars, when its model has a price. */
export const COST_USD = "tc.cost.usd";

/** Whether the call's model has no price in `tc.prices`, so it counted as costing nothing. */
export const PRICE_UNKNOWN = "tc.price.unknown";

/** The run guard that refused a call or retry, by its name in `tc.guards`. */
export const GUARD_TRIPPED = "tc.guard.tripped";

/** Whether the bundle served is past its expiry. */
export const BUNDLE_EXPIRED = "tc.bundle.expired";

/** Whether the call is served code defaults because no bundle was ever held. */
export const SAFE_MODE = "tc.safe_mode";

/** Whether the session ticket the call was given was ignored. */
export const TICKET_REJECTED = "tc.ticket.rejected";

/** Whether the session ticket reached the context handed to a sub-agent. */
export const TICKET_PROPAGATED = "tc.ticket.propagated";

/** The parameter of a defaulted parameter event. */
export const PARAMETER_NAME = "tc.parameter.name";

/** Why the parameter was served its default. */
export const PARAMETER_REASON = "tc.parameter.reason";

/** The name of an evaluation. */
export const EVALUATION_NAME = "gen_ai.evaluation.name";

/** The score of an evaluation. */
export const EVALUATION_SCORE_VALUE = "gen_ai.evaluation.score.value";

/** The label of an evaluation's score. */
export const EVALUATION_SCORE_LABEL = "gen_ai.evaluation.score.label";

/** Why the evaluation scored as it did. */
export const EVALUATION_EXPLANATION = "gen_ai.evaluation.explanation";
