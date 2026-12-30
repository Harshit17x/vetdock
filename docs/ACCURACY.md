# VetDock accuracy

VetDock is only useful if you can trust a red result. This page shows how often its findings are right on real code, and how that is measured.

## Method

[`scripts/accuracy.mjs`](../scripts/accuracy.mjs) runs `vetdock inspect <repo> --mode all --json` on 26 public GitHub repositories. Each repository is downloaded as an archive; nothing is installed or run. Every finding is then matched against a hand-written verdict in [`scripts/accuracy-labels.json`](../scripts/accuracy-labels.json):

- **tp**: the code really does what the finding says.
- **fp**: it does not (wrong, or not a security problem in context).

Findings without a verdict are printed as `unreviewed`, so a new rule or an upstream change can never quietly raise the score.

```bash
npm run build
node scripts/accuracy.mjs            # table
node scripts/accuracy.mjs --json     # machine-readable
node scripts/accuracy.mjs --only owner/repo
```

## Corpus

| Group | Repositories |
| --- | --- |
| AI / SaaS app starters | vercel/nextjs-subscription-payments, vercel/ai-chatbot, shadcn-ui/taxonomy, mckaywrigley/chatbot-ui, steven-tey/novel, Kiranism/next-shadcn-dashboard-starter, stripe-samples/checkout-single-subscription, firebase/friendlyeats-web |
| Python web apps | fastapi/full-stack-fastapi-template, miguelgrinberg/microblog, pallets/flask |
| MCP servers and SDKs | modelcontextprotocol/servers, modelcontextprotocol/python-sdk, jlowin/fastmcp, upstash/context7, microsoft/playwright-mcp, supabase-community/supabase-mcp, ahujasid/blender-mcp, GLips/Figma-Context-MCP, browserbase/mcp-server-browserbase, 21st-dev/magic-mcp, executeautomation/mcp-playwright |
| Deliberately vulnerable | OWASP/NodeGoat, appsecco/dvna, we45/Vulnerable-Flask-App, fportantier/vulpy |

## Results (v0.2.0, December 2026)

| | Findings | Correct | False alarms | Precision |
| --- | ---: | ---: | ---: | ---: |
| First run of the v0.2 rule set, 22 real-world repos | 39 | 12 | 27 | 31% |
| v0.2.0, same 22 repos | 14 | 13 | 1 | 92.9% |
| v0.2.0, all 26 repos | 30 | 29 | 1 | **96.7%** |

15 of the 22 real-world repositories have zero findings.

| Rule | Correct | False alarms |
| --- | ---: | ---: |
| VD-APP-003 unauthenticated write routes | 3 | 0 |
| VD-APP-005 injection sinks | 16 | 0 |
| VD-APP-007 open Firebase rules | 2 | 0 |
| VD-MCP-001 hidden Unicode / prompt injection | 0 | 1 |
| VD-MCP-004 covert exfiltration | 3 | 0 |
| VD-MCP-005 context rot | 5 | 0 |

The remaining false alarm is a bidirectional-override character in `modelcontextprotocol/servers`' own Unicode test. VD-MCP-001 deliberately scans test files, because poisoned skills hide there too. In test files it now reports **medium** with a note instead of blocking.

## False positives fixed while measuring

Each one now has a regression test in `packages/rules/tests/regressions/real-world-v0.2.regression.test.ts`.

| Pattern that fired | Where | Fix |
| --- | --- | --- |
| `httpx2` flagged as a typosquat of `httpx` (9×) | python-sdk | Known real forks list; `check` now reports an old, established lookalike as CAUTION, not DO NOT INSTALL |
| Creating a Stripe Checkout / PaymentIntent session treated as a privileged write | stripe-samples | Starting a payment is public by design; the webhook is what must be verified |
| `getServerProfile()` not recognised as an auth check | chatbot-ui | Profile helpers count as auth |
| Template literal built from `META_THEME_COLORS.dark` in `dangerouslySetInnerHTML` | next-shadcn-dashboard-starter | SCREAMING_SNAKE_CASE constants are trusted |
| `.gitleaks.toml` private-key pattern; Amplitude / PostHog browser keys | fastmcp, Figma-Context-MCP | Skip secret-scanner configs; analytics keys and `phc_` keys are public by design |
| `curl … astral.sh/uv/install.sh \| sh` as a hint string | fastmcp | Documented HTTPS installers are allowed in Python too |
| `subprocess.run([cmd, "--version"], shell=True)` | python-sdk | An argument list is not an interpolated command string |
| `if os.system('constant')` | microblog | Constant command strings are not dynamic |
| POST `/users` with a password field | fastapi template, microblog | Sign-up routes are public by design |
| Standard Webhooks example secret in a test | servers | Published documentation secrets are ignored |
| Tool counts summed across a whole SDK or folder of examples (116, 108, 57 tools) | python-sdk, fastmcp | Each file that builds its own server is its own server; docstring examples and framework plumbing are ignored |
| `yaml.load(..., Loader=_FrontmatterLoader)` (a SafeLoader subclass) | fastmcp | Only the default / Full / Unsafe loaders are flagged |
| Dev-only command in `Gruntfile.js` | NodeGoat | Task-runner configs are skipped |
| 12 legitimate uploads to a 3D-model API reported as 12 high findings | blender-mcp | One low finding per file, raised to high only when credentials, SSH keys or the environment are read |

## Detection added while measuring

The vulnerable apps showed gaps, which v0.2.0 now covers in VD-APP-005:

- `eval()` / `new Function()` / `vm.run*` of `req.body` / `req.query` (NodeGoat)
- MongoDB `$where` built from a string (NodeGoat)
- `const exec = require('child_process').exec` aliases (DVNA)
- Python: SQL built with f-strings, `%`, `.format()` or `+` passed to `execute()`; `render_template_string` with request data (SSTI); `yaml.load` without a safe loader; `pickle.loads` of request data; `eval` / `exec` of request data (Vulnerable-Flask-App, vulpy)

## Limits

- This measures **precision** (are the findings right?), not full **recall**. The vulnerable apps contain classes VetDock does not look for yet, such as SSRF, open redirects and XXE.
- Verdicts are one maintainer's judgement. If you disagree with one, open an issue or a PR against `scripts/accuracy-labels.json`.
- Repositories change. The script reports new findings as `unreviewed` rather than guessing.
