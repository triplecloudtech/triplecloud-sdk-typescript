// Every test file runs with an active-context manager, as an instrumented service does, so the
// runtime's spans and Baggage follow the code that runs inside them.

import { context } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";

context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
