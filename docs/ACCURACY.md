# VetDock accuracy

VetDock is only useful if you can trust a red result. This page shows how often its findings are right on real code, and how that is measured.

## Method

[`scripts/accuracy.mjs`](../scripts/accuracy.mjs) runs `vetdock inspect <repo> --mode all --json` on public GitHub repositories. Each repository is downloaded as an archive; nothing is installed or run. Every finding is then matched against a reviewed verdict in [`scripts/accuracy-labels.json`](../scripts/accuracy-labels.json):

- **tp**: the code really does what the finding says.
- **fp**: it does not (wrong, or not a security problem in context). Unclear cases count as false alarms.

Findings without a verdict are printed as `unreviewed`, so a new rule or an upstream change can never quietly raise the score.

```bash
npm run build
node scripts/accuracy.mjs            # tuning set
node scripts/accuracy.mjs --held-out # held-out set
node scripts/accuracy.mjs --json     # machine-readable
node scripts/accuracy.mjs --only owner/repo
```

## Two sets, and why

The **tuning set** is where most rules were developed and fixed, so a high score on it says little about new code. The **held-out set** was chosen before any of it was scanned. Its first run is the fairest estimate of how the rules behaved on unseen code. After that run its false alarms were fixed too, so the "after" figure is also somewhat flattering, and the next release needs a fresh set.

## Tuning set

| Group | Repositories |
| --- | --- |
| AI / SaaS app starters | vercel/nextjs-subscription-payments, vercel/ai-chatbot, shadcn-ui/taxonomy, mckaywrigley/chatbot-ui, steven-tey/novel, Kiranism/next-shadcn-dashboard-starter, stripe-samples/checkout-single-subscription, firebase/friendlyeats-web |
| Python web apps | fastapi/full-stack-fastapi-template, miguelgrinberg/microblog, pallets/flask |
| MCP servers and SDKs | modelcontextprotocol/servers, modelcontextprotocol/python-sdk, jlowin/fastmcp, upstash/context7, microsoft/playwright-mcp, supabase-community/supabase-mcp, ahujasid/blender-mcp, GLips/Figma-Context-MCP, browserbase/mcp-server-browserbase, 21st-dev/magic-mcp, executeautomation/mcp-playwright |
| Deliberately vulnerable | OWASP/NodeGoat, appsecco/dvna, we45/Vulnerable-Flask-App, fportantier/vulpy |

## Held-out set

| Group | Repositories |
| --- | --- |
| App starters and sites | nextjs/saas-starter, ixartz/SaaS-Boilerplate, boxyhq/saas-starter-kit, Nutlope/roomGPT, vercel/platforms, vercel/commerce, dubinc/oss-gallery, cookiecutter/cookiecutter-django, zhanymkanov/fastapi-best-practices, nsidnev/fastapi-realworld-example-app |
| MCP servers | makenotion/notion-mcp-server, exa-labs/exa-mcp-server, firecrawl/firecrawl-mcp-server, stripe/agent-toolkit, cloudflare/mcp-server-cloudflare, qdrant/mcp-server-qdrant, tavily-ai/tavily-mcp, getsentry/sentry-mcp, sooperset/mcp-atlassian, elevenlabs/elevenlabs-mcp |
| Deliberately vulnerable | erev0s/VAmPI, adeyosemanputra/pygoat, juice-shop/juice-shop |
| Not scanned | wonderwhy-er/DesktopCommanderMCP (archive is over the 50 MB download limit) |

## Results (v0.2.0, December 2026)

| | Findings | Correct | False alarms | Precision |
| --- | ---: | ---: | ---: | ---: |
| Tuning set, all 26 repos | 34 | 31 | 3 | 91% |
| Tuning set, 22 real-world repos | 18 | 15 | 3 | 83% |
| Held-out set, first run, all 23 repos | 115 | 28 | 87 | 24% |
| Held-out set, first run, 20 real-world repos | 74 | 4 | 70 | 5% |
| Held-out set, after fixes, all 23 repos | 46 | 28 | 18 | 61% |
| Held-out set, after fixes, 20 real-world repos | 20 | 4 | 16 | 20% |

Precision on healthy, well-run projects is low partly because there is little to find: 12 of the 20 real-world held-out repositories have zero findings. What a user notices is the gate. 2 of those 20 (`vercel/commerce`, `getsentry/sentry-mcp`) are blocked only by false alarms.

| Rule | Tuning: correct / false | Held-out after fixes: correct / false |
| --- | ---: | ---: |
| VD-APP-001 exposed secrets | 0 / 0 | 12 / 1 |
| VD-APP-003 unauthenticated write routes | 3 / 0 | 1 / 2 |
| VD-APP-005 injection sinks | 16 / 1 | 11 / 11 |
| VD-APP-007 open Firebase rules | 2 / 0 | 0 / 0 |
| VD-MCP-001 hidden Unicode / prompt injection | 0 / 1 | 0 / 0 |
| VD-MCP-003 credential access | 0 / 0 | 0 / 2 |
| VD-MCP-004 covert exfiltration | 2 / 1 | 1 / 2 |
| VD-MCP-005 context rot | 5 / 0 | 3 / 0 |
| VD-MCP-006 path traversal | 3 / 0 | 0 / 0 |

The weakest rule is VD-APP-005. It cannot tell a command or SQL string assembled inside a developer tool from one a request can reach.

## Fixed after the held-out run

Regression tests: `packages/rules/tests/regressions/held-out-v0.2.regression.test.ts`.

| Pattern that fired | Where | Fix |
| --- | --- | --- |
| SQL assembled from constants, `?` placeholder lists and internal table names | sentry-mcp | Only runtime values count |
| Translated sentences, blockchain addresses and typed-in fake keys reported as secrets | juice-shop, sentry-mcp | Credentials are ASCII and random; sentences and alphabet runs are not |
| A vendor's `curl … \| bash` printed in help text | sentry-mcp | Allowed over HTTPS unless the file can run commands |
| Routes behind `NinjaAPI(auth=…)`, a Flask session check, or a password check | cookiecutter-django, pygoat | Recognised as authentication |
| Code that strips zero-width characters | mcp-atlassian | A quoted set of different invisible characters is not a hidden message |
| A skip-list containing `".gnupg"` | sentry-mcp | A bare folder name in a list is not a read |
| `$where` on a value converted with `Number()` | juice-shop | A number cannot carry code |
| Shell strings in `scripts/` | stripe/agent-toolkit, oss-gallery | Reported as low |

## False positives fixed while measuring

Each one now has a regression test in `packages/rules/tests/regressions/real-world-v0.2.regression.test.ts`.

| Pattern that fired | Where | Fix |
| --- | --- | --- |
| `httpx2` flagged as a typosquat of `httpx` (9×) | python-sdk | A short per-registry list of verified real packages; `check` now reports an old, established lookalike as CAUTION, not DO NOT INSTALL |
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
- Verdicts were drafted with AI assistance from the source code, and they are judgement calls. If you disagree with one, open an issue or a PR against `scripts/accuracy-labels.json`.
- Repositories change. The script reports new findings as `unreviewed` rather than guessing.
