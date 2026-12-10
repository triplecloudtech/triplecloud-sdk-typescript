# TypeScript

Binding rules for the TypeScript code under `src/`, for agents and contributors alike. The rules of
the repository as a whole live in [`AGENTS.md`](../../AGENTS.md); testing lives in
[`tests.md`](tests.md). This file is only about the language.

The checkers are configured once, in `tsconfig.json`, `eslint.config.js` and `.prettierrc.json`,
and CI fails on every finding: `tsc --noEmit`, `eslint .` and `prettier --check .`.

## Core principles

- Separation of responsibility first: every class, function and module has one.
- Correctness over cleverness; clarity over brevity. No code beyond what the task requires.
- The Rust SDK is the reference. A port keeps its behavior, its order of checks and its error
  kinds; it changes only what the language makes idiomatic. `test-vectors/` decides when the two
  disagree.

## Naming

The shared naming rules are in [`code.md`](code.md#naming). The forms below replace verb + object
for their kind.

- Files are `kebab-case`, functions, methods and variables `camelCase`, classes, interfaces and
  types `PascalCase`, module constants `SCREAMING_SNAKE_CASE`. A name the wire fixes (a unit or a
  reason, an attribute, a vector field) keeps its spelling, so it is a string literal type, never
  an enum.
- A read-only accessor is a `get` named after what it returns, never `getX()`. An alternate
  constructor is a `static` method named `from<Source>` or `with<Thing>`.
- What a module exports for users is listed in its entry point (`src/<module>/index.ts`); anything
  else stays unexported or is exported only for the module's own files.

## Documentation

- Every exported function, class, method and type has a doc comment stating its contract:
  guarantees, errors thrown, invariants. A self-evident one needs one line.
- An `@throws` line names each error class a caller can meet, wherever the failure modes are not
  obvious from the signature.

## Types and errors

- The code type-checks under the strict options of `tsconfig.json`. `any` crosses no exported
  signature; input of unknown shape is `unknown` and narrowed.
- Values the Rust reference holds by shared reference are `readonly`: `readonly` fields and arrays,
  `ReadonlyMap`, `ReadonlySet`.
- A missing value is `undefined`, never `null`, unless a wire format fixes `null`.
- A u64 of the wire is a `bigint`; a number that fits 2^53 stays a `number`.
- An error is a class of its own, one per kind of the Rust error enum it ports, under one base
  class per module so a caller can catch either. A bad argument is a `RangeError` or a
  `TypeError`; a check never throws a bare `Error` to the caller.
- The library never writes to the console.

## Generated code

- `src/gen/` is generated from `proto/` by `npm run generate:proto` and never edited by hand; CI
  fails when it is not what the generator produces.
