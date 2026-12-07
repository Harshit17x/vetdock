# CLAUDE.md — Claude Code (Opus 5.5) Rules & Automatic Effort Protocol

@AGENTS.md

> **Inheritance:** Follow every invariant, workspace boundary, and routing table in `AGENTS.md`. This file defines Claude Opus 5.5–specific effort controls, quota protection, and safety framing.

---

## 1. Role Boundary for Claude Opus 5.5

Claude Opus 5.5 is the **Lead Architect & Security Quality Gate**. Focus token budget on high-leverage reasoning where Opus 5.5 outperforms faster executors:
* Designing and hardening `packages/core` (`types.ts`, `js-ast.ts`, `redactor.ts`, `walker.ts`, `classifier.ts`, `scorer.ts`, `engine.ts`).
* Auditing Phase 3 rules for subtle AST false positives, false negatives, and real-world repo edge cases (Phase 4).
* Polishing `--fix-prompt` output quality, `README.md`, and release documentation.

---

## 2. Automatic Effort & Quota Guardrail Protocol

At the start of every new task or phase, evaluate the task against the table below **before** reading excessive files or writing code:

| Task Type | Target `/effort` | Automatic Action Before Starting |
| :--- | :--- | :--- |
| **Core contracts (`types.ts`), AST parser edge cases, Phase 4 adversarial false-positive audit** | `/effort xhigh` | Confirm deep analysis mode; if session is below `xhigh`, remind user: `Tip: Run /effort xhigh for this architectural/audit step.` |
| **Core engine implementation (`walker.ts`, `scorer.ts`, `engine.ts`), tricky cross-file bug fixes** | `/effort high` | Default working mode (matches `.claude/settings.json`). Proceed directly. |
| **README polish, `--fix-prompt` templates, small edits, GitHub Action YAML, CHANGELOG** | `/effort medium` | Remind user: `Tip: Run /effort medium to preserve 5-hour quota on this routine step.` Keep output concise. |
| **Never use `max` by default** | Avoid `max` | Do not recommend `/effort max` unless the user explicitly asks for exhaustive deep debugging on a deadlocked issue. |
| **Bulk scaffolding, synthetic canary files, repetitive rule/test loops (Phases 1A, 1C, 2, 3, 5A)** | **Handoff** | Pause and output a 2-line quota-saving notice: `[Quota Guard] This task is assigned to Antigravity Hydrogen (High/Extra High) in AGENTS.md to save Claude Opus 5.5 limits. Reply "proceed in Claude" to override.` |

### Recommended Project Default (`.claude/settings.json`)
Keep this in `.claude/settings.json` so every Claude Code session in this repository automatically launches at `high` effort without burning `xhigh`/`max` on startup:

```json
{
  "model": "opus",
  "effortLevel": "high"
}
```

---

## 3. Defensive Static-Analysis Framing Rule

Because this project is a defensive static-analysis linter:
* Always write and describe rules, comments, and test fixtures in **defensive static-analysis / code-linter terminology** (e.g., *"detect unparameterized SQL template interpolation"*, *"detect invisible Unicode tag codepoints in Markdown"*).
* Use strictly **synthetic, obviously fake placeholder strings** in tests (e.g., `sk_test_SYNTHETIC_FIXTURE_0000000000000000`). Never include live credentials or functional exploit payloads.

---

## 4. Implementation & Audit Discipline

1. **AST First, Regex Second:** When auditing or writing JS/TS detection logic, prefer `@babel/parser` AST node checks over brittle multi-line regexes so comments, strings, and tagged safe templates (`Prisma.sql\`...\``, `sql\`...\``) never cause false positives.
2. **Crash Isolation:** `js-ast.ts` must parse with `errorRecovery: true` and return `null` on unparseable files; `engine.ts` must catch per-rule exceptions so one broken rule never crashes a scan.
3. **Preserve Prompt Cache:** Do not make sweeping, unnecessary refactors across unrelated files during a session; keep edits scoped to the active phase.
4. **Verification Gate:** Before concluding any turn that edits code, run:
   ```bash
   npm run typecheck && npm test
   ```
   Report the exact modified files, any interface changes that affect `packages/rules` or `packages/cli`, and a ready-to-paste commit message.