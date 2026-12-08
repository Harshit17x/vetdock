# Contributing to VetDock

Thanks for helping make AI-built apps and MCP servers safer. This guide gets you from clone to pull request in about five minutes.

## 1. Set up (1 minute)

You need Node.js 20 or newer and npm.

```bash
git clone https://github.com/Harshit17x/vetdock.git
cd vetdock
npm ci
npm run typecheck && npm run build && npm test
```

Try the CLI against the synthetic canary app:

```bash
node packages/cli/dist/cli.mjs scan examples/vulnerable-vibe-app
```

## 2. Repository layout

| Path | What lives there |
| ---- | ---------------- |
| `packages/core` | Scan engine, file walker, classifier, AST parser, redactor, scorer, shared types |
| `packages/rules` | The 10 built-in rules (`src/app`, `src/mcp`) and their Vitest suites (`tests/`) |
| `packages/cli` | `vetdock` CLI, reporters (terminal, JSON, SARIF, Markdown, `--fix-prompt`), GitHub archive fetcher |
| `action/` | GitHub Action that runs the scan and posts a PR comment |
| `examples/` | Synthetic vulnerable app used as an end-to-end canary |

## 3. Add a deterministic rule (3 minutes)

Rules are pure functions: they take the scanned files and return findings. They must never make network calls, call an LLM, or execute the code they inspect.

1. **Pick an ID.** Use `VD-APP-NNN` for application security or `VD-MCP-NNN` for MCP and agent supply chain. Take the next free number.
2. **Create the rule** at `packages/rules/src/app/VD-APP-006-short-name.ts` (or under `src/mcp/`). Copy the closest existing rule as a starting point.
   - Export a `Rule` with `id`, `title`, `severity`, `category`, `modes`, `fileTags`, and a pure, synchronous `run(ctx)`.
   - For JS/TS, prefer AST checks (`file.getAst()`) over regexes. Handle `getAst() === null` (unparseable files) by returning no findings.
   - Build findings with `createFinding` (`src/utils/findings.ts`). The engine redacts every snippet before any reporter sees it, but don't put secret values in titles or messages.
   - Keep regexes linear. No nested quantifiers, and no unbounded `.*` followed by more pattern. Minified one-line files are real input.
3. **Write tests** at `packages/rules/tests/VD-APP-006-short-name.test.ts` with at least:
   - **2 positive fixtures** that must trigger, and
   - **2 negative fixtures** that must not trigger (the realistic look-alikes your rule could confuse).

   ```ts
   import { describe, expect, it } from "vitest";
   import { vdApp006ShortName } from "../src/index.js";
   import { makeCtx, makeFile } from "./helpers.js";

   describe("VD-APP-006 short-name", () => {
     it("flags <the risky pattern>", () => {
       const file = makeFile("src/app/api/route.ts", "/* synthetic risky code */");
       expect(vdApp006ShortName.run(makeCtx([file]))).toHaveLength(1);
     });

     it("does not flag <the safe look-alike>", () => {
       const file = makeFile("src/app/api/route.ts", "/* synthetic safe code */");
       expect(vdApp006ShortName.run(makeCtx([file]))).toEqual([]);
     });
   });
   ```

   Use only obviously fake values in fixtures, for example `sk_test_SYNTHETIC_FIXTURE_0000000000000000`. Never commit real credentials or working exploit payloads.
4. **Register the rule** in `packages/rules/src/index.ts`: export it and add it to `APP_RULES` or `MCP_RULES`.
5. **Document the rule** by adding a row to the rules table in `README.md` and an *Unreleased* entry in `CHANGELOG.md`.
6. **Verify:**

   ```bash
   npm run typecheck && npm test
   ```

   The rule invariants suite (`packages/rules/tests/regressions/invariants.test.ts`) also checks your rule automatically. It must tolerate unparseable files, finish adversarial 200 KB inputs within its time budget, and must not import network, process-execution, or LLM modules.

## 4. Open a pull request (1 minute)

1. Create a branch: `git checkout -b feat/vd-app-006-short-name`.
2. Use [Conventional Commits](https://www.conventionalcommits.org/), for example `feat(rules): add VD-APP-006 detect <pattern>`.
3. Push and open a PR. The template asks for:
   - the test output,
   - the false-positive cases you considered, and
   - confirmation that fixtures are synthetic.
4. CI runs typecheck, build, and tests on Linux, macOS, and Windows, then dogfoods VetDock on its own source.

## Ground rules

- **No new runtime dependencies** without discussing it in an issue first. The runtime dependency list is deliberately short.
- **No telemetry, no network calls, no LLM SDKs** in `packages/core`, `packages/rules`, or the scan path of `packages/cli`.
- **Describe rules defensively**, in terms of what the linter detects. For example: "detect unparameterized SQL template interpolation".
- Found a vulnerability in VetDock itself? Follow [SECURITY.md](SECURITY.md) instead of opening an issue.

By contributing, you agree that your contributions are licensed under the [Apache License 2.0](LICENSE) and that you will follow our [Code of Conduct](CODE_OF_CONDUCT.md).
