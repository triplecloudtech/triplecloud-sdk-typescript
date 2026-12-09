# triplecloud-sdk-typescript

The public TypeScript SDK repository of TripleCloud, published as `@triplecloud/sdk`. Its
`@triplecloud/sdk/evaluator` module reads the config bundles that the TripleCloud control plane
signs and resolves a config from them, with no I/O. `@triplecloud/sdk` is the agent runtime: it
keeps the signed bundle of an environment from the delivery service, serves each LLM call of a
trace its config, and records what it served in OpenTelemetry through the `@opentelemetry/api` the
application installs. `@triplecloud/sdk/ai-sdk` and `@triplecloud/sdk/langchain` adapt Vercel AI
SDK and LangChain.js agents to the runtime; install `ai` or `langchain` with them, as the optional
peer dependencies say. It ports the
[Rust SDK](https://github.com/triplecloudtech/triplecloud-sdk-rust) and passes the same
`test-vectors/`. It runs on Node.js 22.12 or later.

```sh
npm ci
npm test
npm run typecheck
npm run lint
npm run format
npm run build
npm run generate:proto
npm run check:vendored
```
