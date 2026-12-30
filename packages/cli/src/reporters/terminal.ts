import { SEVERITIES, SEVERITY_RANK, type Finding, type ScanResult, type Severity } from "@vetdock/core";
import type { ScoreAnimation } from "./motion.js";
import { cleanResult } from "./sanitize.js";
import {
  colors,
  outputWidth,
  plural,
  rule,
  ruleLabel,
  scoreBar,
  CHECK_NAMES,
  severityColor,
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
  /** Findings at or above this severity block the gate. Defaults to `high`. */
  readonly failOn?: Severity;
  /** Rule IDs that ran, to list the checks that found nothing. */
  readonly checkedRules?: readonly string[];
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

/** The scorecard with its bar, as printed in the full report. */
function scoreLine(c: Colors, result: ScanResult, command: string): string {
  return `  ${scorecard(c, result, command)}  ${gradeColor(c, result.grade)(scoreBar(result.score))}`;
}

/** Counts the score up before the verdict appears. The columns match the final line, so nothing jumps. */
export function scoreAnimation(result: ScanResult, options: Pick<TerminalFormatOptions, "color" | "command"> = {}): ScoreAnimation {
  const c = colors(options.color);
  const command = options.command ?? "scan";
  const name = command === "audit" ? "MCP AUDIT" : "SHIP GATE";
  const label = ` ${name}: ${"·".repeat(result.passed ? 6 : 7)} `;
  return {
    final: scoreLine(c, result, command),
    score: result.score,
    frame: (shown) =>
      `  ${c.inverse(c.bold(label))}  ${c.bold("Grade:")} ${c.dim("·")}   ${c.bold("Score:")} ${`${shown}/100`.padEnd(`${result.score}/100`.length)}  ${c.dim(scoreBar(shown))}`,
  };
}

function countBySeverity(findings: readonly Finding[]): Record<Severity, number> {
  const counts: Record<Severity, number> = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
  for (const f of findings) counts[f.severity] += 1;
  return counts;
}

function verdict(result: ScanResult, blocking: readonly Finding[], command: string): string {
  const audit = command === "audit";
  if (result.filesScanned === 0) return "Nothing was scanned, so this result tells you nothing. Check the folder and your ignore settings.";
  if (result.findings.length === 0) return audit ? "Your MCP setup looks clean." : command === "inspect" ? "No known red flags found." : "No problems found.";
  if (result.passed) {
    return `${audit ? "No serious problems." : "Nothing blocking."} ${plural(result.findings.length, "lower-risk issue")} worth a look when you have time.`;
  }
  const counts = countBySeverity(blocking);
  const parts = SEVERITIES.filter((s) => counts[s] > 0).map((s) => `${counts[s]} ${s}`);
  const what = `${parts.join(" and ")} ${blocking.length === 1 ? "issue" : "issues"} in ${plural(new Set(blocking.map((f) => f.file)).size, "file")}`;
  if (audit) return `Fix ${what} before your agents use these servers again.`;
  return command === "inspect" ? `Don't install this yet. Review ${what} first.` : `Don't ship yet. Fix ${what} first.`;
}

const COMPACT_LOCATIONS = 4;
const BY_TITLE_RULES: ReadonlySet<string> = new Set(["VD-MCP-007", "VD-MCP-008"]);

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

export function formatTerminalReport(raw: ScanResult, options: TerminalFormatOptions = {}): string {
  const c = colors(options.color);
  if (options.quiet) return scorecard(c, raw, options.command);
  const result = cleanResult(raw);

  const width = options.width ?? outputWidth();
  const counts = countBySeverity(result.findings);
  const command = options.command ?? "scan";
  const target = shellQuote(result.target || ".");
  const threshold = SEVERITY_RANK[options.failOn ?? "high"];
  const isBlocking = (f: Finding): boolean => SEVERITY_RANK[f.severity] >= threshold;
  const lines: string[] = [];

  // ── Header ────────────────────────────────────────────────────────────────
  lines.push("");
  if (!options.headerless) {
    lines.push(`  ${c.bold(c.green("▌"))} ${c.bold("VetDock")} ${c.dim(`v${result.version}`)}  ${c.dim("·")}  ${command} ${c.cyan(truncate(result.target, width - 30))}`);
    lines.push("");
  }
  lines.push(scoreLine(c, result, command));
  lines.push(...wrap(verdict(result, result.findings.filter(isBlocking), command), width, `  ${c.bold(result.filesScanned === 0 ? c.yellow("!") : result.passed ? c.green("✓") : c.red("✗"))} `, "    "));
  lines.push("");

  const sevParts = SEVERITIES.filter((s) => s !== "info" || counts.info > 0).map((s) => {
    const n = counts[s];
    const dot = n > 0 ? severityColor(c, s)("●") : c.dim("○");
    const text = `${n} ${s}`;
    return `${dot} ${n > 0 ? severityColor(c, s)(text) : c.dim(text)}`;
  });
  lines.push(`  ${sevParts.join("   ")}`);
  lines.push(
    `  ${c.dim(`${plural(result.filesScanned, "file")} scanned in ${result.durationMs} ms · nothing was installed or run`)}`,
  );

  if (result.contextRot && result.contextRot.serverCount > 0) {
    const rot = result.contextRot;
    const rotColor = rot.status === "bloated" ? c.red : rot.status === "moderate" ? c.yellow : c.green;
    lines.push(
      `  ${c.bold("Context Rot:")} ${rotColor(c.bold(rot.status.toUpperCase()))} (${rot.totalTools} tools across ${rot.serverCount} server(s), ~${rot.estimatedSchemaTokens} tokens/turn)`,
    );
  }

  // ── Findings: blocking ones in detail, the rest condensed ─────────────────
  let index = 0;
  const heading = (text: string, note: string): void => {
    lines.push("", `  ${c.bold(text)}  ${c.dim(note)}`);
  };
  const title = (g: RuleGroup, sev: Severity): { head: string; plain: string } => {
    index += 1;
    const label = BY_TITLE_RULES.has(g.ruleId) ? { name: g.title, plain: "" } : ruleLabel(g.ruleId, g.title);
    const places = g.findings.length > 1 ? ` · ${g.findings.length} places` : "";
    return {
      head: `  ${c.bold(String(index).padStart(2))}  ${c.bold(label.name)}  ${severityColor(c, sev)(sev)}${c.dim(`${places} · ${g.ruleId}`)}`,
      plain: label.plain,
    };
  };
  const groups = SEVERITIES.flatMap((sev) =>
    groupByRule(result.findings.filter((f) => f.severity === sev)).map((group) => ({ sev, group })),
  );
  const blockingGroups = groups.filter(({ sev }) => SEVERITY_RANK[sev] >= threshold);
  const otherGroups = groups.filter(({ sev }) => SEVERITY_RANK[sev] < threshold);

  const detailed = ({ sev, group: g }: (typeof groups)[number]): void => {
    const { head, plain } = title(g, sev);
    const bar = `   ${severityColor(c, sev)("│")}  `;
    lines.push("", head);
    if (plain) lines.push(...wrap(plain, width, bar));
    const sharedFix = g.findings.every((f) => f.remediation === g.findings[0]?.remediation);
    const shown = options.verbose ? g.findings : g.findings.slice(0, COMPACT_LOCATIONS);
    const locWidth = Math.min(44, Math.max(...shown.map((f) => locationOf(f).length)));
    for (const f of shown) {
      const loc = locationOf(f);
      const room = width - 10 - Math.max(locWidth, loc.length);
      const snippet = f.snippet && room > 12 ? `  ${c.dim(truncate(f.snippet.trim(), room))}` : "";
      lines.push(`${bar}${c.cyan(loc.padEnd(locWidth))}${snippet}`);
      if (options.verbose) {
        lines.push(...wrap(f.why, width, `${bar}  `));
        if (!sharedFix) lines.push(...wrap(f.remediation, width, `${bar}  ${c.green("Fix:")} `, `${bar}       `));
      }
    }
    const more = g.findings.length - shown.length;
    if (more > 0) lines.push(`${bar}${c.dim(`+ ${more} more`)}`);
    const first = g.findings[0];
    if (!first) return;
    if (!options.verbose && g.findings.length === 1) lines.push(...wrap(first.why, width, bar));
    if (!options.verbose || sharedFix) {
      lines.push(...wrap(first.remediation, width, `${bar}${c.green(c.bold("Fix:"))} `, `${bar}     `));
    }
    if (!options.verbose && !sharedFix) lines.push(`${bar}${c.dim("Other places need a different fix: add --verbose to see each one.")}`);
  };

  if (blockingGroups.length > 0) {
    heading(command === "audit" ? "FIX NOW" : command === "inspect" ? "RED FLAGS" : "FIX BEFORE YOU SHIP", "these block the gate");
    blockingGroups.forEach(detailed);
  }
  if (otherGroups.length > 0) {
    heading("WORTH A LOOK", "these don't block");
    for (const entry of otherGroups) {
      if (options.verbose) {
        detailed(entry);
        continue;
      }
      const { sev, group: g } = entry;
      const first = g.findings[0];
      if (!first) continue;
      lines.push("", title(g, sev).head);
      const more = g.findings.length > 1 ? c.dim(` + ${g.findings.length - 1} more`) : "";
      lines.push(`      ${c.cyan(truncate(locationOf(first), width - 20))}${more}`);
      lines.push(...wrap(first.remediation, width, `      ${c.green("Fix:")} `, "           ").slice(0, 2));
    }
  }

  // ── What came back clean, and what was not covered ────────────────────────
  const hit = new Set(result.findings.map((f) => f.ruleId));
  const cleanRules = result.filesScanned > 0 ? (options.checkedRules ?? []).filter((id) => !hit.has(id) && CHECK_NAMES[id]) : [];
  if (cleanRules.length > 0) {
    lines.push("");
    lines.push(...wrap(`Checked, nothing found: ${cleanRules.map((id) => CHECK_NAMES[id]).join(", ")}.`, width, `  ${c.green("✓")} `, "    "));
  }
  if (result.oversizedFiles && result.oversizedFiles.length > 0) {
    lines.push("");
    lines.push(
      ...wrap(
        `Not scanned, too large: ${result.oversizedFiles.slice(0, 3).join(", ")}${result.oversizedFiles.length > 3 ? ` and ${result.oversizedFiles.length - 3} more` : ""}.`,
        width,
        `  ${c.yellow("!")} `,
        "    ",
      ),
    );
  }

  if (result.errors.length > 0) {
    lines.push("");
    lines.push(c.yellow(`  ! ${plural(result.errors.length, "rule")} failed to run (results may be incomplete):`));
    for (const err of result.errors) lines.push(c.yellow(`    - ${err.ruleId}: ${err.message}`));
  }

  // ── Next steps ────────────────────────────────────────────────────────────
  lines.push("");
  lines.push(`  ${rule(c, width - 2, c.bold("Next steps"))}`);
  const steps =
    options.nextSteps ??
    (result.findings.length > 0
      ? [
          { text: command === "inspect" ? "Get the findings as a checklist (to send to the maintainer or your AI agent):" : "Get a fix checklist to paste into Claude Code, Cursor, or Codex:", cmd: `npx vetdock ${command} ${target} --fix-prompt` },
          ...(command === "inspect"
            ? [{ text: "Check the MCP servers already installed on this machine:", cmd: "npx vetdock audit" }]
            : [{ text: "Re-run to confirm the fixes:", cmd: `npx vetdock ${command} ${target}` }]),
        ]
      : [
          { text: "Check the MCP servers already installed on this machine:", cmd: "npx vetdock audit" },
          { text: "Gate every pull request (adds a config, then use the VetDock GitHub Action):", cmd: "npx vetdock init" },
        ]);
  steps.forEach((step, n) => {
    lines.push(`  ${c.bold(`${n + 1}.`)} ${step.text}`);
    if (step.cmd) lines.push(`     ${c.bold(c.green(step.cmd))}`);
  });
  if (result.findings.length > 0 && !options.verbose) lines.push("", c.dim("  More detail: --verbose · For tools: --json, --sarif <file>"));
  lines.push("");
  return lines.join("\n");
}
