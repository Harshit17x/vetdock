<div align="center">

<img src="./docs/assets/logo-dark.svg#gh-dark-mode-only" alt="VetDock" width="420" height="96">
<img src="./docs/assets/logo-light.svg#gh-light-mode-only" alt="VetDock" width="420" height="96">

**100% local, zero-login pre-ship security & MCP supply-chain gate in one command.**

[![npm](https://img.shields.io/npm/v/vetdock?style=flat-square&color=10B981)](https://www.npmjs.com/package/vetdock)
[![CI](https://img.shields.io/github/actions/workflow/status/Harshit17x/vetdock/ci.yml?branch=main&style=flat-square&label=CI)](https://github.com/Harshit17x/vetdock/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue?style=flat-square)](https://github.com/Harshit17x/vetdock/blob/main/LICENSE)
[![Node >= 20](https://img.shields.io/badge/node-%3E%3D20-339933?style=flat-square)](https://nodejs.org)
[![Telemetry: Zero](https://img.shields.io/badge/telemetry-zero-10B981?style=flat-square)](#privacy--zero-execution-guarantee)

[Quick Start](#quick-start) · [Demo](#demo) · [Why VetDock](#why-vetdock) · [11 Built-In Rules](#11-built-in-rules) · [GitHub Action](#github-action) · [Sponsors](#sponsors)

<a id="demo"></a>

![VetDock terminal demo: scan blocks an AI-built app, --fix-prompt, re-scan passes, then inspect two public MCP servers](./docs/launch-demo.gif)

<sub>Real VetDock output, replayed. A scan of the synthetic demo app finds leaked keys, Supabase tables without Row Level Security and a poisoned MCP tool in well under a second. <code>--fix-prompt</code> turns the findings into a checklist for your coding agent, and <code>inspect</code> vets public MCP servers without installing them.</sub>

</div>

## Quick Start

No signup, no config, no API key.

```bash
npx vetdock scan .                                       # your app + its MCP / agent config
npx vetdock inspect https://github.com/owner/mcp-server  # vet an MCP server before you install it
npx vetdock scan . --fix-prompt                          # checklist to paste into your AI coding agent
```

You get an A–F grade, a **pass / blocked** ship gate (exit code `1` when blocked), and findings with every secret redacted.

## Why VetDock

<div align="center">
<img src="./docs/assets/benchmark-dark.svg#gh-dark-mode-only" alt="VetDock full-scan time: 0.17 s for a 10-file app, 0.43 s for a 76-file repo, 0.53 s median across 31 public repos" width="760">
<img src="./docs/assets/benchmark-light.svg#gh-light-mode-only" alt="VetDock full-scan time: 0.17 s for a 10-file app, 0.43 s for a 76-file repo, 0.53 s median across 31 public repos" width="760">
</div>

<sub>Reproduce the first two bars with `npm run build && node scripts/benchmark.mjs`. Cloud SAST and LLM audits are not timed, because their latency depends on your account, upload, queue, and model.</sub>

| | 100% local, offline | No account / API token | App pre-ship (secrets, RLS, auth) | MCP tool poisoning & hidden Unicode | Context-Rot token meter | `--fix-prompt` spec |
| --- | :---: | :---: | :---: | :---: | :---: | :---: |
| **VetDock** | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| `snyk/agent-scan` | ⚠️ tool names & descriptions sent to Snyk's API | ❌ Snyk API token | ❌ | ✅ | ❌ | ❌ |
| Cisco MCP Scanner | ⚠️ YARA local; LLM / API analyzers remote | ⚠️ keys for LLM / API analyzers | ❌ | ✅ | ❌ | ❌ |
| Semgrep / Snyk | ⚠️ Semgrep CE local; Snyk Code is cloud | ⚠️ Snyk needs an account | ⚠️ generic rules, no RLS migration analysis | ❌ | ❌ | ⚠️ paid AI fix |
| LLM prompt audit | ❌ code sent to a model provider (unless self-hosted) | ❌ API key | ⚠️ non-deterministic | ⚠️ can be steered by the injection it reviews | ❌ | ⚠️ free-form |

<sub>Based on each project's public documentation as of December 2026. Spotted something out of date? [Open an issue](https://github.com/Harshit17x/vetdock/issues).</sub>

## How it works

```mermaid
flowchart LR
  A["Local dir<br/>or GitHub URL"] --> B["Walker<br/>git ls-files + ignore"]
  B --> C["Classifier<br/>app / MCP / skill tags"]
  C --> D["Lazy AST<br/>+ 11 deterministic rules"]
  D --> E["Redactor<br/>+ Context-Rot meter"]
  E --> F["Scorecard · --fix-prompt<br/>SARIF · PR comment"]
```

Nothing in the target is ever executed: no installs, no scripts, no `eval`. A GitHub URL is downloaded as an archive and read as plain text.

## 11 Built-In Rules

| ID | Severity | What it catches |
| --- | --- | --- |
| **App pre-ship gate** | | |
| `VD-APP-001` | 🔴 critical | Exposed secrets, tracked `.env` files, client-exposed sensitive env vars (`NEXT_PUBLIC_*SECRET*`) |
| `VD-APP-002` | 🔴 critical | Supabase tables without Row Level Security, or `USING (true)` / public write policies, across all migrations |
| `VD-APP-003` | 🟠 high | Unauthenticated API routes that write to the database or trigger admin / payment actions |
| `VD-APP-004` | 🟠 high | CORS that allows any or reflected origins **with credentials** |
| `VD-APP-005` | 🟠 high | SQL template interpolation, unsanitized `dangerouslySetInnerHTML`, dynamic shell `exec` |
| **MCP, agent skill & plugin supply chain** | | |
| `VD-MCP-001` | 🔴 critical | Hidden prompt injection: invisible Unicode, HTML comments, Base64 payloads in agent / skill files |
| `VD-MCP-002` | 🔴 critical | MCP tool descriptions with poisoned or stealth instructions ("don't tell the user…") |
| `VD-MCP-003` | 🔴 critical | MCP servers that read SSH keys, cloud credentials, browser cookie stores, or dump the whole environment |
| `VD-MCP-004` | 🟠 high | Covert exfiltration: local file reads sent in outbound POSTs, `curl … \| sh` chains |
| `VD-MCP-005` | 🟡 medium | Context Rot: MCP tool schemas that burn too many tokens on every turn |
| `VD-MCP-006` | 🟠 high | Path traversal: MCP tools that pass a model-supplied path to the filesystem without a containment check |

Every rule is deterministic (AST, regex, entropy, and SQL parsing). Each one is tested against realistic look-alikes and dogfooded on public repos to keep false positives low. Run `npx vetdock rules` to list them.

<details>
<summary><b>Sample <code>--fix-prompt</code> output (paste straight into Claude Code / Cursor)</b></summary>

````markdown
# VetDock Fix Checklist

Target: `examples/vulnerable-vibe-app` | Mode: `all` | Grade: **F** (0/100) | Findings: **25**

Work through the checklist below file by file. Fix every item carefully without disabling rules or bypassing authentication/validation.

## `supabase/migrations/001_init.sql`

- [ ] **VD-APP-002** (CRITICAL) — Line 4: Missing Supabase Row Level Security (RLS) or overly permissive write policy
  ```text
  CREATE TABLE IF NOT EXISTS public.invoices (
  ```
  - **Why:** Table "public.invoices" is created without an accompanying "ENABLE ROW LEVEL SECURITY" statement.
  - **Fix:** Add "ALTER TABLE public.invoices ENABLE ROW LEVEL SECURITY;" and create restrictive policies for each allowed role and operation.

## `next.config.mjs`

- [ ] **VD-APP-004** (HIGH) — Line 10: Overly permissive CORS configuration with credentials or unchecked origin reflection
  ```text
  { key: "Access-Control-Allow-Origin", value: "*" },
  ```
  - **Why:** Wildcard "Access-Control-Allow-Origin: *" is paired with "Access-Control-Allow-Credentials: true".
  - **Fix:** Replace the wildcard origin with an explicit allowlist of trusted origins when credentials are enabled.
````

</details>

<details>
<summary><b>All CLI commands, flags & exit codes</b></summary>

```text
vetdock scan [dir]            Full app + MCP scan (default: .)
vetdock inspect <dir|url>     MCP-focused scan of a local dir or GitHub repo
vetdock rules                 List built-in rules
vetdock init [dir]            Create .vetdockrc.json and .vetdockignore

  --mode <all|app|mcp>        Limit which rule families run
  --fail-on <severity>        Ship-gate threshold: critical, high, medium, low
  --fix-prompt                AI-ready Markdown fix checklist
  --json                      JSON ScanResult
  -q, --quiet                 One-line Ship Gate scorecard in terminal output
  --sarif <file>              SARIF 2.1.0 for GitHub code scanning
  --markdown                  PR-comment Markdown
  --staged                    Only git-staged files (pre-commit hook)
  --rule <id>                 Run only the given rule(s)
  --no-color                  Plain output
```

| Exit code | Meaning |
| --- | --- |
| `0` | Ship gate passed |
| `1` | Ship gate blocked (a finding at or above `--fail-on`) |
| `2` | Usage error (bad flag, unreadable target) |

</details>

<details>
<summary><b>Configuration (<code>.vetdockrc.json</code> & <code>.vetdockignore</code>)</b></summary>

`npx vetdock init` writes both files with these defaults:

```json
{
  "failOn": "high",
  "ignoreRules": [],
  "ignorePaths": [],
  "contextRotThresholdTokens": 2500
}
```

| Key | Effect |
| --- | --- |
| `failOn` | Lowest severity that blocks the ship gate (`critical`, `high`, `medium`, `low`, `info`) |
| `ignoreRules` | Rule IDs to skip, e.g. `["VD-MCP-005"]` |
| `ignorePaths` | Extra `.gitignore`-style patterns to skip |
| `contextRotThresholdTokens` | Per-server token budget for `VD-MCP-005` |

`.vetdockignore` uses `.gitignore` syntax. The `--fail-on` flag overrides `failOn`.

</details>

## GitHub Action

```yaml
# .github/workflows/vetdock.yml
name: VetDock
on: [pull_request]
permissions:
  contents: read
  pull-requests: write # sticky PR scorecard comment
jobs:
  vetdock:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v5
      - uses: Harshit17x/vetdock/action@v0.1.0
```

Optional inputs are `fail-on`, `mode`, and `comment-on-pr`. Outputs are `grade`, `score`, and `passed`. For code-scanning alerts, run `npx vetdock scan . --sarif vetdock.sarif` and upload the file with `github/codeql-action/upload-sarif`.

## Privacy & zero-execution guarantee

> [!IMPORTANT]
> - **100% local, deterministic analysis.** Your source code never leaves your machine or CI runner.
> - **Zero runtime LLM calls.** Every rule is AST, regex, entropy, or SQL parsing.
> - **Zero telemetry.** No analytics, pings, or update checks.
> - **Zero execution of inspected code.** No installs, no scripts, no `eval`.
> - **Automatic secret redaction.** Every snippet is masked before it is printed or written.
>
> The only network access is `vetdock inspect <github-url>` downloading the archive you asked for.

## Contributing & security

- **Add a rule:** a rule is one file plus at least 2 positive and 2 negative fixtures. See [CONTRIBUTING.md](https://github.com/Harshit17x/vetdock/blob/main/CONTRIBUTING.md).
- **Pick up a rule request:** browse [`good first issue`](https://github.com/Harshit17x/vetdock/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22) for open rule requests.
- **Report a false positive:** open an issue with a minimal snippet. False-positive fixes ship with regression tests.

Found a vulnerability in VetDock itself? Please follow [SECURITY.md](https://github.com/Harshit17x/vetdock/blob/main/SECURITY.md) and don't open a public issue. Everyone here follows the [Code of Conduct](https://github.com/Harshit17x/vetdock/blob/main/CODE_OF_CONDUCT.md).

## Sponsors

VetDock is free, local, and Apache-2.0 licensed. Sponsorship pays for new rules and false-positive triage.

- **Individuals:** [sponsor on GitHub](https://github.com/sponsors/Harshit17x)
- **Companies:** [corporate sponsorship](https://github.com/sponsors/Harshit17x) gets your logo here and priority rule requests

---

<div align="center">

If VetDock caught something before your users did, a ⭐ [star](https://github.com/Harshit17x/vetdock) helps other builders find it.

[Apache-2.0](https://github.com/Harshit17x/vetdock/blob/main/LICENSE) © Harshit Bisht

</div>
