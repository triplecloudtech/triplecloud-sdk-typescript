# triplecloud-sdk-typescript

The public TypeScript SDK repository of TripleCloud, published as `@triplecloud/sdk`. Its
`@triplecloud/sdk/evaluator` module reads the config bundles that the TripleCloud control plane
signs and resolves a config from them, with no I/O. `@triplecloud/sdk` verifies a signed bundle
and rebuilds one from a delta. It ports the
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
