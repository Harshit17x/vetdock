# VetDock (`vetdock`) — Phase 1 Complete Architecture & Dual-Agent Execution Plan

> **Purpose of This Document:** Complete, self-contained engineering specification for **Phase 1** of **VetDock** (`npx vetdock scan .`). Drop this file into the root of the `vetdock` repository and reference it directly in **Claude Code (Claude Opus 5.5)** and **Google Antigravity (Gemini 4 Hydrogen)**.

---

## 1. Project Overview & Branding

* **Project Display Name:** VetDock
* **CLI / npm Package Name:** `vetdock` (`npx vetdock scan .` | `npx vetdock inspect <path-or-url>`)
* **Workspace Packages:** `@vetdock/core`, `@vetdock/rules`, `vetdock`
* **Config & Ignore Files:** `.vetdockrc.json`, `.vetdockignore`
* **Rule ID Prefixes (Implemented in Phase 3):** `VD-APP-001`..`005` (app pre-ship gate) and `VD-MCP-001`..`005` (MCP server, agent skill, and node supply-chain checks)
* **Core Mission:** A **100% local, zero-signup, zero-telemetry deterministic static security and MCP supply-chain scanner** built in pure ESM TypeScript (Node.js >= 20).

### Non-Negotiable Engineering Invariants (Apply to Both Agents)
1. **Zero Runtime LLM Calls:** The scanner engine and rules are 100% deterministic (AST parsing, regex, entropy math, SQL/Markdown parsing). Never add LLM SDKs to runtime dependencies.
2. **Zero Telemetry & Offline by Default:** Never phone home or upload user source code.
3. **Zero Execution of Scanned Code:** Never run `npm install`, `pip install`, `eval()`, `Function()`, or arbitrary scripts inside a scanned directory. The only subprocess permitted in `packages/core` is `execFileSync("git", ["ls-files"])` using static argument arrays (never shell interpolation).
4. **Mandatory Secret Redaction:** Every `Finding.snippet` returned by `packages/core` MUST pass through `redactor.ts` before reaching any reporter.
5. **Minimal Dependency Tree:** Only install approved dependencies (`@babel/parser`, `tinyglobby`, `ignore`, `cac`, `picocolors`, plus devDeps `typescript`, `vitest`, `tsup`, `@types/node`).
6. **Crash Isolation:** Malformed syntax in a target file must never crash the parser (`getAst()` returns `null`), and a bug in any single rule must never crash the scan engine.
7. **Defensive Static-Analysis Framing:** All code, comments, and test fixtures must use defensive code-linter terminology and obviously synthetic placeholder strings (never live credentials or functional exploit payloads).

---

## 2. Complete Repository Folder Structure (Phase 1 Target)

Phase 1 scaffolds the full monorepo layout and **fully implements + tests `packages/core`**. `packages/rules`, `packages/cli`, `action/`, and `examples/` remain clean scaffolds until Phases 2–5.

```text
vetdock/
├── .claude/
│   └── settings.json                  # Claude Code defaults: model "opus", effortLevel "high"
├── .git/
├── .github/
│   ├── ISSUE_TEMPLATE/
│   └── workflows/
├── AGENTS.md                          # Auto-loaded by Google Antigravity
├── CLAUDE.md                          # Auto-loaded by Claude Code (imports @AGENTS.md)
├── PHASE1_ARCHITECTURE.md             # This file (Phase 1 master spec)
├── .gitignore
├── package.json                       # Root npm workspaces config ("vetdock-monorepo")
├── tsconfig.base.json                 # Shared strict ESM TypeScript config
├── vitest.config.ts                   # Root Vitest config (node env)
├── action/
│   └── src/
├── docs/
│   └── rules/
├── examples/
│   └── vulnerable-vibe-app/           # Populated in Phase 2
└── packages/
    ├── core/                          # <--- FULLY BUILT & TESTED IN PHASE 1
    │   ├── package.json               # "@vetdock/core"
    │   ├── tsconfig.json
    │   ├── src/
    │   │   ├── types.ts               # Strict TS contracts & DEFAULT_CONFIG
    │   │   ├── parsers/
    │   │   │   └── js-ast.ts          # Lazy @babel/parser wrapper w/ error recovery
    │   │   ├── redactor.ts            # Deterministic secret/token masker
    │   │   ├── walker.ts              # tinyglobby + ignore + binary/size guard + git ls-files
    │   │   ├── classifier.ts          # Pure FileTag assigner
    │   │   ├── scorer.ts              # 0-100 deterministic score & A-F grade engine
    │   │   ├── engine.ts              # Rule runner, crash isolation, dedupe, redaction
    │   │   └── index.ts               # Public barrel exports
    │   └── tests/
    │       ├── walker.test.ts
    │       ├── classifier.test.ts
    │       ├── js-ast.test.ts
    │       ├── redactor.test.ts
    │       ├── scorer.test.ts
    │       └── engine.test.ts
    ├── rules/                         # Empty scaffold in Phase 1 (filled in Phase 3)
    │   ├── package.json               # "@vetdock/rules"
    │   ├── tsconfig.json
    │   └── src/
    │       ├── app/
    │       ├── mcp/
    │       └── index.ts               # Placeholder export
    └── cli/                           # Empty scaffold in Phase 1 (filled in Phase 5)
        ├── package.json               # "vetdock"
        ├── tsconfig.json
        ├── bin/
        └── src/
            ├── commands/
            ├── fetchers/
            ├── reporters/
            └── index.ts               # Placeholder export
```

---

## 3. Dual-Agent Rules & Effort Levels (Phase 1 Only)

Never run Google Antigravity and Claude Code simultaneously on the repository. Follow the sequential handoff below and commit to Git between every sub-phase.

### 3.1 Phase 1 Task & Effort Routing Table

| Sub-Phase | Agent & Model | Required Effort | Scope of Work |
| :--- | :--- | :--- | :--- |
| **Phase 1A** | **Google Antigravity** (Gemini 4 Hydrogen) | **`High`** | Monorepo scaffolding (`package.json`, `tsconfig.base.json`, `vitest.config.ts`, `.gitignore`, empty package scaffolds, `npm install`, `npm run typecheck`). |
| **Phase 1B** | **Claude Code** (Claude Opus 5.5) | **`/effort xhigh`** | High-precision core contracts & tricky primitives: `packages/core/src/types.ts`, `parsers/js-ast.ts`, and `redactor.ts`. |
| **Phase 1C** | **Claude Code** (Claude Opus 5.5) | **`/effort high`** | Core scanning pipeline: `walker.ts`, `classifier.ts`, `scorer.ts`, `engine.ts`, and `index.ts`. |
| **Phase 1D** | **Google Antigravity** (Gemini 4 Hydrogen) | **`Extra High`** | Complete Vitest unit test suite in `packages/core/tests/` (6 test files covering positive & negative edge cases) + iterative green test loop. |

### 3.2 Rules for Claude Code (Claude Opus 5.5) in Phase 1
1. **Session Startup:** Always launch `claude` from the repository root (`~/projects/vetdock`) so `CLAUDE.md` and `.claude/settings.json` (`"model": "opus"`, `"effortLevel": "high"`) load automatically.
2. **Effort Switching:**
   * Switch to `/effort xhigh` for **Phase 1B** (`types.ts`, `js-ast.ts`, `redactor.ts`) where type design and AST/redaction edge cases matter most.
   * Switch down to `/effort high` for **Phase 1C** (`walker.ts`, `classifier.ts`, `scorer.ts`, `engine.ts`) to preserve 5-hour quota while maintaining high accuracy.
   * **Never use `/effort max`** in Phase 1 (unnecessary cost/latency).
3. **Boundary Discipline:**
   * Do **not** touch `packages/rules`, `packages/cli`, or `action/` beyond confirming workspace compilation.
   * Do **not** write Phase 1D unit tests in Claude Code unless explicitly asked to override—hand off test-loop iteration to Antigravity Hydrogen (`Extra High`) to save Opus quota.
4. **Verification Gate:** Run `npm run typecheck` before finishing Phase 1B and Phase 1C. Exit with `0` TypeScript errors.

### 3.3 Rules for Google Antigravity (Gemini 4 Hydrogen) in Phase 1
1. **Model Mode:** Use standalone **Gemini 4 Hydrogen** (not Orchestrator) so you can control effort directly.
2. **Effort Alignment:**
   * Use **`High`** for **Phase 1A** (fast boilerplate creation and `npm install`).
   * Use **`Extra High`** for **Phase 1D** (writing thorough positive/negative Vitest unit tests and debugging edge cases).
3. **Boundary Discipline:**
   * In Phase 1A, do **not** write any scanning logic inside `packages/core/src/` (only `export const VERSION = "0.1.0";`).
   * In Phase 1D, do **not** weaken test assertions. Only modify `packages/core/src/` if a unit test exposes a genuine bug, and report any source fix explicitly.
4. **Verification Gate:** Run `npm run typecheck && npm test` and iterate until 100% of tests pass with exit code `0`.

---

## 4. Detailed Technical Architecture for `packages/core`

### 4.1 Execution Pipeline
```text
rootDir + rules + mode ("app" | "mcp" | "all") + config
       │
       ▼
[1. walker.ts]       -> Discovers files via tinyglobby + ignore (.gitignore, .vetdockignore),
                        skips binaries/node_modules/>1MB, collects gitTrackedFiles safely
       │
       ▼
[2. classifier.ts]   -> Assigns Set<FileTag> to each file path
       │
       ▼
[3. js-ast.ts]       -> Lazy AST getter attached to each ScannedFile (parsed once on demand)
       │
       ▼
[4. engine.ts]       -> Filters rules by mode & fileTags, runs each inside try/catch,
                        deduplicates findings by (ruleId, file, line)
       │
       ▼
[5. redactor.ts]     -> Masks all secrets/tokens in every Finding.snippet
       │
       ▼
[6. scorer.ts]       -> Calculates 0-100 score, A-F grade (critical cap), and passed boolean
       │
       ▼
ScanResult (JSON-serializable, deterministic)
```

### 4.2 Module 1: `packages/core/src/types.ts` (Claude Opus 5.5 · `xhigh`)
Define and export these exact strict TypeScript interfaces:
* `Severity`: `"critical" | "high" | "medium" | "low" | "info"`
* `RuleCategory`: `"secrets" | "auth-rls" | "web-security" | "mcp-supply-chain" | "prompt-injection" | "context-rot"`
* `FileTag`: `"env" | "js-ts" | "sql" | "python" | "skill-md" | "mcp-manifest" | "config" | "any"`
* `ScanMode`: `"app" | "mcp" | "all"`
* `ScannedFile`:
  * `path: string` (POSIX-normalized relative path from `rootDir`)
  * `content: string` (UTF-8)
  * `lines: string[]` (pre-split by `/\r?\n/`)
  * `tags: Set<FileTag>`
  * `getAst: () => unknown | null` (lazy cached AST getter)
* `Finding`:
  * `ruleId: string` (e.g., `"VD-APP-001"`)
  * `title: string`
  * `severity: Severity`
  * `category: RuleCategory`
  * `file: string`
  * `line: number` (1-indexed)
  * `column?: number`
  * `snippet: string` (redacted before returning)
  * `why: string`
  * `remediation: string`
  * `meta?: Record<string, string | number | boolean>`
* `RuleContext`:
  * `rootDir: string`
  * `files: ScannedFile[]`
  * `gitTrackedFiles: Set<string>`
  * `config: ScannerConfig`
* `Rule`:
  * `id: string`
  * `title: string`
  * `severity: Severity`
  * `category: RuleCategory`
  * `modes: Array<"app" | "mcp">`
  * `fileTags: FileTag[]`
  * `run: (ctx: RuleContext) => Finding[]`
* `ContextRotReport`:
  * `serverCount: number`
  * `totalTools: number`
  * `estimatedSchemaTokens: number`
  * `status: "lean" | "moderate" | "bloated"`
  * `perServer: Array<{ file: string; toolCount: number; estimatedTokens: number }>`
* `ScanResult`:
  * `version: string`
  * `target: string`
  * `mode: ScanMode`
  * `durationMs: number`
  * `filesScanned: number`
  * `score: number` (0–100)
  * `grade: "A" | "B" | "C" | "D" | "F"`
  * `passed: boolean`
  * `findings: Finding[]`
  * `errors: Array<{ ruleId: string; message: string }>` (isolated rule crashes)
  * `contextRot?: ContextRotReport`
* `ScannerConfig` + `DEFAULT_CONFIG`:
  * `failOn: Severity` (default: `"high"`)
  * `ignoreRules: string[]` (default: `[]`)
  * `ignorePaths: string[]` (default: `[]`)
  * `contextRotThresholdTokens: number` (default: `2500`)

### 4.3 Module 2: `packages/core/src/parsers/js-ast.ts` (Claude Opus 5.5 · `xhigh`)
* Export `createLazyAstGetter(content: string, filePath: string): () => unknown | null`.
* Only attempt parsing for JS/TS extensions (`.js`, `.jsx`, `.ts`, `.tsx`, `.mjs`, `.cjs`, `.mts`, `.cts`); return `null` immediately for other file types.
* Use `@babel/parser`'s `parse()` with:
  * `sourceType: "unambiguous"`
  * `errorRecovery: true`
  * `plugins: ["typescript", "jsx", "decorators-legacy"]`
* Cache the parsed result (including `null` on failure) in a closure so repeated `getAst()` calls across multiple rules pay zero re-parse cost.
* Wrap in `try/catch` and return `null` on unrecoverable syntax errors—never throw.

### 4.4 Module 3: `packages/core/src/redactor.ts` (Claude Opus 5.5 · `xhigh`)
* Export `redactSnippet(snippet: string): string` and `maskSecret(value: string): string`.
* Masking format: keep first 4 and last 4 characters, replace middle with `****` (for values length `<= 10`, replace with `****`).
* Deterministically detect and mask:
  1. Known provider prefixes: `sk-proj-...`, `sk-ant-...`, `sk_live_...`, `sk_test_...`, `ghp_...`, `gho_...`, `github_pat_...`, `AKIA[0-9A-Z]{16}`, `xox[baprs]-...`.
  2. JWTs (`eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+`).
  3. `.env`-style secret assignments (`KEY=value` or `KEY: "value"`) when the key contains `SECRET`, `TOKEN`, `KEY`, `PASSWORD`, `PASS`, `CREDENTIAL`, or `DATABASE_URL` and value length `>= 8`.
  4. High-entropy quoted/assigned strings (length `>= 24`, Shannon entropy `>= 4.2`).
* **False-positive guard:** Never mangle ordinary code statements, short identifiers, URLs without credentials, or file paths.

### 4.5 Module 4: `packages/core/src/walker.ts` (Claude Opus 5.5 · `high`)
* Export `walkWorkspace(rootDir: string, config: ScannerConfig): Promise<{ files: ScannedFile[]; gitTrackedFiles: Set<string> }>`.
* Always ignore: `node_modules/`, `.git/`, `dist/`, `build/`, `.next/`, `coverage/`, `package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`.
* Load `.gitignore` and `.vetdockignore` from `rootDir` (if present) plus `config.ignorePaths` using the `ignore` package.
* Skip files larger than `1_048_576` bytes (1 MB).
* Binary guard: inspect the first 8,192 bytes of each file buffer; if a null byte (`0x00`) is present, skip the file.
* Normalize all paths to POSIX forward slashes (`/`).
* Populate `gitTrackedFiles` using `execFileSync("git", ["ls-files"], { cwd: rootDir, encoding: "utf8" })` inside a `try/catch`; fall back to an empty `Set<string>` if `git` is unavailable or `rootDir` is not a Git repo.

### 4.6 Module 5: `packages/core/src/classifier.ts` (Claude Opus 5.5 · `high`)
* Export `classifyFile(relativePath: string): Set<FileTag>`.
* Deterministic path rules:
  * `env`: basename starts with `.env` (`.env`, `.env.local`, `.env.production`, etc.)
  * `js-ts`: `.js`, `.jsx`, `.ts`, `.tsx`, `.mjs`, `.cjs`, `.mts`, `.cts`
  * `sql`: `.sql`
  * `python`: `.py`
  * `skill-md`: basename matches `SKILL.md`, `CLAUDE.md`, `AGENTS.md`, `.cursorrules`, `.windsurfrules`, `copilot-instructions.md` (case-insensitive)
  * `mcp-manifest`: basename matches `mcp.json`, `mcp-config.json`, `tools.json`, or path contains `.cursor/mcp.json` / `claude_desktop_config.json`
  * `config`: `.json`, `.yaml`, `.yml`, `.toml`, `next.config.*`, `vercel.json`
  * Always include `"any"`.

### 4.7 Module 6: `packages/core/src/scorer.ts` (Claude Opus 5.5 · `high`)
* Export `calculateScore(findings: Finding[], failOn: Severity): { score: number; grade: ScanResult["grade"]; passed: boolean }`.
* Start at `100` and apply capped deductions per severity:
  * `critical`: `-25` per finding (cap `-75`)
  * `high`: `-12` per finding (cap `-48`)
  * `medium`: `-5` per finding (cap `-20`)
  * `low`: `-2` per finding (cap `-10`)
  * `info`: `0`
* Clamp final score to `[0, 100]`.
* Grade bands:
  * `A`: `90–100` AND `0` critical findings
  * `B`: `80–89` AND `0` critical findings
  * `C`: `65–79` AND `0` critical findings
  * `D`: `45–64` OR (`score >= 45` AND `>= 1` critical finding)
  * `F`: `0–44`
* `passed`: `false` if any finding has severity `>= failOn` (where `critical > high > medium > low > info`), otherwise `true`.

### 4.8 Module 7: `packages/core/src/engine.ts` & `index.ts` (Claude Opus 5.5 · `high`)
* Export `runScan(options: { rootDir: string; rules: Rule[]; mode?: ScanMode; config?: Partial<ScannerConfig> }): Promise<ScanResult>`.
* Flow:
  1. Merge `config` with `DEFAULT_CONFIG`.
  2. Call `walkWorkspace()`.
  3. Filter `rules`: skip any rule in `config.ignoreRules`, skip rules not matching `mode` (when `mode !== "all"`), and skip rules whose `fileTags` match zero files in the workspace.
  4. Execute each matched rule inside `try/catch`; on error, record `{ ruleId: rule.id, message }` in `errors` and continue.
  5. Deduplicate findings by key `${finding.ruleId}::${finding.file}::${finding.line}`.
  6. Redact every `finding.snippet` through `redactSnippet()`.
  7. Sort findings deterministically (severity descending, then `file` ascending, then `line` ascending).
  8. Call `calculateScore()` and return `ScanResult` with `durationMs` and `filesScanned`.

---

## 5. Step-by-Step Phase 1 Execution Checklist

### Step 1A — Monorepo Scaffold (Antigravity · Gemini 4 Hydrogen · `High`)
- [ ] Scaffold root `package.json`, `tsconfig.base.json`, `vitest.config.ts`, `.gitignore`, and empty `packages/core`, `packages/rules`, `packages/cli`.
- [ ] Install minimal dependencies (`npm install`).
- [ ] Verify `npm run typecheck` and `npx vitest run --passWithNoTests` exit `0`.
- [ ] Commit: `git add . && git commit -m "chore: scaffold vetdock TypeScript ESM monorepo workspace"`.

### Step 1B — Core Contracts, AST Parser & Redactor (Claude Code · Opus 5.5 · `/effort xhigh`)
- [ ] Launch `claude` from repo root, run `/effort xhigh`.
- [ ] Instruct Claude Code: *"Read `PHASE1_ARCHITECTURE.md` and `CLAUDE.md`. Implement Phase 1B only (`packages/core/src/types.ts`, `packages/core/src/parsers/js-ast.ts`, `packages/core/src/redactor.ts`). Run `npm run typecheck`."*
- [ ] Confirm `npm run typecheck` exits `0`.

### Step 1C — Walker, Classifier, Scorer & Engine (Claude Code · Opus 5.5 · `/effort high`)
- [ ] Stay in Claude Code, run `/effort high`.
- [ ] Instruct Claude Code: *"Read `PHASE1_ARCHITECTURE.md`. Implement Phase 1C (`walker.ts`, `classifier.ts`, `scorer.ts`, `engine.ts`, `index.ts`) strictly matching `types.ts`. Run `npm run typecheck`."*
- [ ] Confirm `npm run typecheck` exits `0`, exit Claude Code (`/exit`).
- [ ] Commit: `git add . && git commit -m "feat(core): implement deterministic scan engine and core modules"`.

### Step 1D — Core Unit Test Suite (Antigravity · Gemini 4 Hydrogen · `Extra High`)
- [ ] Open repo in Google Antigravity, set **Gemini 4 Hydrogen (`Extra High`)**.
- [ ] Create and run all 6 test files in `packages/core/tests/`:
  1. `walker.test.ts` (skips `node_modules`, `.gitignore`, `.vetdockignore`, binaries, >1MB; non-git fallback).
  2. `classifier.test.ts` (tags `.env`, `route.ts`, `.sql`, `SKILL.md`, `.cursorrules`, `mcp.json`, `.py`).
  3. `js-ast.test.ts` (valid TSX parse, AST cache reuse, broken syntax returns `null` without throwing).
  4. `redactor.test.ts` (masks synthetic provider keys/JWTs/`.env` values; preserves normal code).
  5. `scorer.test.ts` (deduction caps, critical grade cap at `D`/`F`, `failOn` threshold logic).
  6. `engine.test.ts` (mode filtering, deduplication, automatic redaction, rule-crash isolation).
- [ ] Verify `npm run typecheck && npm test` exits `0` (all tests green in < 2s).
- [ ] Commit: `git add . && git commit -m "test(core): add unit tests for deterministic scan engine"`.

---

## 6. Phase 1 Definition of Done (Exit Gate)
Do **not** start Phase 2 (Canary App) or Phase 3 (Rules) until all 5 checks pass:
1. `npm run typecheck` exits `0` across all three workspaces.
2. `npm test` passes 100% of `packages/core/tests/*.test.ts`.
3. Zero runtime network calls and zero shell interpolation exist in `packages/core/src/`.
4. `git status` is completely clean on `main`.
5. All four Phase 1 milestones are committed cleanly in Git history.