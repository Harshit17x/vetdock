#!/usr/bin/env node
/**
 * Reproducible local benchmark for the built VetDock CLI.
 *
 *   npm run build && node scripts/benchmark.mjs [--runs 5] [--json]
 *
 * Measures, on this machine:
 *   - bundle size of packages/cli/dist/cli.mjs
 *   - median wall-clock time of a full `vetdock scan` (process spawn included)
 *     and the engine's own reported scan time, over N runs, for:
 *       a) examples/vulnerable-vibe-app (synthetic canary)
 *       b) this repository
 *
 * Offline: no network access, no installs, nothing from the scanned targets is executed.
 */
import { execFileSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { cpus, platform, arch } from "node:os";
import { dirname, join, relative } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const CLI = join(ROOT, "packages/cli/dist/cli.mjs");
const args = process.argv.slice(2);
const runsArg = args.indexOf("--runs");
const RUNS = runsArg >= 0 ? Math.max(1, Number(args[runsArg + 1]) || 5) : 5;
const AS_JSON = args.includes("--json");

if (!existsSync(CLI)) {
  console.error(`Missing ${relative(ROOT, CLI)}. Run "npm run build" first.`);
  process.exit(2);
}

const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

function scanOnce(target) {
  const start = performance.now();
  let stdout;
  try {
    stdout = execFileSync(process.execPath, [CLI, "scan", target, "--json", "--no-color"], {
      cwd: ROOT,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch (error) {
    // Exit code 1 means "ship gate blocked": a normal result for the canary.
    if (error.status !== 1 || typeof error.stdout !== "string") throw error;
    stdout = error.stdout;
  }
  const wallMs = performance.now() - start;
  const result = JSON.parse(stdout);
  return { wallMs, engineMs: result.durationMs, files: result.filesScanned, grade: result.grade, findings: result.findings.length };
}

function bench(label, target) {
  scanOnce(target); // warm-up (filesystem cache), not counted
  const runs = Array.from({ length: RUNS }, () => scanOnce(target));
  return {
    label,
    target,
    files: runs[0].files,
    grade: runs[0].grade,
    findings: runs[0].findings,
    medianWallMs: Math.round(median(runs.map((r) => r.wallMs))),
    medianEngineMs: Math.round(median(runs.map((r) => r.engineMs))),
  };
}

const bundleKb = Math.round(statSync(CLI).size / 1024);
const results = [bench("Synthetic canary app", "examples/vulnerable-vibe-app"), bench("VetDock repository", ".")];
const env = { node: process.version, platform: `${platform()}-${arch()}`, cpu: cpus()[0]?.model ?? "unknown", runs: RUNS };

if (AS_JSON) {
  console.log(JSON.stringify({ bundleKb, env, results }, null, 2));
} else {
  console.log(`VetDock benchmark  (${env.platform}, ${env.cpu}, Node ${env.node}, median of ${RUNS} runs)`);
  console.log(`Bundle: packages/cli/dist/cli.mjs = ${bundleKb} KB\n`);
  console.log("Target                     Files  Grade  Findings  Engine ms  Wall ms (incl. Node startup)");
  for (const r of results) {
    console.log(
      `${r.label.padEnd(26)} ${String(r.files).padStart(5)}  ${r.grade.padStart(5)}  ${String(r.findings).padStart(8)}  ${String(r.medianEngineMs).padStart(9)}  ${String(r.medianWallMs).padStart(7)}`,
    );
  }
}
