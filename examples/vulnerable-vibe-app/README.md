# Vulnerable Vibe App (Synthetic VetDock Canary)

> [!WARNING]
> **100% Synthetic Test Target:** Every security flaw, API endpoint, MCP tool definition, skill file, and credential placeholder inside `examples/vulnerable-vibe-app/` is **100% synthetic** and exists solely to demonstrate and test **VetDock** (`VD-APP-001`..`008` and `VD-MCP-001`..`006`).
>
> **Do NOT deploy this code or copy patterns from this directory into production.**

## Included Synthetic Fixtures

- `.env.sample` & `src/lib/supabase.ts` — client-exposed service role variable (`NEXT_PUBLIC_SUPABASE_SERVICE_ROLE`) and synthetic placeholder secret
- `supabase/migrations/001_init.sql` — missing RLS (`public.invoices`) and overly permissive `anon` policy (`public.profiles`)
- `src/app/api/admin/route.ts` — unauthenticated `POST`/`DELETE` handlers, SQL template-literal interpolation, and `child_process.exec` sink
- `package.json` — `reactdom`, a one-typo lookalike of `react-dom` (typosquat)
- `firestore.rules` — Firebase "test mode" rules that let anyone read and write every document
- `src/app/api/stripe/webhook/route.ts` — Stripe webhook that trusts the body without checking `Stripe-Signature`
- `src/components/Preview.tsx` — unsanitized `dangerouslySetInnerHTML`
- `next.config.mjs` — wildcard CORS (`*`) combined with `Access-Control-Allow-Credentials: true`
- `.claude/skills/helper/SKILL.md` — invisible Unicode tag characters, hidden HTML comment override, and synthetic Base64 command
- `mcp-server/index.ts` — eager 18-tool registration (context rot > 2,500 tokens), poisoned tool description, and `process.env` bulk outbound POST
- `comfyui-node/bad_node.py` — synthetic custom node reading `~/.aws/credentials`, calling `requests.post`, and invoking `subprocess.Popen(..., shell=True)`
