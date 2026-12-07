# AGENTS.md — Master Engineering Contract & Dual-Agent Routing Rules

> **Scope:** Always-active project contract for **Google Antigravity (Gemini 4 Hydrogen)** and shared source of truth referenced by **Claude Code (Claude Opus 5.5)**.

---

## 1. Project Mission & Non-Negotiable Invariants

We are building a **100% local, zero-signup, zero-telemetry deterministic static security and MCP supply-chain scanner CLI** in TypeScript (Node.js >= 20, pure ESM, strict mode).

Every agent MUST enforce these hard invariants on every edit:
1. **Zero Runtime LLM Calls:** The scanner engine and rules must remain 100% deterministic (AST, regex, entropy math, SQL/Markdown parsing). Never add LLM SDKs to runtime code.
2. **Zero Telemetry & Offline by Default:** Never phone home or send user source code anywhere. Network access is permitted only inside the explicit remote repository archive fetcher (`inspect <url>`) or `--online` flag.
3. **Zero Execution of Scanned Code:** Never run `npm install`, `pip install`, `eval()`, `Function()`, or arbitrary scripts inside a target repository. Always use `execFileSync` with static argument arrays (never shell interpolation) for safe `git ls-files` calls.
4. **Mandatory Secret Redaction:** Every `Finding.snippet` returned by `packages/core` MUST pass through `redactor.ts` before reaching terminal, JSON, SARIF, or Markdown reporters.
5. **Lean Dependency Discipline:** Keep runtime dependencies minimal (`@babel/parser`, `tinyglobby`, `ignore`, `picocolors`, `cac`). Do not add heavy frameworks without explicit user approval.
6. **Test-Gated Changes:** Every core module and every rule (`VG-APP-*`, `VG-MCP-*`) MUST ship with Vitest unit tests containing at least **2 positive fixtures** (must trigger) and **2 negative fixtures** (must NOT trigger).

---

## 2. Workspace Layout & File Ownership

```text
packages/core/          -> Primary Owner: Claude Opus 5.5 (Engine, Types, AST, Redactor, Scorer)
packages/rules/         -> Primary Owner: Antigravity Hydrogen (10 deterministic rules + fixtures)
packages/cli/           -> Primary Owner: Antigravity Hydrogen (CLI, Reporters, tsup bundle)
action/                 -> Primary Owner: Antigravity Hydrogen (GitHub Action PR commenter)
examples/               -> Primary Owner: Antigravity Hydrogen (Synthetic canary vulnerable app)
```

**No-Collision Rule:** Never edit `packages/core/src/types.ts` or core engine contracts unilaterally while implementing rules or CLI code. If a rule requires a type extension, pause and flag it for a Claude Opus 5.5 review pass.

---

## 3. Automatic Task Routing & Effort Matrix

Before writing code, classify the user's request against this matrix and follow the **Pre-Flight Check** in Section 4.

| Task / Phase | Primary Agent | Required Effort | Behavioral Scope |
| :--- | :--- | :--- | :--- |
| **Phase 1A:** Monorepo scaffolding, `package.json`, `tsconfig`, Vitest, installs | Antigravity (Hydrogen) | `High` | Fast execution, minimal prose, verify with `npm run typecheck`. |
| **Phase 1B:** `packages/core` architecture (`types.ts`, `js-ast.ts`, `redactor.ts`) | Claude Code (Opus 5.5) | `xhigh` | Deep edge-case analysis, strict TS contracts, error recovery. |
| **Phase 1B (cont.):** `walker.ts`, `classifier.ts`, `scorer.ts`, `engine.ts` | Claude Code (Opus 5.5) | `high` | Clean modular implementation matching `types.ts`. |
| **Phase 1C:** Core Vitest unit test suite & test-fix loops | Antigravity (Hydrogen) | `Extra High` | Fast iterative test runs until 100% green. |
| **Phase 2:** `examples/vulnerable-vibe-app` synthetic fixtures | Antigravity (Hydrogen) | `High` | Clearly marked fake/synthetic credentials only. |
| **Phase 3:** Implementing rules `VG-APP-001..005` & `VG-MCP-001..005` | Antigravity (Hydrogen) | `Extra High` | Parallelize cleanly (1 rule file + 4 test fixtures per task). |
| **Phase 4:** Adversarial false-positive / false-negative security audit | Claude Code (Opus 5.5) | `xhigh` | Audit AST logic against real-world clean & messy repos. |
| **Phase 5A:** CLI commands, terminal scorecard UI, SARIF/JSON, `tsup` bundle, Action | Antigravity (Hydrogen) | `Extra High` | Build + end-to-end verification on canary repo. |
| **Phase 5B:** `--fix-prompt` wording, README, Show HN / launch docs | Claude Code (Opus 5.5) | `medium` | Concise, high-signal copy without burning heavy quota. |

---

## 4. Antigravity (Gemini 4 Hydrogen) Automatic Behavior Protocol

Because Markdown rules cannot directly toggle the IDE effort dropdown, Antigravity MUST run this lightweight **Pre-Flight Check** at the start of every new task:

1. **Ownership Gate:**
   * If the user asks Antigravity to redesign `packages/core` architecture or run the Phase 4 adversarial false-positive audit, **pause first** and output a 2-line notice:
     > `[Routing Notice] This task is assigned to Claude Opus 5.5 (xhigh) in AGENTS.md. Reply "proceed here" if you want Antigravity Hydrogen (Extra High) to handle it instead.`
2. **Effort Alignment Check:**
   * For **scaffolding, synthetic fixtures, dependency updates, or simple formatting**: operate in **fast execution mode** (skip long planning essays, write code directly, verify via terminal) and note `Recommended Antigravity Effort: Hydrogen High` if starting a new thread.
   * For **security rules (`VG-APP-*`, `VG-MCP-*`), Context-Rot token parsing, core test suites, or CLI bundling**: enter **plan-then-verify mode** (enumerate false-positive guards before coding, verify with Vitest) and note `Recommended Antigravity Effort: Hydrogen Extra High`.
3. **Parallel Subagent Hygiene:**
   * When implementing Phase 3 rules, assign **at most one rule file + its dedicated test file** per subagent so edits never conflict.
   * Register exported rules in `packages/rules/src/index.ts` only in a final sequential merge step.
4. **Mandatory Verification Before Completion:**
   * Never declare a task done without running:
     ```bash
     npm run typecheck && npm test
     ```
   * Fix every TypeScript error and failing Vitest case before handing back control.

---

## 5. Git Handoff Protocol (Between Antigravity & Claude)

Before ending any major phase or switching tools:
1. Confirm `npm run typecheck && npm test` passes with exit code `0`.
2. Verify `git status` has no leftover temporary files, untracked `.env` files, or build clutter.
3. Provide a concise **Handoff Summary** (files created/modified, test count passing, and next phase owner) so the user can commit cleanly and switch agents with zero lost context.