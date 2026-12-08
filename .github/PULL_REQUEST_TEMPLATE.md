## Summary

<!-- What does this PR change, and why? Link the issue: Closes #123 -->

## Type of change

- [ ] Bug fix / false-positive or false-negative fix
- [ ] New rule (`VD-APP-*` / `VD-MCP-*`)
- [ ] CLI, reporter, or GitHub Action change
- [ ] Docs only

## Verification

```text
<!-- Paste the tail of: npm run typecheck && npm run build && npm test -->
```

## Checklist

- [ ] `npm run typecheck && npm test` passes locally.
- [ ] New or changed rules have at least **2 positive** and **2 negative** Vitest fixtures.
- [ ] I listed the false-positive look-alikes I considered (below).
- [ ] All fixtures use synthetic, obviously fake values. No real credentials and no working exploit payloads.
- [ ] No new runtime dependencies, network calls, telemetry, or LLM SDKs in `core`, `rules`, or the CLI scan path.
- [ ] Docs updated (`README.md` rules table, `CHANGELOG.md` under *Unreleased*) where relevant.

## False-positive cases considered

<!-- e.g. "Prisma.sql tagged templates, static exec strings, test fixtures" -->
