# AGENTS.md

Rules for AI agents (Claude Code, Gemini Code Assist, etc.) working in this repository. The rules
for code live in [`docs/rules/`](docs/rules): [`code.md`](docs/rules/code.md) for every change,
[`typescript.md`](docs/rules/typescript.md) for TypeScript, [`tests.md`](docs/rules/tests.md) for
tests. Read them before touching code.

## General

- Do what has been asked; nothing more, nothing less.
- All code, docs, comments and strings in English. Every file ends with a single trailing newline.
- Create a file only when the goal cannot be reached without it; prefer editing an existing one.
  Never create a documentation file (`*.md`, a README) unless asked.
- Create a branch, a commit or a PR only on an explicit instruction. A commit message carries no
  attribution line. Never commit commented-out code, debug output or credentials.

## Contracts

- This SDK ports the Rust SDK (`triplecloudtech/triplecloud-sdk-rust`) and makes the same
  decisions from the same bytes.
- `proto/` and `test-vectors/` are copies of the Rust repository's at the commit pinned in
  `package.json` (`triplecloud.vendored`), never edited here. A change is made there first, then
  copied byte for byte and the pin moved; `npm run check:vendored` fails otherwise.
- The evaluator module does no I/O: nothing in `src/evaluator` touches files, the network, clocks
  or randomness. It uses `node:crypto` only to hash and sign. Tests may read `test-vectors/`.
- Ids that cross the API (workspace, config name, end user org id) are plain strings used exactly
  as given; putting them in canonical form is the runtime's job, not the evaluator's.

## Before finishing

- Run `npm run typecheck`, `npm run lint`, `npm run format` and the tests of the module you changed
  (`npx vitest run test/<module>`).
- Report which commands ran and which did not. Never claim a pass without running it.
