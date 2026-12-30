# Changelog

All notable changes to VetDock are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Animated terminal output: live progress for each check, a spinner with a real count while packages download, and a score that counts up before the verdict. It adds about a second at most, and is off for pipes, CI, `--json`, `--quiet`, `--no-color` and `TERM=dumb`. Turn it off with `--no-animation` or `VETDOCK_NO_ANIMATION=1`.

### Fixed

- Reports piped to a file or another program no longer contain color codes. Use `--color` to force them.

### Documentation

- README covers how to read a report and lists every current flag, with a new demo recorded by `docs/demo.tape`.

## [0.2.0] - 2026-12-30

### Added

- **`vetdock audit`** finds every MCP server configured on this machine: Claude Desktop, Claude Code (including per-project servers), Cursor, Windsurf, VS Code, Gemini CLI, Codex, Zed and Cline, plus project `.mcp.json` files. Each launch config is checked for plaintext keys, `http://` remotes, `curl | sh` launchers, privileged Docker, broad filesystem roots, unpinned packages and look-alike package names (`VD-MCP-007`).
  - `--deep` downloads each server's npm / PyPI package (never runs it) and scans the code with every MCP rule. It also flags packages that do not exist or were first published less than 30 days ago.
  - `--pin` records the approved command, version and package integrity in `~/.vetdock/mcp-pins.json`. Later runs report new servers, changed launch configs, version changes, and same-version content swaps (`VD-MCP-008`, rug-pull detection).
- **`vetdock check <package>`** verifies that an npm or PyPI name is real before you install it: hallucinated names, typosquats, and brand-new packages.
- **`vetdock mcp`** runs VetDock as a stdio MCP server with `scan_project`, `inspect_mcp_server`, `audit_mcp_configs`, `check_package` and `list_rules`: `claude mcp add vetdock -- npx -y vetdock mcp`.
- `inspect` accepts `npm:<pkg>[@version]` and `pypi:<pkg>[==version]`, and GitHub `/tree/<ref>/<subdir>` URLs, including branch names with slashes.
- `scan --verify-deps` confirms every declared dependency exists on its registry.
- New rules:
  - `VD-APP-006` typosquatted or AI-hallucinated dependencies in `package.json`, `requirements*.txt` and `pyproject.toml`
  - `VD-APP-007` Firestore / Storage / Realtime Database rules left open or in test mode
  - `VD-APP-008` Stripe webhooks without signature verification (JS and Python)
- `VD-APP-003` now covers FastAPI and Flask routes, including router-level dependencies and `before_request` auth.
- `VD-APP-005` now catches `eval` of request data, MongoDB `$where` strings and `require('child_process').exec` aliases. In Python it catches formatted SQL in `execute()`, `render_template_string` SSTI, unsafe `yaml.load` and `pickle.loads` of request data.
- Real-world accuracy benchmark (`scripts/accuracy.mjs`, [docs/ACCURACY.md](docs/ACCURACY.md)) with a tuning set and a held-out set of repositories, reported separately.
- `VD-MCP-006` MCP path traversal: flags MCP tool handlers (JS/TS `server.tool`, `registerTool`, `setRequestHandler`; Python `@mcp.tool()`) that pass a model-supplied path to the filesystem without a containment check.
- `scan` and `inspect` accept `-q, --quiet` to print a one-line Ship Gate scorecard in terminal output.

### Changed

- **Redesigned terminal output.**
  - A clear PASSED / BLOCKED verdict comes first.
  - Findings are grouped by severity and by rule, each with a plain-English name. Problems that block the gate are shown in detail with a fix; the rest are condensed.
  - It lists which checks found nothing, and which files were too large to scan.
  - It ends with numbered next steps. `-v, --verbose` shows every location in full.
  - Running `vetdock` with no arguments prints a short guide.
- GitHub archive downloads fall back to `github.com/.../archive` when the API rate limit (60 requests per hour without a token) is hit.
- Many false positives found on real repositories were removed (see docs/ACCURACY.md). Notable changes:
  - Bidi characters in test files are now medium.
  - Feature file uploads in MCP servers are low, unless credentials are read.
  - Context-rot counts are measured per server rather than per package.

### Security

- **`inspect` could be switched off by the code it was inspecting.** A package could ship its own `.vetdockignore`, `.gitignore` or `.vetdockrc.json` and get a perfect score. Third-party code is now scanned without honouring any of them. This also affects 0.1.0.
- **`inspect` skipped `dist/` and `build/`**, which is where most npm packages keep their code. Both are now scanned, and files too large to read are reported. This also affects 0.1.0.
- `inspect` no longer reports a pass when it found nothing to scan.
- Text from scanned files can no longer send escape sequences to your terminal or break out of the fix prompt.
- `audit` masks credentials in command arguments and URLs, in the terminal, in JSON and in the MCP tool.
- Pins now cover environment variable values such as `NODE_OPTIONS`. A damaged pin file is an error instead of silently turning change detection off, and pinning one config keeps the others.
- `check` exits with code 2 when a package could not be verified, and reports npm security takedowns as dangerous.
- Downloads are size-limited while streaming, and package archives may not redirect to another host.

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

[Unreleased]: https://github.com/Harshit17x/vetdock/compare/v0.2.0...HEAD
[0.2.0]: https://github.com/Harshit17x/vetdock/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/Harshit17x/vetdock/releases/tag/v0.1.0
