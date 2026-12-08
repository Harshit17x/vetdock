# VetDock — 100% local, zero-login security & MCP supply-chain gate in one command

[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](https://github.com/Harshit17x/vetdock/blob/main/LICENSE)
[![CI](https://github.com/Harshit17x/vetdock/actions/workflows/ci.yml/badge.svg)](https://github.com/Harshit17x/vetdock/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/vetdock.svg)](https://www.npmjs.com/package/vetdock)
[![Node >= 20](https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg)](https://nodejs.org)

Catch leaked keys, open Supabase tables, unauthenticated API routes, and poisoned MCP servers **before you ship**. No account, no API key, no code leaving your machine.

![VetDock Demo](./docs/demo.gif)

```bash
npx vetdock scan .                                  # scan your app + MCP config
npx vetdock inspect https://github.com/owner/repo   # vet an MCP server before you install it
```

You get an A–F grade, a pass/blocked ship gate, and redacted findings. Add `--fix-prompt` to get a checklist you can paste straight into your AI coding agent.

## Why VetDock

| | Runs 100% locally | No login / API key | App checks (Supabase RLS, auth routes) | MCP Context-Rot scoring | `--fix-prompt` |
| --- | :---: | :---: | :---: | :---: | :---: |
| **VetDock** | ✅ | ✅ | ✅ | ✅ | ✅ |
| `snyk/agent-scan` | ⚠️ tool names & descriptions sent to Snyk's API | ❌ needs a Snyk API token | ❌ | ❌ | ❌ |
| Cisco MCP Scanner | ⚠️ YARA local; LLM / API analyzers remote | ⚠️ API keys for LLM / API analyzers | ❌ | ❌ | ❌ |
| Semgrep / Snyk (raw) | ⚠️ Semgrep CE local; Snyk Code is cloud | ⚠️ Snyk needs an account | ⚠️ generic rules, no RLS migration analysis | ❌ | ⚠️ paid AI fix |

<sub>Based on each project's public documentation as of December 2026. Spotted something out of date? [Open an issue](https://github.com/Harshit17x/vetdock/issues).</sub>

## The 10 built-in rules

| ID | Detects | Default severity |
| --- | --- | --- |
| `VD-APP-001` | Exposed secrets, tracked `.env` files, client-exposed sensitive env vars (`NEXT_PUBLIC_*SECRET*`) | critical |
| `VD-APP-002` | Supabase tables without Row Level Security, or `USING (true)` write policies, across all migrations | critical |
| `VD-APP-003` | Unauthenticated API routes that write to the database or trigger admin / payment actions | high |
| `VD-APP-004` | CORS that allows any or reflected origins **with credentials** | high |
| `VD-APP-005` | SQL template interpolation, unsanitized `dangerouslySetInnerHTML`, dynamic shell `exec` | high |
| `VD-MCP-001` | Hidden prompt injection: invisible Unicode, HTML comments, Base64 payloads in agent / skill files | critical |
| `VD-MCP-002` | MCP tool descriptions with poisoned or stealth instructions ("don't tell the user…") | critical |
| `VD-MCP-003` | MCP servers that read SSH keys, cloud credentials, browser cookie stores, or dump the whole environment | critical |
| `VD-MCP-004` | Covert exfiltration: local file reads sent in outbound POSTs, `curl … \| sh` chains | high |
| `VD-MCP-005` | Context Rot: MCP tool schemas that burn too many tokens on every turn | medium |

Every rule is deterministic (AST, regex, entropy, and SQL parsing) and is tested against realistic look-alikes to keep false positives low. Run `npx vetdock rules` to list them.

<details>
<summary><b>CLI options</b></summary>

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

The exit code is `0` when the gate passes, `1` when it is blocked, and `2` on a usage error.

</details>

## GitHub Action

```yaml
# .github/workflows/vetdock.yml
name: VetDock
on: [pull_request]

permissions:
  contents: read
  pull-requests: write # sticky PR summary comment

jobs:
  vetdock:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v5
      - uses: Harshit17x/vetdock/action@v0.1.0
        with:
          fail-on: high        # critical | high | medium | low | info
          mode: all            # all | app | mcp
          comment-on-pr: true
```

Outputs: `grade`, `score`, `passed`. Need code-scanning alerts as well? Run `npx vetdock scan . --sarif vetdock.sarif` and upload the file with `github/codeql-action/upload-sarif`.

## Privacy guarantee

- **100% local.** Your source code never leaves your machine or CI runner.
- **Zero telemetry.** No analytics, pings, or update checks.
- **Zero login.** No account, token, or API key.
- **No LLM calls.** Every rule is deterministic.
- **Never runs scanned code.** No installs, no scripts, no `eval`.
- **Secrets redacted.** Every snippet is masked before it is printed or written.

The only network access is `vetdock inspect <github-url>` downloading the archive you asked for. Details are in [SECURITY.md](https://github.com/Harshit17x/vetdock/blob/main/SECURITY.md).

## Contributing

New rules, false-positive reports, and fixes are all welcome. A rule is one file plus at least 2 positive and 2 negative fixtures; see [CONTRIBUTING.md](https://github.com/Harshit17x/vetdock/blob/main/CONTRIBUTING.md). Please follow our [Code of Conduct](https://github.com/Harshit17x/vetdock/blob/main/CODE_OF_CONDUCT.md).

---

If VetDock caught something before your users did, a ⭐ [star](https://github.com/Harshit17x/vetdock) helps others find it, and [sponsoring](https://github.com/sponsors/Harshit17x) keeps it free and local.

[Apache-2.0](https://github.com/Harshit17x/vetdock/blob/main/LICENSE) © Harshit Bisht
