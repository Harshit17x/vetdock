import pc from "picocolors";
import { SEVERITIES, type Finding, type ScanResult, type Severity } from "@vetdock/core";

export interface TerminalFormatOptions {
  readonly color?: boolean;
  readonly quiet?: boolean;
  /** CLI command that produced the result, echoed in the footer tip. Defaults to `scan`. */
  readonly command?: "scan" | "inspect";
}

/** Quotes a target for a copy-pasteable POSIX shell command; plain paths and URLs stay bare. */
function shellQuote(value: string): string {
  if (value.length > 0 && /^[\w@%+=:,./~-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function shouldUseColor(explicit?: boolean): boolean {
  if (explicit === false) return false;
  if (process.env["NO_COLOR"] !== undefined && process.env["NO_COLOR"] !== "") return false;
  if (explicit === true) return true;
  return pc.isColorSupported;
}

function padRight(text: string, width: number): string {
  return text.length >= width ? text : text + " ".repeat(width - text.length);
}

export function formatTerminalReport(result: ScanResult, options: TerminalFormatOptions = {}): string {
  const useColor = shouldUseColor(options.color);
  const c = pc.createColors(useColor);

  const gateLabel = result.passed ? c.bgGreen(c.black(" SHIP GATE: PASSED ")) : c.bgRed(c.white(" SHIP GATE: BLOCKED "));
  const gradeColor =
    result.grade === "A"
      ? c.green
      : result.grade === "B"
        ? c.cyan
        : result.grade === "C"
          ? c.yellow
          : c.red;
  const gradeAndScore = `${c.bold("Grade:")} ${gradeColor(c.bold(result.grade))}   ${c.bold("Score:")} ${gradeColor(
    `${result.score}/100`,
  )}`;

  if (options.quiet) return `${gateLabel}  ${gradeAndScore}`;

  const counts: Record<Severity, number> = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
  for (const f of result.findings) {
    counts[f.severity] += 1;
  }

  const lines: string[] = [];
  const ruleLine = c.dim("─".repeat(66));

  lines.push("");
  lines.push(`${c.bold(c.cyan("VetDock"))} ${c.dim(`v${result.version}`)}  ${gateLabel}`);
  lines.push(ruleLine);
  lines.push(
    `  ${gradeAndScore}   ${c.bold("Mode:")} ${result.mode}   ${c.bold("Files:")} ${result.filesScanned} (${result.durationMs}ms)`,
  );
  lines.push(`  ${c.bold("Target:")} ${result.target}`);
  lines.push(
    `  ${c.bold("Findings:")} ` +
      [
        c.red(`critical:${counts.critical}`),
        c.yellow(`high:${counts.high}`),
        c.cyan(`medium:${counts.medium}`),
        c.dim(`low:${counts.low}`),
        c.dim(`info:${counts.info}`),
      ].join("  "),
  );

  if (result.contextRot && result.contextRot.serverCount > 0) {
    const rot = result.contextRot;
    const rotColor =
      rot.status === "bloated" ? c.red : rot.status === "moderate" ? c.yellow : c.green;
    lines.push(
      `  ${c.bold("Context Rot:")} ${rotColor(rot.status.toUpperCase())} (${rot.totalTools} tools across ${rot.serverCount} server(s), ~${rot.estimatedSchemaTokens} tokens/turn)`,
    );
  }
  lines.push(ruleLine);

  if (result.findings.length === 0) {
    lines.push("");
    lines.push(`  ${c.green("✓")} No security issues detected.`);
  } else {
    const bySeverity = new Map<Severity, Finding[]>();
    for (const sev of SEVERITIES) bySeverity.set(sev, []);
    for (const finding of result.findings) {
      bySeverity.get(finding.severity)?.push(finding);
    }

    for (const sev of SEVERITIES) {
      const group = bySeverity.get(sev) ?? [];
      if (group.length === 0) continue;

      const sevBadge =
        sev === "critical"
          ? c.bgRed(c.white(` ${sev.toUpperCase()} (${group.length}) `))
          : sev === "high"
            ? c.bgYellow(c.black(` ${sev.toUpperCase()} (${group.length}) `))
            : sev === "medium"
              ? c.bgCyan(c.black(` ${sev.toUpperCase()} (${group.length}) `))
              : c.dim(`[${sev.toUpperCase()} (${group.length})]`);

      lines.push("");
      lines.push(`  ${sevBadge}`);

      for (const f of group) {
        const location = `${f.file}:${f.line}${f.column ? `:${f.column}` : ""}`;
        lines.push(`  ${c.bold(padRight(f.ruleId, 11))} ${c.bold(f.title)}`);
        lines.push(`  ${c.dim("Location:")}    ${c.cyan(location)}`);
        if (f.snippet) {
          lines.push(`  ${c.dim("Snippet:")}     ${c.dim(f.snippet)}`);
        }
        lines.push(`  ${c.dim("Why:")}         ${f.why}`);
        lines.push(`  ${c.dim("Fix:")}         ${f.remediation}`);
        lines.push("");
      }
    }
  }

  if (result.errors.length > 0) {
    lines.push(c.yellow(`  Rule errors (${result.errors.length}):`));
    for (const err of result.errors) {
      lines.push(c.yellow(`    - ${err.ruleId}: ${err.message}`));
    }
    lines.push("");
  }

  if (result.findings.length > 0) {
    lines.push(ruleLine);
    lines.push(
      `  ${c.dim("Tip: Generate an AI-ready fix checklist with")} ${c.bold(
        `npx vetdock ${options.command ?? "scan"} ${shellQuote(result.target || ".")} --fix-prompt`,
      )}`,
    );
  }

  lines.push("");
  return lines.join("\n");
}
