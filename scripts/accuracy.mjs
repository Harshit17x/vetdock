#!/usr/bin/env node
/**
 * Real-world accuracy check for VetDock.
 *
 *   npm run build && node scripts/accuracy.mjs [--json] [--only owner/repo]
 *
 * Downloads each public repository below as a tarball (read only, nothing is
 * installed or run), scans it with every rule, and compares each finding with a
 * hand-written verdict in scripts/accuracy-labels.json:
 *
 *   "tp"  the finding is correct (the code really does what the finding says)
 *   "fp"  the finding is wrong
 *
 * Precision = tp / (tp + fp). Findings without a verdict are listed as
 * "unreviewed" so a new rule or a changed repository never inflates the score.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const CLI = join(ROOT, "packages/cli/dist/cli.mjs");
const LABELS = JSON.parse(readFileSync(join(ROOT, "scripts/accuracy-labels.json"), "utf8"));
const args = process.argv.slice(2);
const AS_JSON = args.includes("--json");
const only = args.includes("--only") ? args[args.indexOf("--only") + 1] : null;

/** Popular, real projects: what a vibe coder or MCP user actually ships or installs. */
export const REPOS = [
  // AI / SaaS app starters (Next.js, Supabase, Stripe)
  "vercel/nextjs-subscription-payments",
  "vercel/ai-chatbot",
  "shadcn-ui/taxonomy",
  "mckaywrigley/chatbot-ui",
  "steven-tey/novel",
  "Kiranism/next-shadcn-dashboard-starter",
  "stripe-samples/checkout-single-subscription",
  "firebase/friendlyeats-web",
  // Python web apps (FastAPI, Flask)
  "fastapi/full-stack-fastapi-template",
  "miguelgrinberg/microblog",
  "pallets/flask",
  // MCP servers and SDKs
  "modelcontextprotocol/servers",
  "modelcontextprotocol/python-sdk",
  "jlowin/fastmcp",
  "upstash/context7",
  "microsoft/playwright-mcp",
  "supabase-community/supabase-mcp",
  "ahujasid/blender-mcp",
  "GLips/Figma-Context-MCP",
  "browserbase/mcp-server-browserbase",
  "21st-dev/magic-mcp",
  "executeautomation/mcp-playwright",
  // Deliberately vulnerable training apps (should be caught)
  "OWASP/NodeGoat",
  "appsecco/dvna",
  "we45/Vulnerable-Flask-App",
  "fportantier/vulpy",
];

if (!existsSync(CLI)) {
  console.error('Missing packages/cli/dist/cli.mjs. Run "npm run build" first.');
  process.exit(2);
}

function scan(repo) {
  try {
    const out = execFileSync(process.execPath, [CLI, "inspect", `https://github.com/${repo}`, "--mode", "all", "--json", "--no-color"], {
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return JSON.parse(out);
  } catch (error) {
    if (error.status === 1 && typeof error.stdout === "string" && error.stdout.trim()) return JSON.parse(error.stdout);
    return { error: String(error.stderr || error.message).trim().split("\n")[0] };
  }
}

const rows = [];
const perRule = {};
let tp = 0;
let fp = 0;
let unreviewed = 0;

for (const repo of only ? [only] : REPOS) {
  const result = scan(repo);
  if (result.error) {
    rows.push({ repo, error: result.error });
    continue;
  }
  const labels = LABELS[repo] ?? {};
  const findings = result.findings.map((f) => {
    const key = `${f.ruleId}|${f.file}|${f.line}`;
    const verdict = labels[key]?.verdict ?? "unreviewed";
    const rule = (perRule[f.ruleId] ??= { tp: 0, fp: 0, unreviewed: 0 });
    rule[verdict] += 1;
    if (verdict === "tp") tp += 1;
    else if (verdict === "fp") fp += 1;
    else unreviewed += 1;
    return { key, severity: f.severity, verdict, note: labels[key]?.note ?? "", why: f.why };
  });
  rows.push({ repo, files: result.filesScanned, ms: result.durationMs, grade: result.grade, findings });
}

const precision = tp + fp > 0 ? tp / (tp + fp) : 1;
const summary = { repos: rows.length, tp, fp, unreviewed, precision, perRule, rows };

if (AS_JSON) {
  console.log(JSON.stringify(summary, null, 2));
} else {
  for (const row of rows) {
    if (row.error) {
      console.log(`  ! ${row.repo}: ${row.error}`);
      continue;
    }
    const counts = row.findings.length === 0 ? "clean" : `${row.findings.length} finding(s)`;
    console.log(`  ${row.repo.padEnd(46)} ${String(row.files).padStart(5)} files ${String(row.ms).padStart(6)} ms  grade ${row.grade}  ${counts}`);
    for (const f of row.findings) console.log(`      [${f.verdict.toUpperCase()}] ${f.severity.padEnd(8)} ${f.key}${f.note ? `  — ${f.note}` : ""}`);
  }
  console.log("");
  console.log(`  Findings: ${tp + fp + unreviewed}  ·  true positives ${tp}  ·  false positives ${fp}  ·  unreviewed ${unreviewed}`);
  console.log(`  Precision: ${(precision * 100).toFixed(1)}%`);
  for (const [rule, c] of Object.entries(perRule).sort()) {
    console.log(`    ${rule}  tp ${c.tp}  fp ${c.fp}${c.unreviewed ? `  unreviewed ${c.unreviewed}` : ""}`);
  }
}
