import { SEVERITIES, type Finding, type ScanResult, type Severity } from "@vetdock/core";
import {
  colors,
  outputWidth,
  plural,
  rule,
  ruleLabel,
  severityBadge,
  severityColor,
  SEVERITY_MEANING,
  shellQuote,
  truncate,
  wrap,
  type Colors,
} from "./ui.js";

export interface TerminalFormatOptions {
  readonly color?: boolean;
  readonly quiet?: boolean;
  /** CLI command that produced the result, echoed in the next-step commands. Defaults to `scan`. */
  readonly command?: "scan" | "inspect" | "audit";
  /** Skip the title line (the caller printed its own). */
  readonly headerless?: boolean;
  /** Replace the default next steps. */
  readonly nextSteps?: ReadonlyArray<{ readonly text: string; readonly cmd?: string }>;
  /** Show every location with its own explanation and fix instead of the compact summary. */
  readonly verbose?: boolean;
  /** Override the wrap width (tests). */
  readonly width?: number;
}

function gradeColor(c: Colors, grade: string): (s: string) => string {
  return grade === "A" ? c.green : grade === "B" ? c.cyan : grade === "C" ? c.yellow : c.red;
}

function scorecard(c: Colors, result: ScanResult, command?: string): string {
  const name = command === "audit" ? "MCP AUDIT" : "SHIP GATE";
  const gate = result.passed
    ? c.bgGreen(c.black(c.bold(` ${name}: PASSED `)))
    : c.bgRed(c.white(c.bold(` ${name}: BLOCKED `)));
  const g = gradeColor(c, result.grade);
  return `${gate}  ${c.bold("Grade:")} ${g(c.bold(result.grade))}   ${c.bold("Score:")} ${g(`${result.score}/100`)}`;
}

function countBySeverity(findings: readonly Finding[]): Record<Severity, number> {
  const counts: Record<Severity, number> = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
  for (const f of findings) counts[f.severity] += 1;
  return counts;
}

function verdict(result: ScanResult, counts: Record<Severity, number>, command: string): string {
  const audit = command === "audit";
  if (result.findings.length === 0) return audit ? "Your MCP setup looks clean." : "Ship it. No security issues found.";
  if (result.passed) {
    return `${audit ? "No serious problems." : "Good to ship."} ${plural(result.findings.length, "lower-risk issue")} worth a look when you have time.`;
  }
  const blocking = [
    counts.critical > 0 ? `${counts.critical} critical` : "",
    counts.high > 0 ? `${counts.high} high` : "",
  ].filter(Boolean);
  const what = blocking.length > 0 ? `${blocking.join(" and ")} ${counts.critical + counts.high === 1 ? "issue" : "issues"}` : "the issues below";
  return audit ? `Fix ${what} before your agents use these servers again.` : `Don't ship yet. Fix ${what} first.`;
}

const COMPACT_LOCATIONS = 5;
const BY_TITLE_RULES: ReadonlySet<string> = new Set(["VD-MCP-006", "VD-MCP-007"]);

function locationOf(f: Finding): string {
  return `${f.file}:${f.line}${f.column ? `:${f.column}` : ""}`;
}

interface RuleGroup {
  readonly ruleId: string;
  readonly title: string;
  readonly findings: Finding[];
}

function groupByRule(findings: readonly Finding[]): RuleGroup[] {
  const groups = new Map<string, RuleGroup>();
  for (const f of findings) {
    // Config checks share one rule ID but describe different problems: keep those apart.
    const key = BY_TITLE_RULES.has(f.ruleId) ? `${f.ruleId}::${f.title}` : f.ruleId;
    let g = groups.get(key);
    if (!g) {
      g = { ruleId: f.ruleId, title: f.title, findings: [] };
      groups.set(key, g);
    }
    g.findings.push(f);
  }
  return [...groups.values()];
}

export function formatTerminalReport(result: ScanResult, options: TerminalFormatOptions = {}): string {
  const c = colors(options.color);
  if (options.quiet) return scorecard(c, result, options.command);

  const width = options.width ?? outputWidth();
  const counts = countBySeverity(result.findings);
  const command = options.command ?? "scan";
  const target = shellQuote(result.target || ".");
  const lines: string[] = [];

  // ── Header ────────────────────────────────────────────────────────────────
  lines.push("");
  if (!options.headerless) {
    lines.push(`  ${c.bold(c.green("▌"))} ${c.bold("VetDock")} ${c.dim(`v${result.version}`)}  ${c.dim("·")}  ${command} ${c.cyan(truncate(result.target, width - 30))}`);
    lines.push("");
  }
  lines.push(`  ${scorecard(c, result, command)}`);
  lines.push(...wrap(verdict(result, counts, command), width, `  ${c.bold(result.passed ? c.green("✓") : c.red("✗"))} `, "    "));
  lines.push("");

  const sevParts = SEVERITIES.filter((s) => s !== "info" || counts.info > 0).map((s) => {
    const n = counts[s];
    const dot = n > 0 ? severityColor(c, s)("●") : c.dim("○");
    const text = `${n} ${s}`;
    return `${dot} ${n > 0 ? severityColor(c, s)(text) : c.dim(text)}`;
  });
  lines.push(`  ${sevParts.join("   ")}`);
  lines.push(
    `  ${c.dim(`${plural(result.filesScanned, "file")} scanned in ${result.durationMs} ms · mode ${result.mode} · 100% local, nothing executed`)}`,
  );

  if (result.contextRot && result.contextRot.serverCount > 0) {
    const rot = result.contextRot;
    const rotColor = rot.status === "bloated" ? c.red : rot.status === "moderate" ? c.yellow : c.green;
    lines.push(
      `  ${c.bold("Context Rot:")} ${rotColor(c.bold(rot.status.toUpperCase()))} (${rot.totalTools} tools across ${rot.serverCount} server(s), ~${rot.estimatedSchemaTokens} tokens/turn)`,
    );
  }

  // ── Findings, grouped by severity then by problem ─────────────────────────
  let index = 0;
  for (const sev of SEVERITIES) {
    const group = result.findings.filter((f) => f.severity === sev);
    if (group.length === 0) continue;
    lines.push("");
    lines.push(`  ${severityBadge(c, sev)} ${c.dim(`${group.length} · ${SEVERITY_MEANING[sev]}`)}`);

    for (const g of groupByRule(group)) {
      index += 1;
      const base = ruleLabel(g.ruleId, g.title);
      const label = BY_TITLE_RULES.has(g.ruleId) ? { name: g.title, plain: "" } : base;
      const where = g.findings.length > 1 ? c.dim(`${g.findings.length} places`) : "";
      lines.push("");
      lines.push(`  ${c.bold(`${index}.`)} ${c.bold(label.name)}  ${c.dim(g.ruleId)}${where ? `  ${where}` : ""}`);
      if (label.plain) lines.push(...wrap(label.plain, width, "     ", "     ").map((l) => c.dim(l)));

      if (options.verbose) {
        const sharedFix = g.findings.every((f) => f.remediation === g.findings[0]?.remediation);
        for (const f of g.findings) {
          lines.push(`     ${c.cyan("→")} ${c.cyan(locationOf(f))}`);
          if (f.snippet) lines.push(`       ${c.dim(truncate(f.snippet.trim(), width - 9))}`);
          lines.push(...wrap(f.why, width, "       ", "       "));
          if (!sharedFix) lines.push(...wrap(f.remediation, width, `       ${c.green("Fix:")} `, "            "));
        }
        if (sharedFix && g.findings[0]) {
          lines.push(...wrap(g.findings[0].remediation, width, `     ${c.green(c.bold("Fix:"))} `, "          "));
        }
        continue;
      }

      const shown = g.findings.slice(0, COMPACT_LOCATIONS);
      const locWidth = Math.min(44, Math.max(...shown.map((f) => locationOf(f).length)));
      for (const f of shown) {
        const loc = locationOf(f);
        const room = width - 9 - Math.max(locWidth, loc.length);
        const snippet = f.snippet && room > 12 ? `  ${c.dim(truncate(f.snippet.trim(), room))}` : "";
        lines.push(`     ${c.cyan("→")} ${c.cyan(loc.padEnd(locWidth))}${snippet}`);
      }
      if (g.findings.length > shown.length) {
        lines.push(c.dim(`       + ${g.findings.length - shown.length} more (run with --verbose to list them all)`));
      }
      if (g.findings.length === 1 && g.findings[0]) {
        lines.push(...wrap(g.findings[0].why, width, "       ", "       ").map((l) => c.dim(l)));
      }
      if (g.findings[0]) {
        const distinct = new Set(g.findings.map((f) => f.remediation)).size > 1;
        lines.push(...wrap(g.findings[0].remediation, width, `     ${c.green(c.bold("Fix:"))} `, "          "));
        if (distinct) lines.push(c.dim("          (each location needs its own fix: add --verbose to see them)"));
      }
    }
  }

  if (result.errors.length > 0) {
    lines.push("");
    lines.push(c.yellow(`  ! ${plural(result.errors.length, "rule")} failed to run (results may be incomplete):`));
    for (const err of result.errors) lines.push(c.yellow(`    - ${err.ruleId}: ${err.message}`));
  }

  // ── Next steps ────────────────────────────────────────────────────────────
  lines.push("");
  lines.push(`  ${rule(c, width - 2, c.bold("Next steps"))}`);
  if (result.findings.length > 0 && !options.verbose) {
    lines.push(c.dim(`  Full detail for every location: add --verbose · machine-readable: --json, --sarif <file>`));
    lines.push("");
  }
  const steps =
    options.nextSteps ??
    (result.findings.length > 0
      ? [
          { text: "Get a fix checklist to paste into Claude Code, Cursor, or Codex:", cmd: `npx vetdock ${command} ${target} --fix-prompt` },
          { text: "Re-run to confirm the fixes:", cmd: `npx vetdock ${command} ${target}` },
          { text: "Gate every pull request (adds a config, then use the VetDock GitHub Action):", cmd: "npx vetdock init" },
        ]
      : [
          { text: "Check the MCP servers already installed on this machine:", cmd: "npx vetdock audit" },
          { text: "Gate every pull request (adds a config, then use the VetDock GitHub Action):", cmd: "npx vetdock init" },
        ]);
  steps.forEach((step, n) => {
    lines.push(`  ${c.bold(`${n + 1}.`)} ${step.text}`);
    if (step.cmd) lines.push(`       ${c.bold(c.green(step.cmd))}`);
  });
  lines.push("");
  return lines.join("\n");
}
