# Security Policy

VetDock is a security tool, so we hold it to the standard we ask of the code it scans.

## Supported versions

| Version | Supported |
| ------- | --------- |
| 0.1.x   | Yes       |
| < 0.1   | No        |

## Reporting a vulnerability

**Please do not open a public issue, discussion, or pull request for a security problem.**

Report it privately through **GitHub Security Advisories**: go to the [Security tab](https://github.com/Harshit17x/vetdock/security/advisories/new) of this repository and click **Report a vulnerability**. This opens a private advisory that only the maintainers can see.

If you cannot use GitHub, email the maintainer at the address on the [@Harshit17x GitHub profile](https://github.com/Harshit17x) with `[vetdock security]` in the subject line.

Please include:

- The VetDock version (`npx vetdock --version`) and Node.js version.
- A minimal reproduction. Use synthetic placeholder values, never real credentials.
- The impact you observed. For example: a secret printed unredacted, a scanned file executed, a crash or hang on crafted input, unexpected network access, or a path-traversal escape during `inspect`.

### What to expect

| Step | Target time |
| ---- | ----------- |
| Acknowledgement | 3 business days |
| Initial assessment and severity | 7 days |
| Fix or mitigation for confirmed high/critical issues | 30 days |

We coordinate the disclosure date with you and credit you in the advisory and the CHANGELOG, unless you'd rather stay anonymous.

### In scope

- Unredacted secrets in any reporter output (terminal, JSON, SARIF, Markdown, `--fix-prompt`, PR comments).
- Any path by which VetDock executes, imports, or evaluates code from a scanned repository.
- Unexpected network access, or archive-extraction escapes in `vetdock inspect <url>`.
- Denial of service from crafted input: catastrophic regex backtracking, unbounded memory, or parser hangs.
- Integrity of the published npm package and the GitHub Action.

### Out of scope

- False positives and false negatives in detection rules. Please report them as a [bug report](https://github.com/Harshit17x/vetdock/issues/new?template=bug_report.yml) or a [new rule request](https://github.com/Harshit17x/vetdock/issues/new?template=new_rule_request.yml).
- Vulnerabilities in the projects you scan. Report those to the projects themselves.

## VetDock's privacy guarantees

These are design invariants enforced in code review and CI. Breaking any of them is a security bug.

- **100% local.** Scans run entirely on your machine or your CI runner. Source code is never uploaded anywhere.
- **Zero telemetry.** No analytics, crash reporting, usage pings, or update checks.
- **Zero login.** No account, API key, or token is needed to scan.
- **Offline by default.** The only network access is `vetdock inspect <github-url>`, which downloads the public repository archive you asked for. The GitHub Action also needs network access to post the PR comment you enabled.
- **No LLM calls.** Every rule is deterministic: AST analysis, regex, entropy math, and SQL/Markdown parsing.
- **Never executes scanned code.** No `npm install`, `pip install`, `eval`, `Function`, or project scripts. Git is only called through `execFileSync` with static argument arrays.
- **Secrets are redacted before output.** Every finding passes through the redactor before it reaches any reporter.
