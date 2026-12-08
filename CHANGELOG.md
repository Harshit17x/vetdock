# Changelog

All notable changes to VetDock are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- `VD-MCP-006` MCP path traversal: flags MCP tool handlers (JS/TS `server.tool`, `registerTool`, `setRequestHandler`; Python `@mcp.tool()`) that pass a model-supplied path to the filesystem without a containment check.
- `scan` and `inspect` accept `-q, --quiet` to print a one-line Ship Gate scorecard in terminal output.

## [0.1.0] - 2026-12-08

First public release.

### Added

- **Deterministic scan engine** (`@vetdock/core`):
  - Uses a git-aware file walker that honours `.gitignore` and `.vetdockignore`.
  - Classifies files: env, JS/TS, SQL, Python, config, MCP manifests, agent skill files.
  - Parses with an error-recovering Babel AST parser.
  - Isolates each rule, so one failing rule never stops a scan.
  - Scores results on a 0–100 scale with an A–F grade and a configurable ship gate.
- **Mandatory secret redaction:**
  - Every snippet is masked before it reaches any output.
  - Covers provider tokens, JWTs, URL credentials, PEM keys, sensitive assignments and CLI flags, and high-entropy strings.
  - Runs in linear time on minified single-line files.
- **10 deterministic rules.** No LLM calls, no network, no execution of scanned code.
  - `VD-APP-001` exposed secrets, tracked `.env` files, and client-exposed sensitive env vars
  - `VD-APP-002` missing Supabase Row Level Security, or overly permissive policies, across multi-file migrations
  - `VD-APP-003` unauthenticated API mutation routes (Next.js, Express, Fastify, Hono)
  - `VD-APP-004` permissive CORS with credentials or unchecked origin reflection
  - `VD-APP-005` SQL interpolation, unsanitized `dangerouslySetInnerHTML`, and dynamic shell exec sinks
  - `VD-MCP-001` hidden prompt injection: invisible Unicode, HTML comments, Base64 payloads
  - `VD-MCP-002` MCP tool description poisoning and stealth instructions
  - `VD-MCP-003` host credential store access and bulk environment dumps
  - `VD-MCP-004` covert exfiltration: file reads paired with outbound POSTs, piped shell chains
  - `VD-MCP-005` MCP tool-schema bloat ("Context Rot") with per-server token estimates
- **CLI** (`npx vetdock`):
  - `scan [dir]`: full app and MCP scan.
  - `inspect <dir|github-url>`: MCP-focused scan. GitHub repositories are fetched as an archive and safely extracted to a temp directory, and nothing is installed or run.
  - `rules`: lists the built-in rules.
  - `init`: creates a starter `.vetdockrc.json` and `.vetdockignore`.
- **Outputs:**
  - Colour terminal scorecard.
  - `--json`.
  - `--sarif <file>` (SARIF 2.1.0, for GitHub code scanning).
  - `--markdown` (PR comment).
  - `--fix-prompt`: an AI-ready Markdown fix checklist grouped by file.
- **Scan controls:** `--mode all|app|mcp`, `--fail-on <severity>`, `--rule <id>`, `--staged` (pre-commit), `--no-color`.
- **GitHub Action:**
  - Runs the scan with zero dependencies.
  - Posts or updates one sticky PR summary comment.
  - Exposes `grade`, `score`, and `passed` outputs.
  - Fails the job on your `fail-on` threshold.
- **Reproducible benchmark:** `node scripts/benchmark.mjs` reports bundle size and median scan time on your machine.
- **Real-world tuning:** rules were dogfooded on 31 public MCP servers, starters, and AI-built apps, and every false positive found was fixed with a regression test.

[Unreleased]: https://github.com/Harshit17x/vetdock/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/Harshit17x/vetdock/releases/tag/v0.1.0
